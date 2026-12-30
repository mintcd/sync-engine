import type { Definition, Schema } from '../core/schema.ts'
import type { SyncConfig } from '../core/config.ts'
import type { Stream } from '../core/query.ts'
import type { ConflictEvent } from '../core/mutation.ts'
import {
  createDatabase, createQueryBuilder, type DatabaseDriver, type DatabaseOf, type EntityName,
  type PureSelectBuilder, type QueryBuilderOf,
} from '../core/database.ts'
import {
  canonicalQueryKey,
  type LiveQuery, type LiveQueryOptions, type LiveQuerySnapshot, type SyncEngine,
  type SyncStatus, type SyncSummary,
} from '../core/engine.ts'
import {
  accountDbName, defaultBrowserEngineRegistry,
  type AcquiredSyncEngine, type BrowserEngineRegistry, type BrowserSyncEngineOptions,
} from '../client/browser.ts'

/** Minimal structural React Context handle (`React.createContext`). */
export type ReactContextLike<T> = {
  readonly Provider: unknown
}

/**
 * Minimal structural React element (assignable to `React.ReactElement` and `React.ReactNode`
 * in React 18 & 19 JSX without requiring `@types/react` at library build time).
 */
export type ReactElementLike = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly type: any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly props: any
  readonly key: string | null
}

/** Minimal structural React 18/19 primitives consumed by {@link createSyncReactHooks}. */
export type ReactHooksLike = {
  useState<T>(initial: T | (() => T)): readonly [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps: readonly unknown[]): T
  useRef<T>(initial: T): { current: T }
  useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T,
  ): T
  createContext<T>(defaultValue: T): ReactContextLike<T>
  useContext<T>(context: ReactContextLike<T>): T
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): ReactElementLike
}

/** Options accepted by standalone `useSyncEngine(syncConfig, options)`. */
export type UseSyncEngineOptions = BrowserSyncEngineOptions & {
  /** Override the shared browser engine registry (defaults to `defaultBrowserEngineRegistry`). */
  readonly registry?: BrowserEngineRegistry
  /** Maximum retained conflicts in `conflicts` state (defaults to `50`). */
  readonly maxConflicts?: number
}

/** Return object of `useSyncEngine(...)`. */
export type UseSyncEngineResult<S extends Definition> = {
  /** Schema bound to this sync configuration. */
  readonly schema: Schema<S>
  /** Underlying shared `SyncEngine` once mounted on the client (`undefined` during SSR). */
  readonly engine: SyncEngine<S> | undefined
  /** `true` once IndexedDB initialization has completed on the client. */
  readonly ready: boolean
  /**
   * Unified typed `database.from(entity).[select/insert/update/delete]` facade.
   * Delegates to the active client engine; rejects if invoked during SSR before client mount.
   */
  readonly database: DatabaseOf<S>
  /** Live reactive `SyncStatus` snapshot (SSR-safe via `useSyncExternalStore`). */
  readonly status: SyncStatus
  /** Recent server/rebase conflicts captured by this hook instance. */
  readonly conflicts: readonly ConflictEvent[]
  /** Clear accumulated conflicts from local UI state. */
  clearConflicts(): void
  /** Trigger a sync cycle (delegating to the Service Worker when controlling). */
  sync(): Promise<SyncSummary | undefined>
  /** Subscribe to a stream on the active engine. */
  subscribe(stream: Stream): Promise<SyncSummary | undefined>
  /** Unsubscribe from a stream on the active engine. */
  unsubscribe(streamId: string): Promise<void>
}

/** Return object of `useSyncStatus()` (isolated from query and database updates). */
export type UseSyncStatusResult = {
  readonly status: SyncStatus
  readonly ready: boolean
  sync(): Promise<SyncSummary | undefined>
  subscribe(stream: Stream): Promise<SyncSummary | undefined>
  unsubscribe(streamId: string): Promise<void>
}

/** Props accepted by `<SyncProvider>` returned from `createTypedSyncHooks(syncConfig)`. */
export type SyncProviderProps = BrowserSyncEngineOptions & {
  readonly children?: unknown
  /** Override the shared browser engine registry (defaults to `defaultBrowserEngineRegistry`). */
  readonly registry?: BrowserEngineRegistry
  /**
   * Service Worker script URL registered automatically on client mount (defaults to `'/sync-sw.js'`).
   * Pass `false` to skip automatic registration (for example, if your app registers a custom SW).
   */
  readonly swUrl?: string | false
}

/**
 * Schema-bound provider and hooks returned by `createTypedSyncHooks(syncConfig)`.
 *
 * `<SyncProvider>` places only stable engine references (`{ schema, scope, engine, ready }`)
 * in React Context so `useDatabase()` and `useLiveQuery()` components **never** re-render
 * when sync status flickers (`idle → syncing → idle`).
 */
export type TypedSyncHooks<S extends Definition> = {
  SyncProvider(props: SyncProviderProps): ReactElementLike | null
  /** Access full engine state (`database`, `status`, `conflicts`, `sync`) from `<SyncProvider>`. */
  useSyncEngine(options?: { readonly maxConflicts?: number }): UseSyncEngineResult<S>
  /** Reactive live query bound to `<SyncProvider>` (zero config/deps boilerplate; isolated from status). */
  useLiveQuery<E extends EntityName<S>>(
    build: (qb: QueryBuilderOf<S>) => PureSelectBuilder<S, E>,
    options?: LiveQueryOptions,
  ): LiveQuerySnapshot<S, E>
  /** Access the typed `database` facade without subscribing to sync status or query updates. */
  useDatabase(): DatabaseOf<S>
  /** Subscribe only to `status`, `ready`, and `sync`/`subscribe`/`unsubscribe` controls. */
  useSyncStatus(): UseSyncStatusResult
}

/** React hook bundle returned by {@link createSyncReactHooks}. */
export type SyncReactHooks = {
  useSyncEngine<S extends Definition>(
    syncConfig: SyncConfig<S>,
    options: UseSyncEngineOptions,
  ): UseSyncEngineResult<S>
  useLiveQuery<S extends Definition, E extends EntityName<S>>(
    target: UseSyncEngineResult<S> | SyncEngine<S>,
    build: (qb: QueryBuilderOf<S>) => PureSelectBuilder<S, E>,
    options?: LiveQueryOptions,
  ): LiveQuerySnapshot<S, E>
  createTypedSyncHooks<S extends Definition>(syncConfig: SyncConfig<S>): TypedSyncHooks<S>
}

type ProviderContextValue<S extends Definition> = {
  readonly schema: Schema<S>
  readonly scope: string
  readonly engine: SyncEngine<S> | undefined
  readonly ready: boolean
  readonly serverStatus: SyncStatus
  readonly database: DatabaseOf<S>
}

const NOOP_SUBSCRIBE = () => () => {}

const LOADING_QUERY_SNAPSHOT: LiveQuerySnapshot<Definition, string> = Object.freeze({
  status: 'loading',
  rows: Object.freeze([]),
  complete: false,
})

function hasBrowserIndexedDB(options: BrowserSyncEngineOptions): boolean {
  if (options.indexedDB && options.keyRange) return true
  const g = globalThis as unknown as { indexedDB?: unknown, IDBKeyRange?: unknown }
  return Boolean(g.indexedDB && g.IDBKeyRange)
}

function makeServerStatus(scope: string): SyncStatus {
  return Object.freeze({
    state: 'idle',
    scope,
    confirmedSeq: 0,
    pendingCount: 0,
    activeStreams: Object.freeze([]),
  })
}

function isEngineHandle<S extends Definition>(
  target: UseSyncEngineResult<S> | SyncEngine<S>,
): target is UseSyncEngineResult<S> {
  return 'ready' in target && 'clearConflicts' in target
}

function makeUnmountedDatabase<S extends Definition>(schema: Schema<S>): DatabaseOf<S> {
  const unmounted: DatabaseDriver = {
    query: () => Promise.reject(new Error('SyncEngine is not mounted yet (cannot execute queries during SSR)')),
    write: () => Promise.reject(new Error('SyncEngine is not mounted yet (cannot execute writes during SSR)')),
  }
  return createDatabase(schema, unmounted)
}

function registerServiceWorkerIfSupported(swUrl: string | false): void {
  if (swUrl === false) return
  type SWRegisterLike = { register(url: string, opts?: { type?: 'module' | 'classic' }): Promise<unknown> }
  const sw = (globalThis as unknown as { navigator?: { serviceWorker?: SWRegisterLike } }).navigator?.serviceWorker
  if (!sw?.register) return
  void sw.register(swUrl, { type: 'module' }).catch(() => {
    // Graceful fallback: SyncEngine runs in-tab under Web Locks when SW registration fails.
  })
}

/**
 * Construct SSR-safe React / `vinext` sync hooks (`useSyncEngine`, `useLiveQuery`, and
 * `createTypedSyncHooks`) over standard React 18/19 primitives.
 */
export function createSyncReactHooks(react: ReactHooksLike): SyncReactHooks {
  // Shared internal hook acquiring a ref-counted engine WITHOUT subscribing to status or conflicts.
  function useEngineLease<S extends Definition>(
    syncConfig: SyncConfig<S>,
    options: BrowserSyncEngineOptions & { readonly registry?: BrowserEngineRegistry },
  ): ProviderContextValue<S> {
    const registry = options.registry ?? defaultBrowserEngineRegistry
    const engineKey = `${accountDbName(syncConfig.dbName, options.account)}\0${syncConfig.endpoint}\0${options.scope}`

    const optionsRef = react.useRef(options)
    optionsRef.current = options

    const [lease, setLease] = react.useState<AcquiredSyncEngine<S> | undefined>(undefined)
    const [ready, setReady] = react.useState(false)

    react.useEffect(() => {
      if (!hasBrowserIndexedDB(optionsRef.current)) return
      let cancelled = false
      const acquired = registry.acquire(syncConfig, optionsRef.current)
      setLease(acquired)
      setReady(false)

      void acquired.ready.then(() => {
        if (!cancelled) setReady(true)
      }, () => {
        // Initialization failure is surfaced via engine.status().
      })

      return () => {
        cancelled = true
        acquired.release()
      }
    }, [registry, syncConfig, engineKey])

    const serverStatus = react.useMemo(() => makeServerStatus(options.scope), [options.scope])
    const activeEngine = lease?.engine
    const database = react.useMemo(
      () => activeEngine ? activeEngine.database : makeUnmountedDatabase(syncConfig.schema),
      [activeEngine, syncConfig.schema],
    )

    return react.useMemo<ProviderContextValue<S>>(() => ({
      schema: syncConfig.schema,
      scope: options.scope,
      engine: activeEngine,
      ready,
      serverStatus,
      database,
    }), [syncConfig.schema, options.scope, activeEngine, ready, serverStatus, database])
  }

  function useStatusFromEngine<S extends Definition>(
    activeEngine: SyncEngine<S> | undefined,
    serverStatus: SyncStatus,
  ): SyncStatus {
    const subscribeStatus = react.useMemo(() => {
      if (!activeEngine) return NOOP_SUBSCRIBE
      return (listener: () => void) => activeEngine.onStatusChange(() => listener())
    }, [activeEngine])

    const getStatus = react.useMemo(() => {
      if (!activeEngine) return () => serverStatus
      return () => activeEngine.status()
    }, [activeEngine, serverStatus])

    return react.useSyncExternalStore(subscribeStatus, getStatus, () => serverStatus)
  }

  function useConflictsFromEngine<S extends Definition>(
    activeEngine: SyncEngine<S> | undefined,
    maxConflicts: number,
  ): readonly [readonly ConflictEvent[], () => void] {
    const [conflicts, setConflicts] = react.useState<readonly ConflictEvent[]>([])
    react.useEffect(() => {
      setConflicts([])
      if (!activeEngine) return
      return activeEngine.onConflict(conflict => {
        setConflicts(prev => {
          const next = [...prev, conflict]
          return next.length > maxConflicts ? next.slice(next.length - maxConflicts) : next
        })
      })
    }, [activeEngine, maxConflicts])
    const clearConflicts = react.useMemo(() => () => setConflicts([]), [])
    return [conflicts, clearConflicts] as const
  }

  function useLiveQueryInternal<S extends Definition, E extends EntityName<S>>(
    schema: Schema<S>,
    engine: SyncEngine<S> | undefined,
    build: (qb: QueryBuilderOf<S>) => PureSelectBuilder<S, E>,
    options: LiveQueryOptions = {},
  ): LiveQuerySnapshot<S, E> {
    const autoSubscribe = options.autoSubscribe ?? true
    const syncOnMount = options.syncOnMount ?? false

    const pureQb = react.useMemo(() => createQueryBuilder(schema), [schema])
    const built = build(pureQb)
    const query = built.toQuery()
    const key = canonicalQueryKey(query)

    const buildRef = react.useRef(build)
    buildRef.current = build

    const liveQuery = react.useMemo<LiveQuery<S, E> | undefined>(() => {
      if (!engine) return undefined
      return engine.watch(qb => buildRef.current(qb), { autoSubscribe, syncOnMount })
    }, [engine, key, autoSubscribe, syncOnMount])

    react.useEffect(() => {
      if (!liveQuery) return
      return () => liveQuery.close()
    }, [liveQuery])

    const subscribe = react.useMemo(() => {
      if (!liveQuery) return NOOP_SUBSCRIBE
      return (listener: () => void) => liveQuery.subscribe(listener)
    }, [liveQuery])

    const getSnapshot = react.useMemo(() => {
      if (!liveQuery) return () => LOADING_QUERY_SNAPSHOT as unknown as LiveQuerySnapshot<S, E>
      return () => liveQuery.getSnapshot()
    }, [liveQuery])

    return react.useSyncExternalStore(
      subscribe,
      getSnapshot,
      () => LOADING_QUERY_SNAPSHOT as unknown as LiveQuerySnapshot<S, E>,
    )
  }

  function useSyncEngine<S extends Definition>(
    syncConfig: SyncConfig<S>,
    options: UseSyncEngineOptions,
  ): UseSyncEngineResult<S> {
    const maxConflicts = options.maxConflicts ?? 50
    const ctx = useEngineLease(syncConfig, options)
    const status = useStatusFromEngine(ctx.engine, ctx.serverStatus)
    const [conflicts, clearConflicts] = useConflictsFromEngine(ctx.engine, maxConflicts)

    return react.useMemo<UseSyncEngineResult<S>>(() => ({
      schema: ctx.schema,
      engine: ctx.engine,
      ready: ctx.ready,
      database: ctx.database,
      status,
      conflicts,
      clearConflicts,
      sync: () => ctx.engine ? ctx.engine.sync() : Promise.resolve(undefined),
      subscribe: stream => ctx.engine ? ctx.engine.subscribe(stream) : Promise.resolve(undefined),
      unsubscribe: streamId => ctx.engine ? ctx.engine.unsubscribe(streamId) : Promise.resolve(),
    }), [ctx.schema, ctx.engine, ctx.ready, ctx.database, status, conflicts])
  }

  function useLiveQuery<S extends Definition, E extends EntityName<S>>(
    target: UseSyncEngineResult<S> | SyncEngine<S>,
    build: (qb: QueryBuilderOf<S>) => PureSelectBuilder<S, E>,
    options: LiveQueryOptions = {},
  ): LiveQuerySnapshot<S, E> {
    const schema = target.schema
    const engine = isEngineHandle(target) ? (target.ready ? target.engine : undefined) : target
    return useLiveQueryInternal(schema, engine, build, options)
  }

  function createTypedSyncHooks<S extends Definition>(syncConfig: SyncConfig<S>): TypedSyncHooks<S> {
    const Context = react.createContext<ProviderContextValue<S> | undefined>(undefined)

    function useRequiredContext(hookName: string): ProviderContextValue<S> {
      const ctx = react.useContext(Context)
      if (!ctx) {
        throw new Error(`${hookName}() must be called inside <SyncProvider>`)
      }
      return ctx
    }

    function SyncProvider(props: SyncProviderProps): ReactElementLike {
      const { children, swUrl = '/sync-sw.js', ...engineOptions } = props
      const ctxValue = useEngineLease(syncConfig, engineOptions)

      react.useEffect(() => {
        registerServiceWorkerIfSupported(swUrl)
      }, [swUrl])

      return react.createElement(Context.Provider, { value: ctxValue }, children)
    }

    return {
      SyncProvider,
      useDatabase(): DatabaseOf<S> {
        return useRequiredContext('useDatabase').database
      },
      useSyncStatus(): UseSyncStatusResult {
        const ctx = useRequiredContext('useSyncStatus')
        const status = useStatusFromEngine(ctx.engine, ctx.serverStatus)
        return react.useMemo<UseSyncStatusResult>(() => ({
          status,
          ready: ctx.ready,
          sync: () => ctx.engine ? ctx.engine.sync() : Promise.resolve(undefined),
          subscribe: stream => ctx.engine ? ctx.engine.subscribe(stream) : Promise.resolve(undefined),
          unsubscribe: streamId => ctx.engine ? ctx.engine.unsubscribe(streamId) : Promise.resolve(),
        }), [status, ctx.ready, ctx.engine])
      },
      useLiveQuery<E extends EntityName<S>>(
        build: (qb: QueryBuilderOf<S>) => PureSelectBuilder<S, E>,
        options: LiveQueryOptions = {},
      ): LiveQuerySnapshot<S, E> {
        const ctx = useRequiredContext('useLiveQuery')
        return useLiveQueryInternal(ctx.schema, ctx.ready ? ctx.engine : undefined, build, options)
      },
      useSyncEngine(opts?: { readonly maxConflicts?: number }): UseSyncEngineResult<S> {
        const ctx = useRequiredContext('useSyncEngine')
        const status = useStatusFromEngine(ctx.engine, ctx.serverStatus)
        const [conflicts, clearConflicts] = useConflictsFromEngine(ctx.engine, opts?.maxConflicts ?? 50)
        return react.useMemo<UseSyncEngineResult<S>>(() => ({
          schema: ctx.schema,
          engine: ctx.engine,
          ready: ctx.ready,
          database: ctx.database,
          status,
          conflicts,
          clearConflicts,
          sync: () => ctx.engine ? ctx.engine.sync() : Promise.resolve(undefined),
          subscribe: stream => ctx.engine ? ctx.engine.subscribe(stream) : Promise.resolve(undefined),
          unsubscribe: streamId => ctx.engine ? ctx.engine.unsubscribe(streamId) : Promise.resolve(),
        }), [ctx.schema, ctx.engine, ctx.ready, ctx.database, status, conflicts])
      },
    }
  }

  return { useSyncEngine, useLiveQuery, createTypedSyncHooks }
}
