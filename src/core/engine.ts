import type { Definition, Schema } from './schema.ts'
import { valuesEqual, type FieldPredicate, type Query, type Row, type Stream, type Value } from './query.ts'
import type { ConflictEvent, PushOutcome } from './mutation.ts'
import {
  createDatabase, createQueryBuilder, type DatabaseDriver, type DatabaseOf, type EntityName,
  type PureSelectBuilder, type QueryBuilderOf, type TypedRow,
} from './database.ts'
import type { LocalStorageAdapter } from '../storage/types.ts'
import { SyncHttpError, type SyncTransport } from '../client/remote.ts'

/** High-level lifecycle state exposed by {@link SyncEngine.status}. */
export type SyncState = 'idle' | 'syncing' | 'offline' | 'error'

/**
 * Inspectable live synchronization snapshot (UR004).
 * Designed as an immutable value object compatible with UI subscriptions (e.g. `useSyncExternalStore`).
 */
export type SyncStatus = {
  readonly state: SyncState
  readonly scope: string
  readonly confirmedSeq: number
  readonly pendingCount: number
  readonly activeStreams: readonly string[]
  readonly lastSyncedAt?: number
  readonly lastError?: string
}

/** Summary returned by each completed {@link SyncEngine.sync} or {@link SyncEngine.subscribe} call. */
export type SyncSummary = {
  readonly confirmedSeq: number
  readonly pushed: readonly PushOutcome[]
  readonly conflicts: readonly ConflictEvent[]
  readonly resynced: boolean
}

/** Event emitted by {@link SyncEngine.onUpdate} whenever local state changes (UC002 reactive refresh). */
export type SyncUpdateEvent = {
  readonly source: 'local' | 'sync' | 'broadcast'
  readonly status: SyncStatus
  /** Entities whose local data changed, or `undefined` when any entity may have changed (e.g. full resync). */
  readonly changedEntities?: readonly string[]
}

/** Immutable snapshot emitted by a {@link LiveQuery} (directly compatible with `useSyncExternalStore`). */
export type LiveQuerySnapshot<S extends Definition, E extends EntityName<S>> = {
  readonly status: 'loading' | 'ready' | 'error'
  readonly rows: readonly TypedRow<S, E>[]
  readonly complete: boolean
  readonly next?: string
  readonly error?: Error
}

/** Options controlling reactive {@link SyncEngine.watch} behavior. */
export type LiveQueryOptions = {
  /** Automatically subscribe to the covering stream when local coverage is incomplete (defaults to `true`). */
  readonly autoSubscribe?: boolean
  /** Trigger a non-blocking background `sync()` when the first listener subscribes (defaults to `false`). */
  readonly syncOnMount?: boolean
}

/**
 * Reactive, deduplicated live query over local storage ([ADR011]).
 *
 * Exposes `getSnapshot()` + `subscribe(listener)` matching React's `useSyncExternalStore`,
 * skips re-reads on unrelated entity updates, deduplicates unchanged row results structurally,
 * and fences async IndexedDB reads against out-of-order completion.
 */
export type LiveQuery<S extends Definition, E extends EntityName<S>> = {
  /** Canonical deterministic key identifying this query's entity, predicates, cursor, and limit. */
  readonly key: string
  /** Underlying storage-agnostic `Query` AST. */
  readonly query: Query
  /** Synchronous current snapshot (referentially stable unless result data changes). */
  getSnapshot(): LiveQuerySnapshot<S, E>
  /** Subscribe to snapshot changes; returns an unsubscribe function. */
  subscribe(listener: () => void): () => void
  /** Force an immediate local re-read. */
  refresh(): Promise<void>
  /** Detach this handle (releasing shared resources once no handles remain). */
  close(): void
}

/** Minimal structural W3C Web Locks API interface (`navigator.locks`). */
export type LockManagerLike = {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>
}

/** Minimal structural W3C `BroadcastChannel` interface for multi-tab / Service Worker updates. */
export type BroadcastChannelLike = {
  postMessage(message: unknown): void
  onmessage: ((event: { readonly data: unknown }) => void) | null
  close(): void
}

/**
 * Bridge from a browser tab's {@link SyncEngine} to an active Service Worker ([ADR010]).
 *
 * When `postSync(scope)` returns `false` (e.g. Safari/Firefox before SW activation or no SW),
 * `SyncEngine` falls back transparently to running the Web-Lock-guarded sync cycle in the tab.
 */
export type ServiceWorkerBridge = {
  /** Post `{ type: 'sync-engine:sync', scope }` to the active Service Worker; returns `true` if delivered. */
  postSync(scope: string): boolean
  /** Register a Chromium Background Sync tag (`sync-engine:<scope>`) if supported by the browser. */
  registerBackgroundSync?(scope: string): Promise<boolean>
}

/** Callback notified whenever a server rejection or rebase drops a pending local transaction. */
export type ConflictListener = (conflict: ConflictEvent) => void

/** Callback notified whenever {@link SyncStatus} transitions. */
export type StatusListener = (status: SyncStatus) => void

/** Callback notified whenever local database state changes (local write, sync, or SW broadcast). */
export type UpdateListener = (event: SyncUpdateEvent) => void

/** Configuration options for {@link createSyncEngine}. */
export type SyncEngineOptions<S extends Definition> = {
  readonly schema: Schema<S>
  /** Dataset isolation scope (e.g. workspace or tenant identifier). */
  readonly scope: string
  /** Local persistent optimistic replica adapter (e.g. `IndexedDBLocalStorage`). */
  readonly local: LocalStorageAdapter
  /** Remote sync transport (e.g. `HttpSyncClient` or `DirectSyncTransport`). */
  readonly remote: SyncTransport
  /** Page size used when bootstrapping or resyncing streams (defaults to `100`). */
  readonly snapshotPageSize?: number
  /** When `true`, local database writes trigger a coalesced background `sync()` (defaults to `false`). */
  readonly autoSync?: boolean
  /** Optional Web Locks manager to serialize sync across tabs and the Service Worker. */
  readonly locks?: LockManagerLike
  /** Optional `BroadcastChannel` for tab ↔ Service Worker status/conflict/update notifications. */
  readonly channel?: BroadcastChannelLike
  /** Optional Service Worker bridge; when controlling, `sync()` delegates to the Service Worker. */
  readonly serviceWorker?: ServiceWorkerBridge
  /** Optional initial conflict listener registered before first sync. */
  readonly onConflict?: ConflictListener
}

/**
 * Client-side offline-first sync orchestrator (UR001–UR004, UC002).
 *
 * Exposes the unified typed {@link database} facade over the local optimistic replica,
 * reactive {@link watch} live queries, single-flight push/pull/rebase cycles (in-tab or
 * delegated to a Service Worker under a shared Web Lock), and automatic compaction recovery.
 */
export type SyncEngine<S extends Definition> = {
  /** Schema bound to this engine (used by React/framework wrappers for pure query building). */
  readonly schema: Schema<S>
  /** Unified typed `database.from(entity).[select/insert/update/delete]` backed by local storage. */
  readonly database: DatabaseOf<S>
  /** Initialize local storage, load current status, and resume any interrupted stream bootstraps. */
  initialize(): Promise<void>
  /** Return the current immutable {@link SyncStatus} snapshot. */
  status(): SyncStatus
  /** Create or attach to a deduplicated reactive {@link LiveQuery} for a typed select builder. */
  watch<E extends EntityName<S>>(
    build: (qb: QueryBuilderOf<S>) => PureSelectBuilder<S, E>,
    options?: LiveQueryOptions,
  ): LiveQuery<S, E>
  /** Subscribe to `stream`, bootstrapping via paginated snapshots + catch-up deltas to a consistent cut. */
  subscribe(stream: Stream): Promise<SyncSummary>
  /** Unsubscribe from `streamId` and evict unowned non-pinned cached records. */
  unsubscribe(streamId: string): Promise<void>
  /** Run one serialized push → pull → rebase cycle (delegating to the Service Worker when active). */
  sync(): Promise<SyncSummary>
  /** Register a conflict listener; returns an unsubscribe function. */
  onConflict(listener: ConflictListener): () => void
  /** Register a status listener; returns an unsubscribe function. */
  onStatusChange(listener: StatusListener): () => void
  /** Register an update listener fired after local writes, syncs, or Service Worker broadcasts. */
  onUpdate(listener: UpdateListener): () => void
  /** Release listeners, live queries, BroadcastChannel, and close the underlying local storage adapter. */
  close(): void
}

type BroadcastPayload = {
  readonly type: 'sync-engine:updated'
  readonly scope: string
  readonly status: SyncStatus
  readonly conflicts: readonly ConflictEvent[]
  readonly resynced: boolean
  readonly changedEntities?: readonly string[]
}

function isBroadcastUpdate(data: unknown, scope: string): data is BroadcastPayload {
  return typeof data === 'object' && data !== null &&
    (data as { type?: unknown }).type === 'sync-engine:updated' &&
    (data as { scope?: unknown }).scope === scope
}

function encodeValueKey(value: Value): string {
  if (typeof value === 'boolean') return value ? 'b:1' : 'b:0'
  if (typeof value === 'number') return `n:${value}`
  if (typeof value === 'string') return `s:${JSON.stringify(value)}`
  let hex = 'u:'
  for (let i = 0; i < value.byteLength; i++) hex += value[i].toString(16).padStart(2, '0')
  return hex
}

function encodePredicateKey(pred: FieldPredicate): string {
  if (pred.kind === 'in') {
    const items = pred.values.map(encodeValueKey).sort()
    return `in:${JSON.stringify(pred.arrow)}:[${items.join(',')}]`
  }
  return `${pred.kind}:${JSON.stringify(pred.arrow)}:${encodeValueKey(pred.value)}`
}

/** Compute a canonical deterministic string key for any {@link Query} (order-independent over `where`). */
export function canonicalQueryKey(query: Query): string {
  if (query.kind === 'get') {
    return `get:${JSON.stringify(query.entity)}:${JSON.stringify(query.key)}`
  }
  const where = (query.where ?? []).map(encodePredicateKey).sort().join('&')
  const after = query.after === undefined ? '' : JSON.stringify(query.after)
  const limit = query.limit === undefined ? '' : String(query.limit)
  return `select:${JSON.stringify(query.entity)}|w:${where}|a:${after}|l:${limit}`
}

function streamFromQuery(query: Query, streamId: string): Stream {
  if (query.kind === 'get') {
    return { id: streamId, coverageMode: 'point', entity: query.entity, key: query.key }
  }
  const where = query.where ?? []
  if (where.length === 0) {
    return { id: streamId, coverageMode: 'fullEntity', entity: query.entity }
  }
  return { id: streamId, coverageMode: 'predicate', entity: query.entity, where }
}

function rowsEqual(a: readonly Row[], b: readonly Row[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const ra = a[i]
    const rb = b[i]
    if (ra.entity !== rb.entity || ra.id !== rb.id || ra.rev !== rb.rev) return false
    const ka = Object.keys(ra.values)
    const kb = Object.keys(rb.values)
    if (ka.length !== kb.length) return false
    for (const k of ka) {
      if (!Object.hasOwn(rb.values, k) || !valuesEqual(ra.values[k], rb.values[k])) return false
    }
  }
  return true
}

/**
 * Create a {@link ServiceWorkerBridge} bound to `navigator.serviceWorker` in browser environments.
 * Gracefully degrades when Service Workers or the Background Sync API are unavailable.
 */
export function createBrowserServiceWorkerBridge(): ServiceWorkerBridge {
  type SWContainerLike = {
    controller?: { postMessage(message: unknown): void } | null
    ready?: Promise<{ sync?: { register(tag: string): Promise<void> } }>
  }
  const container = () =>
    (globalThis as unknown as { navigator?: { serviceWorker?: SWContainerLike } }).navigator?.serviceWorker

  return {
    postSync(scope: string): boolean {
      const controller = container()?.controller
      if (!controller) return false
      controller.postMessage({ type: 'sync-engine:sync', scope })
      return true
    },
    async registerBackgroundSync(scope: string): Promise<boolean> {
      const ready = container()?.ready
      if (!ready) return false
      try {
        const reg = await ready
        if (!reg.sync) return false
        await reg.sync.register(`sync-engine:${scope}`)
        return true
      } catch {
        return false
      }
    },
  }
}

type SharedLiveEntry = {
  readonly key: string
  readonly query: Query
  readonly autoSubscribe: boolean
  readonly syncOnMount: boolean
  snapshot: LiveQuerySnapshot<Definition, string>
  generation: number
  subscribedStream: boolean
  mounted: boolean
  readonly listeners: Set<() => void>
  refresh(): Promise<void>
}

/** Create a framework-agnostic {@link SyncEngine} coordinating `local` storage and `remote` transport. */
export function createSyncEngine<S extends Definition>(
  options: SyncEngineOptions<S>,
): SyncEngine<S> {
  const {
    schema,
    scope,
    local,
    remote,
    snapshotPageSize = 100,
    autoSync = false,
    locks,
    channel,
    serviceWorker,
  } = options

  const lockName = `sync-engine:${scope}`
  const pureBuilder = createQueryBuilder(schema)
  const conflictListeners = new Set<ConflictListener>()
  const statusListeners = new Set<StatusListener>()
  const updateListeners = new Set<UpdateListener>()
  const liveEntries = new Map<string, SharedLiveEntry>()
  if (options.onConflict) conflictListeners.add(options.onConflict)

  let currentStatus: SyncStatus = {
    state: 'idle',
    scope,
    confirmedSeq: 0,
    pendingCount: 0,
    activeStreams: [],
  }

  let activeSync: Promise<SyncSummary> | undefined
  let rerunRequested = false
  let pendingSwWaiters: {
    resolve: (summary: SyncSummary) => void
    reject: (err: Error) => void
  }[] = []

  function withScopeLock<T>(fn: () => Promise<T>): Promise<T> {
    return locks ? locks.request(lockName, fn) : fn()
  }

  function emitStatus(next: SyncStatus): void {
    currentStatus = next
    for (const listener of statusListeners) listener(currentStatus)
  }

  function emitConflicts(conflicts: readonly ConflictEvent[]): void {
    for (const conflict of conflicts) {
      for (const listener of conflictListeners) listener(conflict)
    }
  }

  function notifyLiveQueries(changedEntities?: readonly string[]): void {
    const affected = changedEntities ? new Set(changedEntities) : undefined
    for (const entry of liveEntries.values()) {
      if (entry.listeners.size === 0) continue
      if (affected !== undefined && !affected.has(entry.query.entity)) continue
      void entry.refresh()
    }
  }

  function emitUpdate(source: SyncUpdateEvent['source'], changedEntities?: readonly string[]): void {
    const event: SyncUpdateEvent = {
      source,
      status: currentStatus,
      ...(changedEntities !== undefined ? { changedEntities } : {}),
    }
    for (const listener of updateListeners) listener(event)
    notifyLiveQueries(changedEntities)
  }

  function postBroadcast(
    conflicts: readonly ConflictEvent[],
    resynced: boolean,
    changedEntities?: readonly string[],
  ): void {
    if (!channel) return
    const payload: BroadcastPayload = {
      type: 'sync-engine:updated',
      scope,
      status: currentStatus,
      conflicts,
      resynced,
      ...(changedEntities !== undefined ? { changedEntities } : {}),
    }
    channel.postMessage(payload)
  }

  if (channel) {
    channel.onmessage = event => {
      if (!isBroadcastUpdate(event?.data, scope)) return
      const msg = event.data
      emitStatus(msg.status)
      emitConflicts(msg.conflicts)
      emitUpdate('broadcast', msg.changedEntities)

      const waiters = pendingSwWaiters
      pendingSwWaiters = []
      if (msg.status.state === 'offline' || msg.status.state === 'error') {
        const err = new Error(msg.status.lastError ?? `Background sync ${msg.status.state}`)
        for (const w of waiters) w.reject(err)
      } else {
        const summary: SyncSummary = {
          confirmedSeq: msg.status.confirmedSeq,
          pushed: [],
          conflicts: msg.conflicts,
          resynced: msg.resynced,
        }
        for (const w of waiters) w.resolve(summary)
      }
    }
  }

  async function refreshStatus(
    state: SyncState,
    extra: { lastSyncedAt?: number, lastError?: string } = {},
  ): Promise<void> {
    const [scopeState, pending, streams] = await Promise.all([
      local.getScopeState(scope),
      local.getPending(scope),
      local.getStreams(scope),
    ])
    emitStatus({
      state,
      scope,
      confirmedSeq: scopeState.confirmedSeq,
      pendingCount: pending.length,
      activeStreams: streams.filter(s => s.status === 'active').map(s => s.stream.id),
      ...(extra.lastSyncedAt !== undefined
        ? { lastSyncedAt: extra.lastSyncedAt }
        : currentStatus.lastSyncedAt !== undefined
          ? { lastSyncedAt: currentStatus.lastSyncedAt }
          : {}),
      ...(extra.lastError !== undefined ? { lastError: extra.lastError } : {}),
    })
  }

  async function bootstrapStream(
    stream: Stream,
    resumeFrom?: { snapshotSeq: number, pageCursor?: string },
  ): Promise<{ summary: SyncSummary, entities: string[] }> {
    let snapshotSeq = resumeFrom?.snapshotSeq
    let cursor = resumeFrom?.pageCursor
    let firstPage = resumeFrom === undefined

    while (firstPage || cursor !== undefined) {
      const page = await remote.snapshot(scope, stream, {
        ...(cursor !== undefined ? { after: cursor } : {}),
        limit: snapshotPageSize,
      })
      if (snapshotSeq === undefined) snapshotSeq = page.snapshotSeq
      await local.stageSnapshotPage(scope, stream, snapshotSeq, page.rows, page.next)
      cursor = page.next
      firstPage = false
    }

    const startSeq = snapshotSeq ?? 0
    const activeStreams = (await local.getStreams(scope))
      .filter(s => s.status === 'active' && s.stream.id !== stream.id)
      .map(s => s.stream)
    const scopeState = await local.getScopeState(scope)

    const catchupNew = await remote.pull(scope, [stream], startSeq)
    if (catchupNew.resyncRequired) {
      return bootstrapStream(stream)
    }

    let throughSeq = catchupNew.throughSeq
    const combinedDeltas = [...catchupNew.streamDeltas]

    if (activeStreams.length > 0 && scopeState.confirmedSeq < throughSeq) {
      const catchupExisting = await remote.pull(scope, activeStreams, scopeState.confirmedSeq)
      if (!catchupExisting.resyncRequired) {
        throughSeq = Math.max(throughSeq, catchupExisting.throughSeq)
        combinedDeltas.push(...catchupExisting.streamDeltas)
      }
    }

    const activated = await local.activateStagedStream(scope, stream.id, throughSeq, combinedDeltas)
    emitConflicts(activated.conflicts)
    const entities = new Set<string>([stream.entity])
    for (const d of combinedDeltas) entities.add(d.event.entity)
    for (const c of activated.conflicts) {
      for (const e of c.transaction.effects) entities.add(e.entity)
    }

    return {
      entities: [...entities],
      summary: {
        confirmedSeq: activated.confirmedSeq,
        pushed: [],
        conflicts: activated.conflicts,
        resynced: true,
      },
    }
  }

  async function executeSyncCycle(): Promise<SyncSummary> {
    return withScopeLock(async () => {
      await refreshStatus('syncing')
      try {
        const pending = await local.getPending(scope)
        const pushed = pending.length > 0 ? await remote.push(scope, pending) : []
        const touchedByPending = new Set<string>()
        for (const tx of pending) {
          for (const effect of tx.effects) touchedByPending.add(effect.entity)
        }

        const storedStreams = await local.getStreams(scope)
        const activeStreams = storedStreams.filter(s => s.status === 'active').map(s => s.stream)
        const scopeState = await local.getScopeState(scope)

        if (activeStreams.length === 0) {
          const latestSeq = pushed.reduce(
            (max, o) => (o.status === 'accepted' ? Math.max(max, o.seq) : max),
            scopeState.confirmedSeq,
          )
          const rebased = await local.rebase(scope, {
            throughSeq: latestSeq,
            streamDeltas: [],
            outcomes: pushed,
          })
          emitConflicts(rebased.conflicts)
          const changed = [...touchedByPending]
          await refreshStatus('idle', { lastSyncedAt: Date.now() })
          emitUpdate('sync', changed)
          postBroadcast(rebased.conflicts, false, changed)
          return { confirmedSeq: rebased.confirmedSeq, pushed, conflicts: rebased.conflicts, resynced: false }
        }

        const pulled = await remote.pull(scope, activeStreams, scopeState.confirmedSeq)
        if (!pulled.resyncRequired) {
          const rebased = await local.rebase(scope, {
            throughSeq: Math.max(scopeState.confirmedSeq, pulled.throughSeq),
            streamDeltas: pulled.streamDeltas,
            outcomes: pushed,
          })
          emitConflicts(rebased.conflicts)
          const changedSet = new Set<string>(touchedByPending)
          for (const d of pulled.streamDeltas) changedSet.add(d.event.entity)
          for (const c of rebased.conflicts) {
            for (const e of c.transaction.effects) changedSet.add(e.entity)
          }
          const changed = [...changedSet]
          await refreshStatus('idle', { lastSyncedAt: Date.now() })
          emitUpdate('sync', changed)
          postBroadcast(rebased.conflicts, false, changed)
          return { confirmedSeq: rebased.confirmedSeq, pushed, conflicts: rebased.conflicts, resynced: false }
        }

        const allConflicts: ConflictEvent[] = []
        let confirmedSeq = scopeState.confirmedSeq
        for (const stream of activeStreams) {
          const { summary } = await bootstrapStream(stream)
          confirmedSeq = Math.max(confirmedSeq, summary.confirmedSeq)
          allConflicts.push(...summary.conflicts)
        }
        if (pushed.length > 0) {
          const settled = await local.rebase(scope, {
            throughSeq: confirmedSeq,
            streamDeltas: [],
            outcomes: pushed,
          })
          confirmedSeq = settled.confirmedSeq
          allConflicts.push(...settled.conflicts)
          emitConflicts(settled.conflicts)
        }
        await refreshStatus('idle', { lastSyncedAt: Date.now() })
        // Full compaction resync: pass undefined so every live query refreshes.
        emitUpdate('sync', undefined)
        postBroadcast(allConflicts, true, undefined)
        return { confirmedSeq, pushed, conflicts: allConflicts, resynced: true }
      } catch (err) {
        const state: SyncState = err instanceof SyncHttpError && err.status >= 400 && err.status < 500
          ? 'error'
          : 'offline'
        const message = err instanceof Error ? err.message : String(err)
        await refreshStatus(state, { lastError: message })
        postBroadcast([], false, [])
        if (state === 'offline') {
          void serviceWorker?.registerBackgroundSync?.(scope).catch(() => {})
        }
        throw err
      }
    })
  }

  function runSingleFlightSync(): Promise<SyncSummary> {
    if (serviceWorker && channel && serviceWorker.postSync(scope)) {
      return new Promise<SyncSummary>((resolve, reject) => {
        pendingSwWaiters.push({ resolve, reject })
      })
    }
    if (activeSync) {
      rerunRequested = true
      return activeSync
    }
    const loop = (async (): Promise<SyncSummary> => {
      try {
        let last!: SyncSummary
        do {
          rerunRequested = false
          last = await executeSyncCycle()
        } while (rerunRequested)
        return last
      } finally {
        activeSync = undefined
      }
    })()
    activeSync = loop
    return loop
  }

  async function subscribeStream(stream: Stream): Promise<SyncSummary> {
    const existing = (await local.getStreams(scope)).find(s => s.stream.id === stream.id)
    if (existing?.status === 'active') {
      return {
        confirmedSeq: currentStatus.confirmedSeq,
        pushed: [],
        conflicts: [],
        resynced: false,
      }
    }
    await refreshStatus('syncing')
    try {
      const { summary, entities } = await withScopeLock(() => bootstrapStream(
        stream,
        existing ? { snapshotSeq: existing.snapshotSeq, pageCursor: existing.pageCursor } : undefined,
      ))
      await refreshStatus('idle', { lastSyncedAt: Date.now() })
      emitUpdate('sync', entities)
      postBroadcast(summary.conflicts, true, entities)
      return summary
    } catch (err) {
      const state: SyncState = err instanceof SyncHttpError && err.status >= 400 && err.status < 500
        ? 'error'
        : 'offline'
      const message = err instanceof Error ? err.message : String(err)
      await refreshStatus(state, { lastError: message })
      throw err
    }
  }

  function getOrCreateLiveEntry(query: Query, opts: LiveQueryOptions): SharedLiveEntry {
    const key = canonicalQueryKey(query)
    const existing = liveEntries.get(key)
    if (existing) return existing

    const entry: SharedLiveEntry = {
      key,
      query,
      autoSubscribe: opts.autoSubscribe ?? true,
      syncOnMount: opts.syncOnMount ?? false,
      snapshot: { status: 'loading', rows: [], complete: false },
      generation: 0,
      subscribedStream: false,
      mounted: false,
      listeners: new Set(),
      async refresh() {
        const gen = ++entry.generation
        try {
          const result = await local.query(scope, entry.query)
          // Discard stale out-of-order read if a newer refresh already started.
          if (gen !== entry.generation) return

          const prev = entry.snapshot
          const unchanged = prev.status === 'ready' &&
            prev.complete === result.complete &&
            prev.next === result.next &&
            rowsEqual(prev.rows as readonly Row[], result.rows)

          if (!unchanged) {
            entry.snapshot = {
              status: 'ready',
              rows: result.rows as unknown as readonly TypedRow<Definition, string>[],
              complete: result.complete,
              ...(result.next !== undefined ? { next: result.next } : {}),
            }
            for (const listener of entry.listeners) listener()
          }

          if (!result.complete && entry.autoSubscribe && !entry.subscribedStream) {
            entry.subscribedStream = true
            void subscribeStream(streamFromQuery(entry.query, `live:${entry.key}`)).catch(() => {
              entry.subscribedStream = false
            })
          }
        } catch (err) {
          if (gen !== entry.generation) return
          const error = err instanceof Error ? err : new Error(String(err))
          if (entry.snapshot.status === 'error' && entry.snapshot.error?.message === error.message) return
          entry.snapshot = { status: 'error', rows: [], complete: false, error }
          for (const listener of entry.listeners) listener()
        }
      },
    }

    liveEntries.set(key, entry)
    return entry
  }

  const baseDriver = local.driver(scope)
  const trackedDriver: DatabaseDriver = {
    query: q => baseDriver.query(q),
    write: async (operations, writeOptions) => {
      const result = await baseDriver.write(operations, writeOptions)
      if (result.ok) {
        const changed = [...new Set(result.effects.map(e => e.entity))]
        await refreshStatus(currentStatus.state)
        emitUpdate('local', changed)
        void serviceWorker?.registerBackgroundSync?.(scope).catch(() => {})
        if (autoSync) {
          void runSingleFlightSync().catch(() => { /* status already records offline/error */ })
        }
      }
      return result
    },
  }

  const database = createDatabase(schema, trackedDriver)

  return {
    schema,
    database,
    async initialize() {
      await local.initialize()
      await refreshStatus('idle')
      const interrupted = (await local.getStreams(scope)).filter(s => s.status === 'bootstrapping')
      for (const entry of interrupted) {
        try {
          await withScopeLock(() => bootstrapStream(entry.stream, {
            snapshotSeq: entry.snapshotSeq,
            pageCursor: entry.pageCursor,
          }))
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          await refreshStatus('offline', { lastError: message })
          break
        }
      }
      await refreshStatus(currentStatus.state)
      notifyLiveQueries(undefined)
    },
    status: () => currentStatus,
    watch<E extends EntityName<S>>(
      build: (qb: QueryBuilderOf<S>) => PureSelectBuilder<S, E>,
      watchOptions: LiveQueryOptions = {},
    ): LiveQuery<S, E> {
      const query = build(pureBuilder).toQuery()
      const entry = getOrCreateLiveEntry(query, watchOptions)
      const handleListeners = new Set<() => void>()

      return {
        key: entry.key,
        query: entry.query,
        getSnapshot: () => entry.snapshot as unknown as LiveQuerySnapshot<S, E>,
        subscribe(listener: () => void) {
          handleListeners.add(listener)
          entry.listeners.add(listener)
          if (!entry.mounted) {
            entry.mounted = true
            void entry.refresh()
            if (entry.syncOnMount) {
              void runSingleFlightSync().catch(() => {})
            }
          }
          return () => {
            handleListeners.delete(listener)
            entry.listeners.delete(listener)
            if (entry.listeners.size === 0) {
              liveEntries.delete(entry.key)
            }
          }
        },
        refresh: () => entry.refresh(),
        close() {
          for (const listener of handleListeners) entry.listeners.delete(listener)
          handleListeners.clear()
          if (entry.listeners.size === 0) liveEntries.delete(entry.key)
        },
      }
    },
    subscribe: stream => subscribeStream(stream),
    async unsubscribe(streamId: string): Promise<void> {
      await local.unsubscribeStream(scope, streamId)
      await refreshStatus(currentStatus.state)
      emitUpdate('local', undefined)
    },
    sync: () => runSingleFlightSync(),
    onConflict(listener: ConflictListener) {
      conflictListeners.add(listener)
      return () => { conflictListeners.delete(listener) }
    },
    onStatusChange(listener: StatusListener) {
      statusListeners.add(listener)
      return () => { statusListeners.delete(listener) }
    },
    onUpdate(listener: UpdateListener) {
      updateListeners.add(listener)
      return () => { updateListeners.delete(listener) }
    },
    close() {
      liveEntries.clear()
      conflictListeners.clear()
      statusListeners.clear()
      if (channel) {
        channel.onmessage = null
        channel.close()
      }
      local.close?.()
    },
  }
}
