import type { Definition } from '../core/schema.ts'
import type { SyncConfig } from '../core/config.ts'
import {
  createBrowserServiceWorkerBridge, createSyncEngine,
  type BroadcastChannelLike, type ConflictListener, type LockManagerLike,
  type ServiceWorkerBridge, type SyncEngine,
} from '../core/engine.ts'
import {
  IndexedDBLocalStorage, type IDBFactoryLike, type IDBKeyRangeConstructor,
} from '../storage/indexeddb/runtime.ts'
import {
  HttpSyncClient, type FetchLike, type HttpSyncClientOptions, type SyncTransport,
} from './remote.ts'

/** Options for {@link createBrowserSyncEngine} and {@link BrowserEngineRegistry.acquire}. */
export type BrowserSyncEngineOptions = {
  /** Dataset isolation scope (for example, workspace or tenant ID). */
  readonly scope: string
  /** Optional account identifier isolating IndexedDB per signed-in account ([ADR003]). */
  readonly account?: string
  /** Override replica UUID (otherwise persisted per scope in IndexedDB). */
  readonly replicaId?: string
  /** Trigger coalesced background sync after local writes (defaults to `true`). */
  readonly autoSync?: boolean
  /** Trigger sync when browser fires `online` or tab becomes visible (defaults to `true`). */
  readonly syncOnReconnect?: boolean
  /** Fetch credentials mode for cookie-based auth (defaults to `'same-origin'`). */
  readonly credentials?: RequestCredentials
  /** Optional custom headers provider for token-based auth. */
  readonly headers?: HttpSyncClientOptions['headers']
  /** Custom `fetch` implementation (defaults to `globalThis.fetch`). */
  readonly fetch?: FetchLike
  /** Override IndexedDB factory / key range (defaults to browser globals). */
  readonly indexedDB?: IDBFactoryLike
  readonly keyRange?: IDBKeyRangeConstructor
  /** Override Web Locks manager (defaults to `navigator.locks` when available). */
  readonly locks?: LockManagerLike
  /** Override `BroadcastChannel` factory (defaults to `globalThis.BroadcastChannel` when available). */
  readonly createChannel?: (name: string) => BroadcastChannelLike
  /** Override Service Worker bridge, or pass `false` to disable SW delegation. */
  readonly serviceWorker?: ServiceWorkerBridge | false
  /** Optional direct transport override (useful in tests). */
  readonly remote?: SyncTransport
  /** Optional initial conflict listener. */
  readonly onConflict?: ConflictListener
}

/** Reference-counted lease returned by {@link BrowserEngineRegistry.acquire}. */
export type AcquiredSyncEngine<S extends Definition> = {
  readonly key: string
  readonly engine: SyncEngine<S>
  /** Resolves once the shared engine has finished `initialize()`. */
  readonly ready: Promise<void>
  /** Release one consumer reference; closes the engine once the final consumer releases. */
  release(): void
}

/** Shared ref-counted registry deduplicating browser `SyncEngine` handles across UI components. */
export type BrowserEngineRegistry = {
  acquire<S extends Definition>(
    syncConfig: SyncConfig<S>,
    options: BrowserSyncEngineOptions,
  ): AcquiredSyncEngine<S>
  /** Number of currently active shared engines (diagnostic helper). */
  size(): number
  /** Force-close every engine in the registry (useful on sign-out or test teardown). */
  clear(): void
}

/** Compute an account-isolated IndexedDB database name per [ADR003]. */
export function accountDbName(dbName: string, account?: string): string {
  return account ? `${dbName}:${account}` : dbName
}

function browserRegistryKey(syncConfig: SyncConfig, options: BrowserSyncEngineOptions): string {
  return `${accountDbName(syncConfig.dbName, options.account)}\0${syncConfig.endpoint}\0${options.scope}`
}

type EventTargetLike = {
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

/**
 * Create a browser-ready {@link SyncEngine} from a shared `sync.config.ts` (`defineSyncConfig`).
 *
 * Automatically wires account-scoped `IndexedDBLocalStorage`, `HttpSyncClient`, `BroadcastChannel`,
 * `navigator.locks`, `createBrowserServiceWorkerBridge()`, and `online`/`visibilitychange` reconnects.
 */
export function createBrowserSyncEngine<S extends Definition>(
  syncConfig: SyncConfig<S>,
  options: BrowserSyncEngineOptions,
): SyncEngine<S> {
  const g = globalThis as unknown as {
    navigator?: { locks?: LockManagerLike }
    BroadcastChannel?: new (name: string) => BroadcastChannelLike
    window?: EventTargetLike
    document?: EventTargetLike & { visibilityState?: string }
  }

  const dbName = accountDbName(syncConfig.dbName, options.account)
  const local = new IndexedDBLocalStorage(syncConfig.schema, {
    name: dbName,
    replica: syncConfig.replica,
    replicaId: options.replicaId,
    indexedDB: options.indexedDB,
    keyRange: options.keyRange,
  })

  const remote = options.remote ?? new HttpSyncClient(syncConfig.endpoint, {
    fetch: options.fetch,
    credentials: options.credentials ?? 'same-origin',
    headers: options.headers,
  })

  const locks = options.locks ?? g.navigator?.locks
  const channelName = `sync-engine:${options.scope}`
  const channel = options.createChannel
    ? options.createChannel(channelName)
    : g.BroadcastChannel
      ? new g.BroadcastChannel(channelName)
      : undefined

  const serviceWorker = options.serviceWorker === false
    ? undefined
    : (options.serviceWorker ?? createBrowserServiceWorkerBridge())

  const engine = createSyncEngine({
    schema: syncConfig.schema,
    scope: options.scope,
    local,
    remote,
    snapshotPageSize: syncConfig.snapshotPageSize,
    autoSync: options.autoSync ?? true,
    locks,
    channel,
    serviceWorker,
    onConflict: options.onConflict,
  })

  const detachDom: (() => void)[] = []
  if (options.syncOnReconnect ?? true) {
    const triggerSync = () => {
      void engine.sync().catch(() => { /* offline/error already captured in status() */ })
    }
    if (g.window?.addEventListener) {
      g.window.addEventListener('online', triggerSync)
      detachDom.push(() => g.window?.removeEventListener('online', triggerSync))
    }
    if (g.document?.addEventListener) {
      const onVis = () => {
        if (g.document?.visibilityState === 'visible') triggerSync()
      }
      g.document.addEventListener('visibilitychange', onVis)
      detachDom.push(() => g.document?.removeEventListener('visibilitychange', onVis))
    }
  }

  return {
    ...engine,
    close() {
      for (const off of detachDom) off()
      detachDom.length = 0
      engine.close()
    },
  }
}

type RegistryEntry = {
  readonly engine: SyncEngine<Definition>
  readonly ready: Promise<void>
  refs: number
}

/** Create an isolated ref-counted {@link BrowserEngineRegistry}. */
export function createBrowserEngineRegistry(): BrowserEngineRegistry {
  const entries = new Map<string, RegistryEntry>()

  return {
    acquire<S extends Definition>(
      syncConfig: SyncConfig<S>,
      options: BrowserSyncEngineOptions,
    ): AcquiredSyncEngine<S> {
      const key = browserRegistryKey(syncConfig, options)
      let entry = entries.get(key)
      if (!entry) {
        const engine = createBrowserSyncEngine(syncConfig, options)
        const ready = engine.initialize()
        entry = { engine: engine as unknown as SyncEngine<Definition>, ready, refs: 0 }
        entries.set(key, entry)
      }
      entry.refs += 1

      let released = false
      return {
        key,
        engine: entry.engine as unknown as SyncEngine<S>,
        ready: entry.ready,
        release() {
          if (released) return
          released = true
          const current = entries.get(key)
          if (!current || current !== entry) return
          current.refs -= 1
          if (current.refs <= 0) {
            entries.delete(key)
            current.engine.close()
          }
        },
      }
    },
    size: () => entries.size,
    clear() {
      for (const entry of entries.values()) entry.engine.close()
      entries.clear()
    },
  }
}

/** Default module-level registry shared by `useSyncEngine` across React components. */
export const defaultBrowserEngineRegistry = createBrowserEngineRegistry()
