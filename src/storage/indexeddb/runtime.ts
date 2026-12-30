import type { Schema } from '../../core/schema.ts'
import {
  projectOrderedKV, type OrderedKVSchema, type OrderedKVStore, type ReplicaMode,
} from '../../core/projection.ts'
import {
  cloneRecord, executeQuery, isQueryCovered, MemoryInstance, validateStream,
  type Query, type QueryResult, type RecordData, type Stream, type Value,
} from '../../core/query.ts'
import {
  commitLocalOptimistic, createLocalReplicaState, installSnapshot, rebase, unsubscribeStream,
  type BaseShadow, type Effect, type Guard, type LocalMutationInput, type LocalReplicaState,
  type PendingTransaction, type RebaseInput, type RejectionReason, type SnapshotInstallInput,
  type SnapshotRecord, type TaggedStreamEvent,
} from '../../core/mutation.ts'
import type { DatabaseDriver, WriteOperation } from '../../core/database.ts'
import { decodePayload, encodePayload, normalizeBytes } from '../codec.ts'
import type {
  AuthBinding, LocalCommitOutcome, LocalRebaseOutcome, LocalScopeState, LocalStorageAdapter,
  StoredStream,
} from '../types.ts'

/** Minimal structural W3C `IDBKeyRange` instance interface (browser-native and harness compatible). */
export type IDBKeyRangeLike = {
  readonly lower: unknown
  readonly upper: unknown
  readonly lowerOpen: boolean
  readonly upperOpen: boolean
}

/** Minimal structural W3C `IDBKeyRange` static constructor interface. */
export type IDBKeyRangeConstructor = {
  bound(lower: unknown, upper: unknown, lowerOpen?: boolean, upperOpen?: boolean): IDBKeyRangeLike
  only(value: unknown): IDBKeyRangeLike
}

/** Minimal structural W3C `IDBRequest` interface. */
export type IDBRequestLike<T = unknown> = {
  readonly result: T
  readonly error: unknown
  onsuccess: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
}

/** Minimal structural W3C `IDBOpenDBRequest` interface. */
export type IDBOpenDBRequestLike = IDBRequestLike<IDBDatabaseLike> & {
  onupgradeneeded: ((event: unknown) => void) | null
}

/** Minimal structural W3C `IDBCursorWithValue` interface. */
export type IDBCursorWithValueLike = {
  readonly key: unknown
  readonly value: unknown
  continue(): void
}

/** Minimal structural W3C `IDBObjectStore` interface. */
export type IDBObjectStoreLike = {
  get(key: unknown): IDBRequestLike<unknown>
  put(value: unknown, key?: unknown): IDBRequestLike<unknown>
  delete(key: unknown): IDBRequestLike<unknown>
  openCursor(range?: IDBKeyRangeLike | null): IDBRequestLike<IDBCursorWithValueLike | null>
}

/** Minimal structural W3C `IDBTransaction` interface. */
export type IDBTransactionLike = {
  readonly error: unknown
  objectStore(name: string): IDBObjectStoreLike
  abort(): void
  oncomplete: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
  onabort: ((event: unknown) => void) | null
}

/** Minimal structural W3C `IDBDatabase` interface. */
export type IDBDatabaseLike = {
  readonly objectStoreNames: { contains(name: string): boolean }
  createObjectStore(name: string): IDBObjectStoreLike
  transaction(storeNames: string | readonly string[], mode?: 'readonly' | 'readwrite'): IDBTransactionLike
  close(): void
}

/** Minimal structural W3C `IDBFactory` interface (`globalThis.indexedDB`). */
export type IDBFactoryLike = {
  open(name: string, version?: number): IDBOpenDBRequestLike
}

/** Configuration options for {@link IndexedDBLocalStorage}. */
export type IndexedDBLocalStorageOptions = {
  /** Database name (recommended: one database per account and remote endpoint). */
  readonly name: string
  /** Replica coverage mode (`'complete'` or `'partial'`; defaults to `'complete'`). */
  readonly replica?: ReplicaMode
  /** Stable replica UUID for this device/database (generated via `randomUUID` if omitted). */
  readonly replicaId?: string
  /** Schema version passed to `indexedDB.open(name, version)` (defaults to `1`). */
  readonly version?: number
  /** Override `IDBFactory` (defaults to `globalThis.indexedDB`). */
  readonly indexedDB?: IDBFactoryLike
  /** Override `IDBKeyRange` constructor (defaults to `globalThis.IDBKeyRange`). */
  readonly keyRange?: IDBKeyRangeConstructor
}

type EntityStoreMeta = {
  readonly entity: string
  readonly storeName: string
  readonly arrowToProp: Readonly<Record<string, string>>
  readonly propToArrow: Readonly<Record<string, string>>
  readonly arrows: readonly { readonly arrow: string, readonly prop: string }[]
}

type RawKV = Record<string, unknown>

function recordKey(entity: string, id: string): string {
  return `${entity}\0${id}`
}

function splitRecordKey(key: string): readonly [entity: string, id: string] {
  const idx = key.indexOf('\0')
  return [key.slice(0, idx), key.slice(idx + 1)]
}

/**
 * Optimistic local replica storage adapter backed by browser IndexedDB.
 *
 * Consumes `projectOrderedKV(schema, { role: 'local', replica })`, creates every application,
 * sync, and explicit lookup store (`sync_pending_by_tx`, `sync_by_stream`) using out-of-line
 * compound array keys, and executes every read-write state transition inside a single
 * synchronous-continuation `IDBTransaction` to avoid browser microtask auto-commit hazards.
 */
export class IndexedDBLocalStorage implements LocalStorageAdapter {
  readonly schema: Schema
  readonly plan: OrderedKVSchema
  private readonly name: string
  private readonly replicaMode: ReplicaMode
  private readonly defaultReplicaId: string
  private readonly version: number
  private readonly idbFactory: IDBFactoryLike
  private readonly keyRange: IDBKeyRangeConstructor
  private readonly entityStores: Readonly<Record<string, EntityStoreMeta>>
  private readonly allStoreNames: readonly string[]
  private readonly resolvedPendingByScope = new Map<string, Map<string, number>>()
  private db: IDBDatabaseLike | undefined

  constructor(schema: Schema, options: IndexedDBLocalStorageOptions) {
    this.schema = schema
    this.replicaMode = options.replica ?? 'complete'
    this.plan = projectOrderedKV(schema, { role: 'local', replica: this.replicaMode })
    this.name = options.name
    this.defaultReplicaId = options.replicaId ?? globalThis.crypto.randomUUID()
    this.version = options.version ?? 1

    const g = globalThis as unknown as { indexedDB?: IDBFactoryLike, IDBKeyRange?: IDBKeyRangeConstructor }
    const factory = options.indexedDB ?? g.indexedDB
    const range = options.keyRange ?? g.IDBKeyRange
    if (!factory || !range) {
      throw new Error('IndexedDB is not available in this environment; pass options.indexedDB and options.keyRange')
    }
    this.idbFactory = factory
    this.keyRange = range

    const entities: Record<string, EntityStoreMeta> = {}
    for (const store of this.plan.stores) {
      if (store.entity === undefined) continue
      const arrowToProp: Record<string, string> = {}
      const propToArrow: Record<string, string> = {}
      const arrows: { arrow: string, prop: string }[] = []
      for (const prop of store.properties) {
        if (prop.arrow === undefined) continue
        arrowToProp[prop.arrow] = prop.name
        propToArrow[prop.name] = prop.arrow
        arrows.push({ arrow: prop.arrow, prop: prop.name })
      }
      entities[store.entity] = {
        entity: store.entity,
        storeName: store.name,
        arrowToProp,
        propToArrow,
        arrows,
      }
    }
    this.entityStores = entities
    this.allStoreNames = this.plan.stores.map(s => s.name)
  }

  /** Open the IndexedDB database and create any missing projected object stores. */
  async initialize(): Promise<void> {
    if (this.db) return
    this.db = await new Promise<IDBDatabaseLike>((resolve, reject) => {
      const req = this.idbFactory.open(this.name, this.version)
      req.onupgradeneeded = () => {
        const database = req.result
        for (const store of this.plan.stores) {
          if (!database.objectStoreNames.contains(store.name)) {
            database.createObjectStore(store.name)
          }
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? new Error(`Failed to open IndexedDB "${this.name}"`))
    })
  }

  close(): void {
    this.db?.close()
    this.db = undefined
  }

  private requireDb(): IDBDatabaseLike {
    if (!this.db) throw new Error('IndexedDBLocalStorage is not initialized; call initialize() first')
    return this.db
  }

  // Ordered range matching every compound key whose prefix equals `prefix`.
  // In W3C IndexedDB key ordering, `[]` sorts strictly after every number, Date, string, and binary.
  private prefixRange(prefix: readonly unknown[]): IDBKeyRangeLike {
    return this.keyRange.bound([...prefix], [...prefix, []], false, true)
  }

  private runTx<T>(
    storeNames: readonly string[],
    mode: 'readonly' | 'readwrite',
    work: (tx: IDBTransactionLike, setResult: (value: T) => void, fail: (err: unknown) => void) => void,
  ): Promise<T> {
    const db = this.requireDb()
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeNames, mode)
      let settled = false
      let hasResult = false
      let resultValue: T | undefined

      const fail = (err: unknown) => {
        if (settled) return
        settled = true
        try { tx.abort() } catch { /* ignore already-aborted tx */ }
        reject(err)
      }

      tx.oncomplete = () => {
        if (settled) return
        settled = true
        resolve(hasResult ? (resultValue as T) : (undefined as T))
      }
      tx.onerror = () => {
        if (settled) return
        settled = true
        reject(tx.error ?? new Error('IndexedDB transaction failed'))
      }
      tx.onabort = () => {
        if (settled) return
        settled = true
        reject(tx.error ?? new Error('IndexedDB transaction aborted'))
      }

      try {
        work(tx, value => { hasResult = true; resultValue = value }, fail)
      } catch (err) {
        fail(err)
      }
    })
  }

  private scanAll(
    store: IDBObjectStoreLike,
    range: IDBKeyRangeLike,
    onDone: (items: { key: unknown[], value: RawKV }[]) => void,
    onFail: (err: unknown) => void,
  ): void {
    const items: { key: unknown[], value: RawKV }[] = []
    const req = store.openCursor(range)
    req.onsuccess = () => {
      const cursor = req.result
      if (!cursor) {
        onDone(items)
        return
      }
      items.push({ key: cursor.key as unknown[], value: cursor.value as RawKV })
      cursor.continue()
    }
    req.onerror = () => onFail(req.error ?? new Error('Cursor scan failed'))
  }

  private encodeEntityValue(meta: EntityStoreMeta, rev: number, values: RecordData): RawKV {
    const out: RawKV = { _rev: rev }
    for (const { arrow, prop } of meta.arrows) {
      const v = values[arrow]
      out[prop] = v instanceof Uint8Array ? new Uint8Array(v) : v
    }
    return out
  }

  private decodeEntityValue(meta: EntityStoreMeta, raw: RawKV): { rev: number, values: RecordData } {
    const values: Record<string, Value> = {}
    for (const { arrow, prop } of meta.arrows) {
      const v = raw[prop]
      values[arrow] = v instanceof Uint8Array ? new Uint8Array(v) : (v as Value)
    }
    return { rev: Number(raw._rev), values }
  }

  // Synchronously chain-read the full scope snapshot inside an active IDBTransaction.
  private loadScopeStateInTx(
    tx: IDBTransactionLike,
    scope: string,
    onLoaded: (loaded: {
      state: LocalReplicaState
      storedStreams: StoredStream[]
      rawAppKeys: Map<string, Set<string>>
      rawPendingSeqs: number[]
      rawPendingTxIds: string[]
      rawBaseKeys: string[]
      rawMembershipKeys: [string, string, string][]
    }) => void,
    onFail: (err: unknown) => void,
  ): void {
    const entityMetas = Object.values(this.entityStores)
    const stateReq = tx.objectStore('sync_state').get([scope])
    stateReq.onerror = () => onFail(stateReq.error)
    stateReq.onsuccess = () => {
      const stateRow = stateReq.result as RawKV | undefined
      const replica = stateRow ? String(stateRow.replica) : this.defaultReplicaId
      const lastOriginSeq = stateRow ? Number(stateRow.lastOriginSeq) : 0
      const confirmedSeq = stateRow ? Number(stateRow.confirmedSeq) : 0
      const acknowledgedOriginSeq = stateRow ? Number(stateRow.acknowledgedOriginSeq) : 0

      this.scanAll(tx.objectStore('sync_stream'), this.prefixRange([scope]), streamItems => {
        const storedStreams: StoredStream[] = streamItems.map(({ value }) => ({
          stream: decodePayload<Stream>(value.definition),
          status: value.status === 'active' ? 'active' : 'bootstrapping',
          snapshotSeq: Number(value.snapshotSeq),
          ...(value.pageCursor !== undefined ? { pageCursor: String(value.pageCursor) } : {}),
        }))
        const activeStreams = storedStreams.filter(s => s.status === 'active').map(s => s.stream)

        this.scanAll(tx.objectStore('sync_pending_tx'), this.prefixRange([scope]), pendingItems => {
          const pending: PendingTransaction[] = []
          const rawPendingSeqs: number[] = []
          const rawPendingTxIds: string[] = []
          for (const { key, value } of pendingItems) {
            const originSeq = Number(key[1])
            const txId = String(value.txId)
            rawPendingSeqs.push(originSeq)
            rawPendingTxIds.push(txId)
            pending.push({
              meta: { scope, origin: replica, originSeq, txId },
              digest: normalizeBytes(value.digest),
              guards: decodePayload<Guard[]>(value.guards),
              effects: decodePayload<Effect[]>(value.effects),
            })
          }

          this.scanAll(tx.objectStore('sync_base'), this.prefixRange([scope]), baseItems => {
            const baseShadows = new Map<string, BaseShadow>()
            const rawBaseKeys: string[] = []
            for (const { key, value } of baseItems) {
              const entity = String(key[1])
              const id = String(key[2])
              const rKey = recordKey(entity, id)
              rawBaseKeys.push(rKey)
              const rev = Number(value.rev)
              const pendingTxId = String(value.pendingTxId)
              if (value.state === 'present') {
                baseShadows.set(rKey, {
                  state: 'present',
                  rev,
                  values: decodePayload<RecordData>(value.payload),
                  pendingTxId,
                })
              } else {
                baseShadows.set(rKey, { state: 'absent', rev, pendingTxId })
              }
            }

            const readMemberships = (next: (
              memberships: Map<string, Set<string>>,
              rawMembershipKeys: [string, string, string][],
            ) => void) => {
              if (this.replicaMode !== 'partial') {
                next(new Map(), [])
                return
              }
              this.scanAll(tx.objectStore('sync_membership'), this.prefixRange([scope]), memItems => {
                const memberships = new Map<string, Set<string>>()
                const rawKeys: [string, string, string][] = []
                for (const { key } of memItems) {
                  const entity = String(key[1])
                  const id = String(key[2])
                  const streamId = String(key[3])
                  rawKeys.push([entity, id, streamId])
                  const rKey = recordKey(entity, id)
                  let set = memberships.get(rKey)
                  if (!set) {
                    set = new Set()
                    memberships.set(rKey, set)
                  }
                  set.add(streamId)
                }
                next(memberships, rawKeys)
              }, onFail)
            }

            readMemberships((memberships, rawMembershipKeys) => {
              const view = new MemoryInstance({ mode: this.replicaMode, streams: activeStreams })
              const rawAppKeys = new Map<string, Set<string>>()
              let index = 0

              const readNextEntity = () => {
                if (index >= entityMetas.length) {
                  // Recreate local deletion tombstones for records deleted by pending tx in partial mode.
                  if (this.replicaMode === 'partial') {
                    for (const [rKey, shadow] of baseShadows) {
                      const [entity, id] = splitRecordKey(rKey)
                      if (shadow.state === 'present' && !rawAppKeys.get(entity)?.has(id)) {
                        view.delete(entity, id)
                      }
                    }
                  }
                  const resolvedPending = new Map(this.resolvedPendingByScope.get(scope) ?? [])
                  const state: LocalReplicaState = {
                    scope,
                    replica,
                    mode: this.replicaMode,
                    streams: activeStreams,
                    confirmedSeq,
                    lastOriginSeq,
                    acknowledgedOriginSeq,
                    view,
                    baseShadows,
                    memberships,
                    pending,
                    resolvedPending,
                  }
                  onLoaded({
                    state, storedStreams, rawAppKeys, rawPendingSeqs, rawPendingTxIds,
                    rawBaseKeys, rawMembershipKeys,
                  })
                  return
                }
                const meta = entityMetas[index++]
                this.scanAll(tx.objectStore(meta.storeName), this.prefixRange([scope]), rows => {
                  const ids = new Set<string>()
                  for (const { key, value } of rows) {
                    const id = String(key[1])
                    ids.add(id)
                    view.set(meta.entity, id, this.decodeEntityValue(meta, value))
                  }
                  rawAppKeys.set(meta.entity, ids)
                  readNextEntity()
                }, onFail)
              }

              readNextEntity()
            })
          }, onFail)
        }, onFail)
      }, onFail)
    }
  }

  // Write the diff between loaded state and `nextState` synchronously inside the same IDBTransaction.
  private persistScopeStateInTx(
    tx: IDBTransactionLike,
    scope: string,
    prev: {
      rawAppKeys: Map<string, Set<string>>
      rawPendingSeqs: number[]
      rawPendingTxIds: string[]
      rawBaseKeys: string[]
      rawMembershipKeys: [string, string, string][]
      storedStreams: StoredStream[]
    },
    next: LocalReplicaState,
    nextStoredStreams?: StoredStream[],
  ): void {
    // 1. sync_state
    tx.objectStore('sync_state').put({
      replica: next.replica,
      lastOriginSeq: next.lastOriginSeq,
      confirmedSeq: next.confirmedSeq,
      acknowledgedOriginSeq: next.acknowledgedOriginSeq,
    }, [scope])

    // 2. app_* stores
    for (const meta of Object.values(this.entityStores)) {
      const store = tx.objectStore(meta.storeName)
      const prevIds = prev.rawAppKeys.get(meta.entity) ?? new Set<string>()
      const nextIds = new Set<string>()
      for (const [id, rec] of next.view.entries(meta.entity)) {
        nextIds.add(id)
        store.put(this.encodeEntityValue(meta, rec.rev, rec.values), [scope, id])
      }
      for (const id of prevIds) {
        if (!nextIds.has(id)) store.delete([scope, id])
      }
    }

    // 3. sync_pending_tx + companion index sync_pending_by_tx
    const pendingStore = tx.objectStore('sync_pending_tx')
    const pendingByTx = tx.objectStore('sync_pending_by_tx')
    const nextSeqs = new Set(next.pending.map(p => p.meta.originSeq))
    const nextTxIds = new Set(next.pending.map(p => p.meta.txId))
    for (const oldSeq of prev.rawPendingSeqs) {
      if (!nextSeqs.has(oldSeq)) pendingStore.delete([scope, oldSeq])
    }
    for (const oldTxId of prev.rawPendingTxIds) {
      if (!nextTxIds.has(oldTxId)) pendingByTx.delete([scope, oldTxId])
    }
    for (const p of next.pending) {
      pendingStore.put({
        txId: p.meta.txId,
        digest: new Uint8Array(p.digest),
        guards: encodePayload(p.guards),
        effects: encodePayload(p.effects),
      }, [scope, p.meta.originSeq])
      pendingByTx.put({ originSeq: p.meta.originSeq }, [scope, p.meta.txId])
    }

    // 4. sync_base
    const baseStore = tx.objectStore('sync_base')
    for (const oldKey of prev.rawBaseKeys) {
      if (!next.baseShadows.has(oldKey)) {
        const [entity, id] = splitRecordKey(oldKey)
        baseStore.delete([scope, entity, id])
      }
    }
    for (const [rKey, shadow] of next.baseShadows) {
      const [entity, id] = splitRecordKey(rKey)
      baseStore.put({
        state: shadow.state,
        rev: shadow.rev,
        ...(shadow.state === 'present' ? { payload: encodePayload(shadow.values) } : {}),
        pendingTxId: shadow.pendingTxId,
      }, [scope, entity, id])
    }

    // 5. sync_stream (when stream set or status changed)
    if (nextStoredStreams !== undefined) {
      const streamStore = tx.objectStore('sync_stream')
      const nextIds = new Set(nextStoredStreams.map(s => s.stream.id))
      for (const old of prev.storedStreams) {
        if (!nextIds.has(old.stream.id)) streamStore.delete([scope, old.stream.id])
      }
      for (const entry of nextStoredStreams) {
        streamStore.put({
          definition: encodePayload(entry.stream),
          coverageMode: entry.stream.coverageMode,
          status: entry.status,
          snapshotSeq: entry.snapshotSeq,
          ...(entry.pageCursor !== undefined ? { pageCursor: entry.pageCursor } : {}),
        }, [scope, entry.stream.id])
      }
    }

    // 6. sync_membership + companion index sync_by_stream (partial only)
    if (this.replicaMode === 'partial') {
      const memStore = tx.objectStore('sync_membership')
      const byStream = tx.objectStore('sync_by_stream')
      for (const [entity, id, streamId] of prev.rawMembershipKeys) {
        const owners = next.memberships.get(recordKey(entity, id))
        if (!owners || !owners.has(streamId)) {
          memStore.delete([scope, entity, id, streamId])
          byStream.delete([scope, streamId, entity, id])
        }
      }
      for (const [rKey, owners] of next.memberships) {
        const [entity, id] = splitRecordKey(rKey)
        for (const streamId of owners) {
          memStore.put({}, [scope, entity, id, streamId])
          byStream.put({}, [scope, streamId, entity, id])
        }
      }
    }

    if (next.resolvedPending.size === 0) {
      this.resolvedPendingByScope.delete(scope)
    } else {
      this.resolvedPendingByScope.set(scope, new Map(next.resolvedPending))
    }
  }

  async setAuth(scope: string, binding: AuthBinding, state: 'active' | 'revoked' = 'active'): Promise<void> {
    await this.runTx<void>(['sync_state', 'sync_auth'], 'readwrite', (tx, setResult, fail) => {
      const req = tx.objectStore('sync_state').get([scope])
      req.onerror = () => fail(req.error)
      req.onsuccess = () => {
        const row = req.result as RawKV | undefined
        const replica = row ? String(row.replica) : this.defaultReplicaId
        if (!row) {
          tx.objectStore('sync_state').put({
            replica, lastOriginSeq: 0, confirmedSeq: 0, acknowledgedOriginSeq: 0,
          }, [scope])
        }
        tx.objectStore('sync_auth').put({
          issuer: binding.issuer,
          subject: binding.subject,
          state,
        }, [scope, replica])
        setResult(undefined)
      }
    })
  }

  async getScopeState(scope: string): Promise<LocalScopeState> {
    return this.runTx<LocalScopeState>(['sync_state'], 'readonly', (tx, setResult, fail) => {
      const req = tx.objectStore('sync_state').get([scope])
      req.onerror = () => fail(req.error)
      req.onsuccess = () => {
        const row = req.result as RawKV | undefined
        setResult({
          scope,
          replica: row ? String(row.replica) : this.defaultReplicaId,
          lastOriginSeq: row ? Number(row.lastOriginSeq) : 0,
          confirmedSeq: row ? Number(row.confirmedSeq) : 0,
          acknowledgedOriginSeq: row ? Number(row.acknowledgedOriginSeq) : 0,
        })
      }
    })
  }

  async getStreams(scope: string): Promise<readonly StoredStream[]> {
    return this.runTx<StoredStream[]>(['sync_stream'], 'readonly', (tx, setResult, fail) => {
      this.scanAll(tx.objectStore('sync_stream'), this.prefixRange([scope]), items => {
        setResult(items.map(({ value }) => ({
          stream: decodePayload<Stream>(value.definition),
          status: value.status === 'active' ? 'active' : 'bootstrapping',
          snapshotSeq: Number(value.snapshotSeq),
          ...(value.pageCursor !== undefined ? { pageCursor: String(value.pageCursor) } : {}),
        })))
      }, fail)
    })
  }

  async getPending(scope: string): Promise<readonly PendingTransaction[]> {
    return this.runTx<PendingTransaction[]>(['sync_state', 'sync_pending_tx'], 'readonly', (tx, setResult, fail) => {
      const stateReq = tx.objectStore('sync_state').get([scope])
      stateReq.onerror = () => fail(stateReq.error)
      stateReq.onsuccess = () => {
        const row = stateReq.result as RawKV | undefined
        const replica = row ? String(row.replica) : this.defaultReplicaId
        this.scanAll(tx.objectStore('sync_pending_tx'), this.prefixRange([scope]), items => {
          setResult(items.map(({ key, value }) => ({
            meta: { scope, origin: replica, originSeq: Number(key[1]), txId: String(value.txId) },
            digest: normalizeBytes(value.digest),
            guards: decodePayload<Guard[]>(value.guards),
            effects: decodePayload<Effect[]>(value.effects),
          })))
        }, fail)
      }
    })
  }

  async query(scope: string, query: Query): Promise<QueryResult> {
    return this.runTx<QueryResult>(this.allStoreNames, 'readonly', (tx, setResult, fail) => {
      this.loadScopeStateInTx(tx, scope, ({ state }) => {
        setResult(executeQuery(this.schema, state.view, query))
      }, fail)
    })
  }

  async commitOptimistic(scope: string, input: LocalMutationInput): Promise<LocalCommitOutcome> {
    return this.runTx<LocalCommitOutcome>(this.allStoreNames, 'readwrite', (tx, setResult, fail) => {
      this.loadScopeStateInTx(tx, scope, loaded => {
        const result = commitLocalOptimistic(this.schema, loaded.state, input)
        if (!result.ok) {
          setResult({ ok: false, reason: result.reason })
          return
        }
        this.persistScopeStateInTx(tx, scope, loaded, result.state)
        setResult({ ok: true, transaction: result.transaction })
      }, fail)
    })
  }

  async rebase(scope: string, input: RebaseInput): Promise<LocalRebaseOutcome> {
    return this.runTx<LocalRebaseOutcome>(this.allStoreNames, 'readwrite', (tx, setResult, fail) => {
      this.loadScopeStateInTx(tx, scope, loaded => {
        const result = rebase(this.schema, loaded.state, input)
        const updatedStreams = loaded.storedStreams.map(s =>
          s.status === 'active' ? { ...s, snapshotSeq: result.state.confirmedSeq } : s,
        )
        this.persistScopeStateInTx(tx, scope, loaded, result.state, updatedStreams)
        setResult({ confirmedSeq: result.state.confirmedSeq, conflicts: result.conflicts })
      }, fail)
    })
  }

  async stageSnapshotPage(
    scope: string,
    stream: Stream,
    snapshotSeq: number,
    rows: readonly SnapshotRecord[],
    pageCursor?: string,
  ): Promise<void> {
    validateStream(this.schema, stream)
    await this.runTx<void>(['sync_stream', 'sync_bootstrap_stage'], 'readwrite', (tx, setResult) => {
      tx.objectStore('sync_stream').put({
        definition: encodePayload(stream),
        coverageMode: stream.coverageMode,
        status: 'bootstrapping',
        snapshotSeq,
        ...(pageCursor !== undefined ? { pageCursor } : {}),
      }, [scope, stream.id])

      const stage = tx.objectStore('sync_bootstrap_stage')
      for (const row of rows) {
        stage.put({
          rev: row.rev,
          payload: encodePayload(row.values),
        }, [scope, stream.id, row.entity, row.id])
      }
      setResult(undefined)
    })
  }

  async activateStagedStream(
    scope: string,
    streamId: string,
    throughSeq: number,
    catchupDeltas: readonly TaggedStreamEvent[] = [],
  ): Promise<LocalRebaseOutcome> {
    return this.runTx<LocalRebaseOutcome>(this.allStoreNames, 'readwrite', (tx, setResult, fail) => {
      this.loadScopeStateInTx(tx, scope, loaded => {
        const target = loaded.storedStreams.find(s => s.stream.id === streamId)
        if (!target) {
          fail(new Error(`Unknown stream "${streamId}" in scope "${scope}"`))
          return
        }
        const stageStore = tx.objectStore('sync_bootstrap_stage')
        this.scanAll(stageStore, this.prefixRange([scope, streamId]), stagedItems => {
          const stagedRecords: SnapshotRecord[] = stagedItems.map(({ key, value }) => ({
            entity: String(key[2]),
            id: String(key[3]),
            rev: Number(value.rev),
            values: decodePayload<RecordData>(value.payload),
          }))

          // 1. Install staged rows into confirmed base for `streamId` at `throughSeq`.
          const installed = installSnapshot(this.schema, loaded.state, {
            stream: target.stream,
            throughSeq: Math.max(loaded.state.confirmedSeq, target.snapshotSeq),
            records: stagedRecords,
          })

          // 2. Apply any catch-up deltas from (snapshotSeq, throughSeq] and rebase pending Q.
          const finalRes = catchupDeltas.length > 0 || throughSeq > installed.state.confirmedSeq
            ? rebase(this.schema, installed.state, {
                throughSeq,
                streamDeltas: catchupDeltas,
                outcomes: [],
              })
            : installed

          const nextStreams: StoredStream[] = loaded.storedStreams.map(s =>
            s.stream.id === streamId
              ? { stream: target.stream, status: 'active', snapshotSeq: finalRes.state.confirmedSeq }
              : s.status === 'active'
                ? { ...s, snapshotSeq: finalRes.state.confirmedSeq }
                : s,
          )

          // Clear staged entries for this stream atomically inside the same transaction.
          for (const { key } of stagedItems) stageStore.delete(key)

          this.persistScopeStateInTx(tx, scope, loaded, finalRes.state, nextStreams)
          setResult({
            confirmedSeq: finalRes.state.confirmedSeq,
            conflicts: [...installed.conflicts, ...finalRes.conflicts],
          })
        }, fail)
      }, fail)
    })
  }

  async installSnapshot(scope: string, input: SnapshotInstallInput): Promise<LocalRebaseOutcome> {
    validateStream(this.schema, input.stream)
    return this.runTx<LocalRebaseOutcome>(this.allStoreNames, 'readwrite', (tx, setResult, fail) => {
      this.loadScopeStateInTx(tx, scope, loaded => {
        const result = installSnapshot(this.schema, loaded.state, input)
        const existing = loaded.storedStreams.some(s => s.stream.id === input.stream.id)
        const nextStreams: StoredStream[] = existing
          ? loaded.storedStreams.map(s =>
              s.stream.id === input.stream.id
                ? { stream: input.stream, status: 'active', snapshotSeq: result.state.confirmedSeq }
                : s.status === 'active'
                  ? { ...s, snapshotSeq: result.state.confirmedSeq }
                  : s,
            )
          : [
              ...loaded.storedStreams.map(s =>
                s.status === 'active' ? { ...s, snapshotSeq: result.state.confirmedSeq } : s,
              ),
              { stream: input.stream, status: 'active', snapshotSeq: result.state.confirmedSeq },
            ]
        this.persistScopeStateInTx(tx, scope, loaded, result.state, nextStreams)
        setResult({ confirmedSeq: result.state.confirmedSeq, conflicts: result.conflicts })
      }, fail)
    })
  }

  async unsubscribeStream(scope: string, streamId: string): Promise<void> {
    await this.runTx<void>(this.allStoreNames, 'readwrite', (tx, setResult, fail) => {
      this.loadScopeStateInTx(tx, scope, loaded => {
        const nextState = unsubscribeStream(loaded.state, streamId)
        const nextStreams = loaded.storedStreams.filter(s => s.stream.id !== streamId)
        // Also clear any abandoned bootstrap stage rows for this stream.
        const stageStore = tx.objectStore('sync_bootstrap_stage')
        this.scanAll(stageStore, this.prefixRange([scope, streamId]), stagedItems => {
          for (const { key } of stagedItems) stageStore.delete(key)
          this.persistScopeStateInTx(tx, scope, loaded, nextState, nextStreams)
          setResult(undefined)
        }, fail)
      }, fail)
    })
  }

  driver(scope: string): DatabaseDriver {
    return {
      query: q => this.query(scope, q),
      write: async (operations, options) => {
        const txId = options?.txId ?? globalThis.crypto.randomUUID()
        return this.runTx(this.allStoreNames, 'readwrite', (tx, setResult, fail) => {
          this.loadScopeStateInTx(tx, scope, loaded => {
            const lowered = lowerLocalOps(this.schema, loaded.state, operations)
            if (!lowered.ok) {
              setResult({ ok: false, txId, reason: lowered.reason })
              return
            }
            const committed = commitLocalOptimistic(this.schema, loaded.state, {
              txId,
              guards: lowered.guards,
              effects: lowered.effects,
            })
            if (!committed.ok) {
              setResult({ ok: false, txId, reason: committed.reason })
              return
            }
            this.persistScopeStateInTx(tx, scope, loaded, committed.state)
            setResult({
              ok: true,
              txId,
              guards: committed.transaction.guards,
              effects: committed.transaction.effects,
            })
          }, fail)
        })
      },
    }
  }
}

function lowerLocalOps(
  schema: Schema,
  state: LocalReplicaState,
  operations: readonly WriteOperation[],
):
  | { readonly ok: true, readonly guards: Guard[], readonly effects: Effect[] }
  | { readonly ok: false, readonly reason: RejectionReason } {
  const guards: Guard[] = []
  const effects: Effect[] = []
  const insertedInBatch = new Set<string>()

  for (const op of operations) {
    if (op.kind === 'insert') {
      if (op.guard === 'absent') guards.push({ kind: 'absent', entity: op.entity, id: op.id })
      effects.push({ kind: 'insert', entity: op.entity, id: op.id, values: cloneRecord(op.values) })
      insertedInBatch.add(recordKey(op.entity, op.id))
      continue
    }

    let targetIds: string[]
    if (op.target.kind === 'id') {
      targetIds = [op.target.key]
    } else {
      const q: Query = op.target.kind === 'all'
        ? { kind: 'select', entity: op.entity }
        : { kind: 'select', entity: op.entity, where: op.target.where }
      if (state.view.mode === 'partial' && !isQueryCovered(q, state.view.streams)) {
        return {
          ok: false,
          reason: {
            kind: 'invalidEffect',
            effect: op.kind === 'delete'
              ? { kind: 'delete', entity: op.entity, id: '' }
              : { kind: 'patch', entity: op.entity, id: '', values: op.values },
            detail: `Predicate ${op.kind} on "${op.entity}" requires complete local stream coverage`,
          },
        }
      }
      targetIds = executeQuery(schema, state.view, q).rows.map(row => row.id)
    }

    for (const id of targetIds) {
      const rKey = recordKey(op.entity, id)
      const inBatch = insertedInBatch.has(rKey)
      const current = inBatch ? undefined : state.view.lookup(op.entity, id)

      if (!inBatch && op.guard === 'row') {
        if (current?.state === 'present') {
          const shadow = state.baseShadows.get(rKey)
          guards.push({
            kind: 'exists',
            entity: op.entity,
            id,
            version: shadow
              ? { kind: 'pending', origin: state.replica, txId: shadow.pendingTxId }
              : { kind: 'rev', seq: current.record.rev },
          })
        } else if (current?.state === 'absent') {
          return {
            ok: false,
            reason: {
              kind: 'preconditionFailed',
              guard: { kind: 'exists', entity: op.entity, id, version: { kind: 'rev', seq: 0 } },
              detail: `Record ${op.entity}(${id}) is absent`,
            },
          }
        }
      }

      if (op.kind === 'update') {
        const cleanPatch = Object.fromEntries(
          Object.entries(op.values).filter(([, value]) => value !== undefined),
        )
        if (!inBatch && op.guard === 'field' && current?.state === 'present') {
          for (const arrow of Object.keys(cleanPatch)) {
            guards.push({
              kind: 'fieldEquals',
              entity: op.entity,
              id,
              arrow,
              value: current.record.values[arrow],
            })
          }
        }
        effects.push({ kind: 'patch', entity: op.entity, id, values: cleanPatch })
      } else {
        effects.push({ kind: 'delete', entity: op.entity, id })
      }
    }
  }

  return { ok: true, guards, effects }
}
