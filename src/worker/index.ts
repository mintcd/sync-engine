import type { Definition, Schema } from '../core/schema.ts'
import type { ReplicaMode } from '../core/storage-schema.ts'
import type { ConflictEvent } from '../core/mutation.ts'
import {
  createSyncEngine, type BroadcastChannelLike, type LockManagerLike, type SyncEngine,
  type SyncStatus, type SyncSummary,
} from '../core/engine.ts'
import {
  HttpSyncClient, type FetchLike, type HttpSyncClientOptions, type SyncTransport,
} from '../client/remote.ts'
import {
  IndexedDBLocalStorage, type IDBFactoryLike, type IDBKeyRangeConstructor,
} from '../storage/indexeddb/runtime.ts'
import type { LocalStorageAdapter } from '../storage/types.ts'

/** Prefix shared by Background Sync tags, Web Locks, and BroadcastChannel names. */
export const SYNC_TAG_PREFIX = 'sync-engine:'

/** Return the Background Sync tag, Web Lock name, and BroadcastChannel name for `scope`. */
export function syncScopeTag(scope: string): string {
  return `${SYNC_TAG_PREFIX}${scope}`
}

/** Command message sent from a browser tab to the Service Worker. */
export type SyncWorkerCommand = {
  readonly type: 'sync-engine:sync'
  readonly scope: string
}

/** Update broadcast sent from the Service Worker (or a syncing tab) to all open tabs. */
export type SyncWorkerBroadcast = {
  readonly type: 'sync-engine:updated'
  readonly scope: string
  readonly status: SyncStatus
  readonly conflicts: readonly ConflictEvent[]
  readonly resynced: boolean
  /** Entities whose local data changed, or `undefined` when any entity may have changed. */
  readonly changedEntities?: readonly string[]
}

/** Minimal structural subset of Service Worker `ExtendableMessageEvent`. */
export type ServiceWorkerMessageEventLike = {
  readonly data: unknown
  waitUntil?(promise: Promise<unknown>): void
}

/** Minimal structural subset of the Background Sync API `SyncEvent`. */
export type ServiceWorkerSyncEventLike = {
  readonly tag: string
  waitUntil(promise: Promise<unknown>): void
}

/** Minimal structural subset of `ServiceWorkerGlobalScope` (`self`). */
export type ServiceWorkerGlobalLike = {
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener?(type: string, listener: (event: unknown) => void): void
}

/** Configuration options for {@link attachSyncWorker}. */
export type SyncWorkerOptions<S extends Definition> = {
  readonly schema: Schema<S>
  /** IndexedDB database name shared with browser tabs. */
  readonly dbName: string
  /** Remote sync endpoint URL (defaults to `'/sync'`). */
  readonly endpoint?: string
  /** Local replica mode matching browser tabs (defaults to `'partial'`). */
  readonly replica?: ReplicaMode
  /** Stable replica identifier (optional; IndexedDB persists the scope's replica UUID). */
  readonly replicaId?: string
  /** Page size used during snapshot fallback (defaults to `100`). */
  readonly snapshotPageSize?: number
  /** Fetch credentials mode (defaults to `'same-origin'` for `HttpOnly` session cookies). */
  readonly credentials?: RequestCredentials
  /** Optional custom headers provider for token-based authentication. */
  readonly headers?: HttpSyncClientOptions['headers']
  /** Injectable `fetch` implementation (defaults to `globalThis.fetch`). */
  readonly fetch?: FetchLike
  /** Injectable IndexedDB factory / key range (for tests). */
  readonly indexedDB?: IDBFactoryLike
  readonly keyRange?: IDBKeyRangeConstructor
  /** Injectable Web Locks manager (defaults to `globalThis.navigator?.locks`). */
  readonly locks?: LockManagerLike
  /** Injectable BroadcastChannel factory (defaults to `globalThis.BroadcastChannel`). */
  readonly createChannel?: (name: string) => BroadcastChannelLike
  /** Optional direct overrides for custom storage or transport in tests. */
  readonly local?: LocalStorageAdapter
  readonly remote?: SyncTransport
}

/** Handle returned by {@link attachSyncWorker} for direct invocation or cleanup. */
export type SyncWorkerHandle = {
  /** Run one locked push/pull/rebase cycle for `scope` and broadcast the result to open tabs. */
  syncScope(scope: string): Promise<SyncSummary>
  /** Remove Service Worker listeners and close cached handles. */
  detach(): void
}

function defaultLocks(): LockManagerLike | undefined {
  const nav = (globalThis as unknown as { navigator?: { locks?: LockManagerLike } }).navigator
  return nav?.locks
}

function defaultCreateChannel(name: string): BroadcastChannelLike | undefined {
  const BC = (globalThis as unknown as { BroadcastChannel?: new (channel: string) => BroadcastChannelLike }).BroadcastChannel
  return BC ? new BC(name) : undefined
}

function isSyncCommand(data: unknown): data is SyncWorkerCommand {
  return typeof data === 'object' && data !== null &&
    (data as { type?: unknown }).type === 'sync-engine:sync' &&
    typeof (data as { scope?: unknown }).scope === 'string' &&
    (data as { scope: string }).scope.length > 0
}

/**
 * Attach `sync-engine` background sync listeners (`message` and Background Sync `sync`)
 * to a Service Worker global scope (`self`).
 *
 * Intentionally does **not** attach a `fetch` listener so applications can compose it freely
 * alongside custom static-asset / Workbox caching Service Workers.
 */
export function attachSyncWorker<S extends Definition>(
  workerGlobal: ServiceWorkerGlobalLike,
  options: SyncWorkerOptions<S>,
): SyncWorkerHandle {
  const local = options.local ?? new IndexedDBLocalStorage(options.schema, {
    name: options.dbName,
    replica: options.replica ?? 'partial',
    replicaId: options.replicaId,
    indexedDB: options.indexedDB,
    keyRange: options.keyRange,
  })

  const remote = options.remote ?? new HttpSyncClient(options.endpoint ?? '/sync', {
    fetch: options.fetch,
    credentials: options.credentials ?? 'same-origin',
    headers: options.headers,
  })

  const locks = options.locks ?? defaultLocks()
  const makeChannel = options.createChannel ?? defaultCreateChannel

  const engines = new Map<string, SyncEngine<S>>()
  const channels = new Map<string, BroadcastChannelLike>()
  let localInitialized = false

  async function ensureEngine(scope: string): Promise<SyncEngine<S>> {
    if (!localInitialized) {
      await local.initialize()
      localInitialized = true
    }
    let engine = engines.get(scope)
    if (!engine) {
      const channel = channels.get(scope) ?? makeChannel(syncScopeTag(scope))
      if (channel && !channels.has(scope)) channels.set(scope, channel)
      engine = createSyncEngine({
        schema: options.schema,
        scope,
        local,
        remote,
        snapshotPageSize: options.snapshotPageSize,
        locks,
        channel,
      })
      await engine.initialize()
      engines.set(scope, engine)
    }
    return engine
  }

  async function syncScope(scope: string): Promise<SyncSummary> {
    const engine = await ensureEngine(scope)
    return engine.sync()
  }

  const onMessage = (rawEvent: unknown) => {
    const event = rawEvent as ServiceWorkerMessageEventLike
    if (!isSyncCommand(event?.data)) return
    const task = syncScope(event.data.scope).catch(() => {
      // Status and offline/error state are already broadcast to open tabs.
    })
    event.waitUntil?.(task)
  }

  const onSync = (rawEvent: unknown) => {
    const event = rawEvent as ServiceWorkerSyncEventLike
    if (typeof event?.tag !== 'string' || !event.tag.startsWith(SYNC_TAG_PREFIX)) return
    const scope = event.tag.slice(SYNC_TAG_PREFIX.length)
    if (!scope) return
    event.waitUntil(syncScope(scope))
  }

  workerGlobal.addEventListener('message', onMessage)
  workerGlobal.addEventListener('sync', onSync)

  return {
    syncScope,
    detach() {
      workerGlobal.removeEventListener?.('message', onMessage)
      workerGlobal.removeEventListener?.('sync', onSync)
      for (const engine of engines.values()) engine.close()
      engines.clear()
      for (const channel of channels.values()) channel.close()
      channels.clear()
    },
  }
}
