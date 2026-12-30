import { schemaInfo, type Schema } from './schema.ts'
import type { ReplicaMode } from './storage-schema.ts'
import {
  cloneRecord, cloneValue, evaluateConstraints, isValidArrowValue, matchesStream,
  MemoryInstance, streamTransition, validateRecord, validateStream, valuesEqual,
  type ConstraintViolation, type RecordData, type Stream, type StreamEvent, type TruthValue,
  type Value,
} from './query.ts'

/**
 * Version token carried by an `exists` precondition guard.
 *
 * - `rev`: confirmed authoritative server sequence (`seq >= 1`).
 * - `pending`: symbolic tentative token identifying an earlier offline transaction from
 *   the same replica (`origin`, `txId`). Kept immutable in the transaction digest and
 *   resolved through the server's `sync_log` receipts or the client's `resolvedPending` map.
 */
export type VersionToken =
  | { readonly kind: 'rev', readonly seq: number }
  | { readonly kind: 'pending', readonly origin: string, readonly txId: string }

/**
 * Declarative precondition asserted immediately before applying a transaction's effects.
 *
 * - `absent`: record must not exist (`k ∉ dom(M_A)`).
 * - `exists`: record must exist with the exact version token (strict row-level OCC).
 * - `fieldEquals`: record must exist with the exact arrow value (allows disjoint field edits to commute).
 */
export type Guard =
  | { readonly kind: 'absent', readonly entity: string, readonly id: string }
  | { readonly kind: 'exists', readonly entity: string, readonly id: string, readonly version: VersionToken }
  | { readonly kind: 'fieldEquals', readonly entity: string, readonly id: string, readonly arrow: string, readonly value: Value }

/**
 * Single record mutation inside a transaction's ordered effect list.
 *
 * - `insert`: creates a complete record supplying all declared arrows (fails if key exists).
 * - `patch`: updates a non-empty subset of arrows on an existing record (fails if absent/unknown).
 * - `delete`: removes the record if present (no-op if already absent; pair with `exists` to assert presence).
 */
export type Effect =
  | { readonly kind: 'insert', readonly entity: string, readonly id: string, readonly values: RecordData }
  | { readonly kind: 'patch', readonly entity: string, readonly id: string, readonly values: Readonly<Record<string, Value>> }
  | { readonly kind: 'delete', readonly entity: string, readonly id: string }

/** Globally unique identity metadata for a submitted or pending transaction. */
export type TransactionMeta = {
  readonly scope: string
  readonly origin: string
  /** Monotonic per-replica commit sequence (`>= 1`) used for retry-horizon checks. */
  readonly originSeq: number
  readonly txId: string
}

/** Guarded transaction before attaching its canonical content digest. */
export type Transaction = {
  readonly meta: TransactionMeta
  readonly guards: readonly Guard[]
  readonly effects: readonly Effect[]
}

/**
 * Immutable guarded transaction stored in the local pending queue and pushed to the remote store.
 * Never mutated after creation so retries always carry the exact same {@link digest}.
 */
export type PendingTransaction = Transaction & {
  /** 32-byte SHA-256 digest over canonical `(guards, effects)` for retry deduplication. */
  readonly digest: Uint8Array
}

/**
 * Canonical net transition recorded in remote `sync_change` for one modified key `(entity, id)`.
 * Storing `before` and `after` lets stream pulls emit `upsert`, `delete`, and `leave` events.
 */
export type MaterializedChange =
  | { readonly entity: string, readonly id: string, readonly kind: 'insert', readonly after: RecordData }
  | { readonly entity: string, readonly id: string, readonly kind: 'update', readonly before: RecordData, readonly after: RecordData }
  | { readonly entity: string, readonly id: string, readonly kind: 'delete', readonly before: RecordData }

/** One committed transaction entry in the authoritative remote history (`sync_log` + `sync_change`). */
export type CommittedLogEntry = {
  readonly seq: number
  readonly origin: string
  readonly originSeq: number
  readonly txId: string
  readonly digest: Uint8Array
  readonly changes: readonly MaterializedChange[]
}

/** Compact remote retry receipt retained in `sync_log` down to `minRetainedOriginSeq`. */
export type CommitReceipt = {
  readonly originSeq: number
  readonly seq: number
  readonly digest: Uint8Array
}

/** Structured reason explaining why a server commit or local optimistic/rebase step rejected a transaction. */
export type RejectionReason =
  | { readonly kind: 'txIdReuse' }
  | { readonly kind: 'resyncRequired' }
  | { readonly kind: 'preconditionFailed', readonly guard: Guard, readonly detail: string }
  | { readonly kind: 'invalidEffect', readonly effect: Effect, readonly detail: string }
  | { readonly kind: 'invariantViolation', readonly violations: readonly ConstraintViolation[] }

/** Per-transaction result returned by {@link commitAuthoritativeBatch}. */
export type PushOutcome =
  | { readonly status: 'accepted', readonly txId: string, readonly seq: number, readonly deduplicated?: boolean }
  | { readonly status: 'rejected', readonly txId: string, readonly reason: RejectionReason }

/** Conflict emitted during {@link rebase} when a pending transaction is rejected by the server or fails replay. */
export type ConflictEvent = {
  readonly transaction: PendingTransaction
  readonly source: 'server' | 'rebase'
  readonly reason: RejectionReason
}

/** Pure in-memory reference state for the authoritative remote store in one scope. */
export type RemoteState = {
  readonly scope: string
  readonly lastSeq: number
  readonly minRetainedSeq: number
  readonly instance: MemoryInstance
  /** Retry receipts keyed by `${origin}\0${txId}`. */
  readonly receipts: ReadonlyMap<string, CommitReceipt>
  /** Per-replica retry horizon `H_tx(origin)` keyed by `origin`. */
  readonly minRetainedOriginSeq: ReadonlyMap<string, number>
  /** Committed history above `minRetainedSeq`. */
  readonly log: readonly CommittedLogEntry[]
}

/** Result of evaluating an ordered batch of pending transactions against {@link RemoteState}. */
export type AuthoritativeBatchResult = {
  readonly state: RemoteState
  readonly outcomes: readonly PushOutcome[]
}

/**
 * Confirmed base shadow stored in `sync_base` for a key currently dirty in the local pending queue.
 * Empty when the pending queue drains; carries `pendingTxId` of the latest pending write to that key.
 */
export type BaseShadow =
  | { readonly state: 'present', readonly rev: number, readonly values: RecordData, readonly pendingTxId: string }
  | { readonly state: 'absent', readonly rev: number, readonly pendingTxId: string }

/** Tagged authoritative event arriving on a specific subscribed stream during pull/rebase. */
export type TaggedStreamEvent = {
  readonly streamId: string
  readonly event: StreamEvent
}

/** Pure in-memory reference state for a local optimistic replica `(C, s, B, Q)` in one scope. */
export type LocalReplicaState = {
  readonly scope: string
  readonly replica: string
  readonly mode: ReplicaMode
  readonly streams: readonly Stream[]
  readonly confirmedSeq: number
  readonly lastOriginSeq: number
  readonly acknowledgedOriginSeq: number
  /** Materialized optimistic view `V(B, Q)`. */
  readonly view: MemoryInstance
  /** Confirmed base shadows keyed by `${entity}\0${id}` for keys modified by `pending`. */
  readonly baseShadows: ReadonlyMap<string, BaseShadow>
  /** Active stream ownership sets keyed by `${entity}\0${id}` (populated when `mode === 'partial'`). */
  readonly memberships: ReadonlyMap<string, ReadonlySet<string>>
  /** FIFO queue of immutable pending guarded transactions `Q`. */
  readonly pending: readonly PendingTransaction[]
  /** Server sequences assigned to accepted transactions still referenced by remaining `pending` guards. */
  readonly resolvedPending: ReadonlyMap<string, number>
}

/** Input to {@link commitLocalOptimistic}. */
export type LocalMutationInput = {
  readonly txId: string
  readonly guards: readonly Guard[]
  readonly effects: readonly Effect[]
}

/** Result of attempting a local optimistic commit. */
export type LocalCommitResult =
  | { readonly ok: true, readonly state: LocalReplicaState, readonly transaction: PendingTransaction }
  | { readonly ok: false, readonly reason: RejectionReason }

/** Input to {@link rebase}. */
export type RebaseInput = {
  /** Authoritative sequence cut reached by `streamDeltas` (must be `>= state.confirmedSeq`). */
  readonly throughSeq: number
  readonly streamDeltas: readonly TaggedStreamEvent[]
  readonly outcomes: readonly PushOutcome[]
}

/** Result of {@link rebase} or {@link installSnapshot}. */
export type RebaseResult = {
  readonly state: LocalReplicaState
  readonly conflicts: readonly ConflictEvent[]
}

/** One record row delivered in a consistent stream snapshot at sequence `throughSeq`. */
export type SnapshotRecord = {
  readonly entity: string
  readonly id: string
  readonly rev: number
  readonly values: RecordData
}

/** Input to {@link installSnapshot} (initial bootstrap or compaction fallback `s < H_log`). */
export type SnapshotInstallInput = {
  readonly stream: Stream
  readonly throughSeq: number
  readonly records: readonly SnapshotRecord[]
}

const utf8 = new TextEncoder()

// Standard FIPS 180-4 SHA-256 constants.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

/** Pure synchronous SHA-256 over arbitrary bytes (cross-runtime, IndexedDB-transaction safe). */
export function sha256(data: Uint8Array): Uint8Array {
  const bitLen = BigInt(data.byteLength) * 8n
  const padLen = ((56 - ((data.byteLength + 1) % 64)) + 64) % 64
  const total = data.byteLength + 1 + padLen + 8
  const padded = new Uint8Array(total)
  padded.set(data)
  padded[data.byteLength] = 0x80
  const view = new DataView(padded.buffer)
  view.setBigUint64(total - 8, bitLen, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const w = new Uint32Array(64)
  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g; g = f; f = e; e = (d + temp1) >>> 0
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  outView.setUint32(0, h0, false)
  outView.setUint32(4, h1, false)
  outView.setUint32(8, h2, false)
  outView.setUint32(12, h3, false)
  outView.setUint32(16, h4, false)
  outView.setUint32(20, h5, false)
  outView.setUint32(24, h6, false)
  outView.setUint32(28, h7, false)
  return out
}

class ByteBuilder {
  private readonly chunks: Uint8Array[] = []
  private size = 0

  pushByte(b: number): void {
    this.chunks.push(new Uint8Array([b]))
    this.size += 1
  }

  pushUint32(n: number): void {
    const buf = new Uint8Array(4)
    new DataView(buf.buffer).setUint32(0, n, false)
    this.chunks.push(buf)
    this.size += 4
  }

  pushInt64(n: number): void {
    const buf = new Uint8Array(8)
    new DataView(buf.buffer).setBigInt64(0, BigInt(n), false)
    this.chunks.push(buf)
    this.size += 8
  }

  pushBytes(bytes: Uint8Array): void {
    this.pushUint32(bytes.byteLength)
    this.chunks.push(bytes)
    this.size += bytes.byteLength
  }

  pushString(str: string): void {
    this.pushBytes(utf8.encode(str))
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.size)
    let offset = 0
    for (const chunk of this.chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return out
  }
}

function encodeValue(out: ByteBuilder, value: Value): void {
  if (typeof value === 'boolean') {
    out.pushByte(0x01)
    out.pushByte(value ? 1 : 0)
  } else if (typeof value === 'number') {
    out.pushByte(0x02)
    out.pushInt64(value)
  } else if (typeof value === 'string') {
    out.pushByte(0x03)
    out.pushString(value)
  } else {
    out.pushByte(0x04)
    out.pushBytes(value)
  }
}

function encodeRecordMap(out: ByteBuilder, record: Readonly<Record<string, Value>>): void {
  const keys = Object.keys(record).sort()
  out.pushUint32(keys.length)
  for (const key of keys) {
    out.pushString(key)
    encodeValue(out, record[key])
  }
}

function encodeVersionToken(out: ByteBuilder, token: VersionToken): void {
  if (token.kind === 'rev') {
    out.pushByte(0x10)
    out.pushInt64(token.seq)
  } else {
    out.pushByte(0x11)
    out.pushString(token.origin)
    out.pushString(token.txId)
  }
}

/**
 * Compute the deterministic 32-byte SHA-256 content digest over `(guards, effects)`.
 * Independent of JS object key order and unambiguous across primitive and version types.
 */
export function computeTransactionDigest(
  guards: readonly Guard[],
  effects: readonly Effect[],
): Uint8Array {
  const out = new ByteBuilder()
  out.pushByte(0x01) // canonical encoding format version 1

  out.pushUint32(guards.length)
  for (const guard of guards) {
    if (guard.kind === 'absent') {
      out.pushByte(0x20)
      out.pushString(guard.entity)
      out.pushString(guard.id)
    } else if (guard.kind === 'exists') {
      out.pushByte(0x21)
      out.pushString(guard.entity)
      out.pushString(guard.id)
      encodeVersionToken(out, guard.version)
    } else {
      out.pushByte(0x22)
      out.pushString(guard.entity)
      out.pushString(guard.id)
      out.pushString(guard.arrow)
      encodeValue(out, guard.value)
    }
  }

  out.pushUint32(effects.length)
  for (const effect of effects) {
    if (effect.kind === 'insert') {
      out.pushByte(0x30)
      out.pushString(effect.entity)
      out.pushString(effect.id)
      encodeRecordMap(out, effect.values)
    } else if (effect.kind === 'patch') {
      out.pushByte(0x31)
      out.pushString(effect.entity)
      out.pushString(effect.id)
      encodeRecordMap(out, effect.values)
    } else {
      out.pushByte(0x32)
      out.pushString(effect.entity)
      out.pushString(effect.id)
    }
  }

  return sha256(out.finish())
}

/** Construct an immutable {@link PendingTransaction} with its canonical SHA-256 digest. */
export function createPendingTransaction(tx: Transaction): PendingTransaction {
  const guards = tx.guards.map(g =>
    g.kind === 'fieldEquals' ? { ...g, value: cloneValue(g.value) } : { ...g }
  )
  const effects = tx.effects.map(e =>
    e.kind === 'delete' ? { ...e } : { ...e, values: cloneRecord(e.values) }
  )
  return {
    meta: { ...tx.meta },
    guards,
    effects,
    digest: computeTransactionDigest(guards, effects),
  }
}

function recordKey(entity: string, id: string): string {
  return `${entity}\0${id}`
}

function splitRecordKey(key: string): readonly [entity: string, id: string] {
  const idx = key.indexOf('\0')
  return [key.slice(0, idx), key.slice(idx + 1)]
}

function receiptKey(origin: string, txId: string): string {
  return `${origin}\0${txId}`
}

/** Create an empty authoritative {@link RemoteState} for `scope`. */
export function createRemoteState(scope: string): RemoteState {
  return {
    scope,
    lastSeq: 0,
    minRetainedSeq: 0,
    instance: new MemoryInstance({ mode: 'complete' }),
    receipts: new Map(),
    minRetainedOriginSeq: new Map(),
    log: [],
  }
}

/** Create an empty {@link LocalReplicaState} for `(scope, replica)` with initial active `streams`. */
export function createLocalReplicaState(
  scope: string,
  replica: string,
  mode: ReplicaMode = 'complete',
  streams: readonly Stream[] = [],
): LocalReplicaState {
  return {
    scope,
    replica,
    mode,
    streams: [...streams],
    confirmedSeq: 0,
    lastOriginSeq: 0,
    acknowledgedOriginSeq: 0,
    view: new MemoryInstance({ mode, streams }),
    baseShadows: new Map(),
    memberships: new Map(),
    pending: [],
    resolvedPending: new Map(),
  }
}

function evaluateGuardK3(
  schema: Schema,
  instance: MemoryInstance,
  guard: Guard,
  getPendingTxId: (entity: string, id: string) => string | undefined,
  resolvePendingToken: (origin: string, txId: string) => VersionToken | 'aborted' | 'unresolved',
  localOrigin?: string,
): { readonly status: TruthValue, readonly detail?: string } {
  const entities = schema[schemaInfo].entities
  if (!Object.hasOwn(entities, guard.entity)) {
    return { status: 'false', detail: `Unknown entity "${guard.entity}"` }
  }
  const hit = instance.lookup(guard.entity, guard.id)

  if (guard.kind === 'absent') {
    if (hit.state === 'present') {
      return { status: 'false', detail: `Expected ${guard.entity}(${guard.id}) to be absent` }
    }
    return { status: hit.state === 'absent' ? 'true' : 'unknown' }
  }

  if (guard.kind === 'fieldEquals') {
    if (!Object.hasOwn(entities[guard.entity], guard.arrow)) {
      return { status: 'false', detail: `Unknown arrow "${guard.entity}.${guard.arrow}"` }
    }
    if (hit.state === 'absent') {
      return { status: 'false', detail: `Record ${guard.entity}(${guard.id}) is absent` }
    }
    if (hit.state === 'unknown') return { status: 'unknown' }
    if (!valuesEqual(hit.record.values[guard.arrow], guard.value)) {
      return { status: 'false', detail: `Field ${guard.entity}(${guard.id}).${guard.arrow} changed` }
    }
    return { status: 'true' }
  }

  // guard.kind === 'exists'
  let expected: VersionToken = guard.version
  if (expected.kind === 'pending') {
    const resolved = resolvePendingToken(expected.origin, expected.txId)
    if (resolved === 'aborted') {
      return { status: 'false', detail: `Dependency transaction ${expected.txId} was aborted` }
    }
    if (resolved !== 'unresolved') {
      expected = resolved
    }
  }

  if (hit.state === 'absent') {
    return { status: 'false', detail: `Record ${guard.entity}(${guard.id}) is absent` }
  }
  if (hit.state === 'unknown') return { status: 'unknown' }

  const pendingTx = getPendingTxId(guard.entity, guard.id)
  if (expected.kind === 'pending') {
    if (pendingTx !== undefined && localOrigin !== undefined &&
        expected.origin === localOrigin && pendingTx === expected.txId) {
      return { status: 'true' }
    }
    return {
      status: 'false',
      detail: `Expected tentative version ${expected.txId} on ${guard.entity}(${guard.id})`,
    }
  }

  // expected.kind === 'rev'
  if (pendingTx !== undefined) {
    return {
      status: 'false',
      detail: `Record ${guard.entity}(${guard.id}) has uncommitted tentative edit ${pendingTx}`,
    }
  }
  if (hit.record.rev !== expected.seq) {
    return {
      status: 'false',
      detail: `Version mismatch on ${guard.entity}(${guard.id}): expected ${expected.seq}, got ${hit.record.rev}`,
    }
  }
  return { status: 'true' }
}

function applyEffectsToInstance(
  schema: Schema,
  target: MemoryInstance,
  effects: readonly Effect[],
  newInsertRev: number,
): { readonly ok: true, readonly touched: Set<string> } | { readonly ok: false, readonly reason: RejectionReason } {
  const entities = schema[schemaInfo].entities
  const touched = new Set<string>()

  for (const effect of effects) {
    if (!Object.hasOwn(entities, effect.entity)) {
      return { ok: false, reason: { kind: 'invalidEffect', effect, detail: `Unknown entity "${effect.entity}"` } }
    }
    if (!effect.id) {
      return { ok: false, reason: { kind: 'invalidEffect', effect, detail: 'Record id must be non-empty' } }
    }

    const hit = target.lookup(effect.entity, effect.id)
    if (effect.kind === 'insert') {
      if (hit.state === 'present') {
        return {
          ok: false,
          reason: { kind: 'invalidEffect', effect, detail: `Record ${effect.entity}(${effect.id}) already exists` },
        }
      }
      const err = validateRecord(schema, effect.entity, effect.values)
      if (err !== undefined) {
        return { ok: false, reason: { kind: 'invalidEffect', effect, detail: err } }
      }
      target.set(effect.entity, effect.id, { rev: newInsertRev, values: cloneRecord(effect.values) })
      touched.add(recordKey(effect.entity, effect.id))
      continue
    }

    if (effect.kind === 'patch') {
      if (hit.state !== 'present') {
        return {
          ok: false,
          reason: {
            kind: 'invalidEffect',
            effect,
            detail: `Cannot patch ${hit.state} record ${effect.entity}(${effect.id})`,
          },
        }
      }
      const patchKeys = Object.keys(effect.values)
      if (patchKeys.length === 0) {
        return { ok: false, reason: { kind: 'invalidEffect', effect, detail: 'Patch must modify at least one arrow' } }
      }
      const arrows = entities[effect.entity]
      const merged: Record<string, Value> = { ...cloneRecord(hit.record.values) }
      for (const arrow of patchKeys) {
        if (!Object.hasOwn(arrows, arrow)) {
          return {
            ok: false,
            reason: { kind: 'invalidEffect', effect, detail: `Unknown arrow "${effect.entity}.${arrow}"` },
          }
        }
        const value = effect.values[arrow]
        if (!isValidArrowValue(arrows[arrow], value)) {
          return {
            ok: false,
            reason: { kind: 'invalidEffect', effect, detail: `Invalid value for "${effect.entity}.${arrow}"` },
          }
        }
        merged[arrow] = cloneValue(value)
      }
      target.set(effect.entity, effect.id, { rev: hit.record.rev, values: merged })
      touched.add(recordKey(effect.entity, effect.id))
      continue
    }

    // effect.kind === 'delete'
    if (hit.state === 'present') {
      target.delete(effect.entity, effect.id)
      touched.add(recordKey(effect.entity, effect.id))
    } else if (target.mode === 'partial' && hit.state === 'unknown') {
      target.delete(effect.entity, effect.id)
      touched.add(recordKey(effect.entity, effect.id))
    }
  }

  return { ok: true, touched }
}

function recordValuesEqual(a: RecordData, b: RecordData): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(k => Object.hasOwn(b, k) && valuesEqual(a[k], b[k]))
}

/**
 * Execute the 6-step authoritative remote commit transition for an ordered batch of transactions.
 *
 * Each accepted transaction advances `lastSeq`, assigns `_rev = seq` to modified rows, records a
 * retry receipt, emits canonical net `MaterializedChange` entries, and resolves its tentative token
 * for subsequent transactions in the same batch. Rejected entries leave prior accepted entries intact
 * and bind their tentative token to `'aborted'` for dependent entries later in the batch.
 */
export function commitAuthoritativeBatch(
  schema: Schema,
  state: RemoteState,
  transactions: readonly PendingTransaction[],
): AuthoritativeBatchResult {
  let lastSeq = state.lastSeq
  let instance = state.instance.clone()
  const receipts = new Map(state.receipts)
  const minRetainedOriginSeq = new Map(state.minRetainedOriginSeq)
  const log = [...state.log]
  const outcomes: PushOutcome[] = []
  const batchSubstitutions = new Map<string, VersionToken | 'aborted'>()

  for (const tx of transactions) {
    const { scope, origin, originSeq, txId } = tx.meta
    if (scope !== state.scope) {
      outcomes.push({
        status: 'rejected',
        txId,
        reason: {
          kind: 'invalidEffect',
          effect: tx.effects[0] ?? { kind: 'delete', entity: '', id: '' },
          detail: `Scope mismatch: expected "${state.scope}", got "${scope}"`,
        },
      })
      batchSubstitutions.set(receiptKey(origin, txId), 'aborted')
      continue
    }

    const rKey = receiptKey(origin, txId)
    const computedDigest = computeTransactionDigest(tx.guards, tx.effects)

    // Step 1: Idempotency & txId-reuse check.
    const existing = receipts.get(rKey)
    if (existing !== undefined) {
      if (valuesEqual(existing.digest, computedDigest) && valuesEqual(tx.digest, computedDigest)) {
        outcomes.push({ status: 'accepted', txId, seq: existing.seq, deduplicated: true })
        batchSubstitutions.set(rKey, { kind: 'rev', seq: existing.seq })
      } else {
        outcomes.push({ status: 'rejected', txId, reason: { kind: 'txIdReuse' } })
        batchSubstitutions.set(rKey, 'aborted')
      }
      continue
    }

    // Step 2: Per-replica retry horizon check.
    const horizon = minRetainedOriginSeq.get(origin) ?? 0
    if (originSeq <= horizon) {
      outcomes.push({ status: 'rejected', txId, reason: { kind: 'resyncRequired' } })
      batchSubstitutions.set(rKey, 'aborted')
      continue
    }

    // Step 3: Evaluate precondition guards against current authoritative state.
    const resolveRemotePending = (depOrigin: string, depTxId: string): VersionToken | 'aborted' | 'unresolved' => {
      const key = receiptKey(depOrigin, depTxId)
      const inBatch = batchSubstitutions.get(key)
      if (inBatch !== undefined) return inBatch
      const committed = receipts.get(key)
      if (committed !== undefined) return { kind: 'rev', seq: committed.seq }
      return 'unresolved'
    }

    let failedGuard: RejectionReason | undefined
    for (const guard of tx.guards) {
      const verdict = evaluateGuardK3(schema, instance, guard, () => undefined, resolveRemotePending)
      if (verdict.status !== 'true') {
        failedGuard = { kind: 'preconditionFailed', guard, detail: verdict.detail ?? 'Guard failed' }
        break
      }
    }
    if (failedGuard !== undefined) {
      outcomes.push({ status: 'rejected', txId, reason: failedGuard })
      batchSubstitutions.set(rKey, 'aborted')
      continue
    }

    // Step 4: Apply ordered effects to a cloned candidate state.
    const nextSeq = lastSeq + 1
    const candidate = instance.clone()
    const applied = applyEffectsToInstance(schema, candidate, tx.effects, nextSeq)
    if (!applied.ok) {
      outcomes.push({ status: 'rejected', txId, reason: applied.reason })
      batchSubstitutions.set(rKey, 'aborted')
      continue
    }

    // Stamp `_rev = nextSeq` on all surviving modified records and build net materialized changes.
    const changes: MaterializedChange[] = []
    for (const key of applied.touched) {
      const [entity, id] = splitRecordKey(key)
      const before = instance.lookup(entity, id)
      const after = candidate.lookup(entity, id)

      if (before.state === 'absent' && after.state === 'present') {
        candidate.set(entity, id, { rev: nextSeq, values: after.record.values })
        changes.push({ entity, id, kind: 'insert', after: cloneRecord(after.record.values) })
      } else if (before.state === 'present' && after.state === 'present') {
        if (!recordValuesEqual(before.record.values, after.record.values)) {
          candidate.set(entity, id, { rev: nextSeq, values: after.record.values })
          changes.push({
            entity,
            id,
            kind: 'update',
            before: cloneRecord(before.record.values),
            after: cloneRecord(after.record.values),
          })
        }
      } else if (before.state === 'present' && after.state === 'absent') {
        changes.push({ entity, id, kind: 'delete', before: cloneRecord(before.record.values) })
      }
    }

    // Step 5: Global schema invariant validation across the entire resulting instance.
    const validation = evaluateConstraints(schema, candidate)
    if (validation.status !== 'true') {
      outcomes.push({
        status: 'rejected',
        txId,
        reason: { kind: 'invariantViolation', violations: validation.violations },
      })
      batchSubstitutions.set(rKey, 'aborted')
      continue
    }

    // Step 6: Atomic commit.
    lastSeq = nextSeq
    instance = candidate
    receipts.set(rKey, { originSeq, seq: nextSeq, digest: computedDigest })
    log.push({ seq: nextSeq, origin, originSeq, txId, digest: computedDigest, changes })
    batchSubstitutions.set(rKey, { kind: 'rev', seq: nextSeq })
    outcomes.push({ status: 'accepted', txId, seq: nextSeq })
  }

  return {
    state: {
      scope: state.scope,
      lastSeq,
      minRetainedSeq: state.minRetainedSeq,
      instance,
      receipts,
      minRetainedOriginSeq,
      log,
    },
    outcomes,
  }
}

/**
 * Compute authoritative stream events for `streams` across `(afterSeq, remote.lastSeq]`.
 * Returns `resyncRequired: true` when `afterSeq < remote.minRetainedSeq` (compaction horizon).
 */
export function pullStreamDeltas(
  remote: RemoteState,
  streams: readonly Stream[],
  afterSeq: number,
): { readonly resyncRequired: true } | {
  readonly resyncRequired: false
  readonly throughSeq: number
  readonly streamDeltas: readonly TaggedStreamEvent[]
} {
  if (afterSeq < remote.minRetainedSeq) return { resyncRequired: true }
  const streamDeltas: TaggedStreamEvent[] = []
  for (const entry of remote.log) {
    if (entry.seq <= afterSeq) continue
    for (const change of entry.changes) {
      const before = change.kind === 'insert' ? undefined : change.before
      const after = change.kind === 'delete' ? undefined : change.after
      for (const stream of streams) {
        const event = streamTransition(stream, change.entity, change.id, before, after, entry.seq)
        if (event !== undefined) streamDeltas.push({ streamId: stream.id, event })
      }
    }
  }
  return { resyncRequired: false, throughSeq: remote.lastSeq, streamDeltas }
}

/** Capture a consistent snapshot of `stream` from `remote` at `remote.lastSeq`. */
export function takeStreamSnapshot(remote: RemoteState, stream: Stream): SnapshotInstallInput {
  const records: SnapshotRecord[] = []
  for (const [id, record] of remote.instance.entries(stream.entity)) {
    if (matchesStream(stream, stream.entity, id, record.values)) {
      records.push({
        entity: stream.entity,
        id,
        rev: record.rev,
        values: cloneRecord(record.values),
      })
    }
  }
  return { stream, throughSeq: remote.lastSeq, records }
}

/** Compact remote `sync_change` history through `throughSeq` (advancing `minRetainedSeq`). */
export function compactRemoteLog(
  remote: RemoteState,
  throughSeq: number,
  pruneOriginHorizons?: ReadonlyMap<string, number>,
): RemoteState {
  if (throughSeq < remote.minRetainedSeq || throughSeq > remote.lastSeq) {
    throw new RangeError(`Compaction horizon ${throughSeq} out of bounds [${remote.minRetainedSeq}, ${remote.lastSeq}]`)
  }
  const log = remote.log.filter(entry => entry.seq > throughSeq)
  const minRetainedOriginSeq = new Map(remote.minRetainedOriginSeq)
  const receipts = new Map(remote.receipts)

  if (pruneOriginHorizons) {
    for (const [origin, originHorizon] of pruneOriginHorizons) {
      const prev = minRetainedOriginSeq.get(origin) ?? 0
      const next = Math.max(prev, originHorizon)
      minRetainedOriginSeq.set(origin, next)
      for (const [key, receipt] of receipts) {
        if (key.startsWith(`${origin}\0`) && receipt.originSeq <= next) {
          receipts.delete(key)
        }
      }
    }
  }

  return {
    ...remote,
    minRetainedSeq: throughSeq,
    minRetainedOriginSeq,
    receipts,
    log,
  }
}

// Reapply one already-constructed PendingTransaction onto a local optimistic state during commit or rebase.
function applyPendingLocally(
  schema: Schema,
  view: MemoryInstance,
  baseShadows: Map<string, BaseShadow>,
  replica: string,
  tx: PendingTransaction,
  substitutions: ReadonlyMap<string, VersionToken | 'aborted'>,
): { readonly ok: true, readonly nextView: MemoryInstance } | { readonly ok: false, readonly reason: RejectionReason } {
  const getPendingTxId = (entity: string, id: string) => baseShadows.get(recordKey(entity, id))?.pendingTxId
  const resolveLocalPending = (origin: string, txId: string): VersionToken | 'aborted' | 'unresolved' => {
    const sub = substitutions.get(receiptKey(origin, txId))
    if (sub !== undefined) return sub
    return 'unresolved'
  }

  for (const guard of tx.guards) {
    const verdict = evaluateGuardK3(schema, view, guard, getPendingTxId, resolveLocalPending, replica)
    if (verdict.status === 'false') {
      return {
        ok: false,
        reason: { kind: 'preconditionFailed', guard, detail: verdict.detail ?? 'Guard failed locally' },
      }
    }
  }

  const candidate = view.clone()
  const applied = applyEffectsToInstance(schema, candidate, tx.effects, 0)
  if (!applied.ok) return applied

  const validation = evaluateConstraints(schema, candidate)
  if (validation.status === 'false') {
    return {
      ok: false,
      reason: { kind: 'invariantViolation', violations: validation.violations },
    }
  }

  for (const key of applied.touched) {
    const [entity, id] = splitRecordKey(key)
    const existingShadow = baseShadows.get(key)
    if (existingShadow !== undefined) {
      baseShadows.set(key, { ...existingShadow, pendingTxId: tx.meta.txId })
      continue
    }
    const before = view.lookup(entity, id)
    if (before.state === 'present') {
      baseShadows.set(key, {
        state: 'present',
        rev: before.record.rev,
        values: cloneRecord(before.record.values),
        pendingTxId: tx.meta.txId,
      })
    } else {
      baseShadows.set(key, {
        state: 'absent',
        rev: 0,
        pendingTxId: tx.meta.txId,
      })
    }
  }

  return { ok: true, nextView: candidate }
}

/**
 * Optimistically admit and apply a guarded transaction locally under Kleene $K_3$ semantics.
 *
 * Admitted iff no guard or schema constraint evaluates to `'false'`; updates the materialized
 * optimistic view, saves pre-pending confirmed base shadows for dirty keys, and appends to `pending`.
 */
export function commitLocalOptimistic(
  schema: Schema,
  state: LocalReplicaState,
  input: LocalMutationInput,
): LocalCommitResult {
  const originSeq = state.lastOriginSeq + 1
  const tx = createPendingTransaction({
    meta: { scope: state.scope, origin: state.replica, originSeq, txId: input.txId },
    guards: input.guards,
    effects: input.effects,
  })

  const baseShadows = new Map(state.baseShadows)
  const substitutions = new Map<string, VersionToken | 'aborted'>()
  for (const [txId, seq] of state.resolvedPending) {
    substitutions.set(receiptKey(state.replica, txId), { kind: 'rev', seq })
  }

  const applied = applyPendingLocally(schema, state.view, baseShadows, state.replica, tx, substitutions)
  if (!applied.ok) return applied

  return {
    ok: true,
    transaction: tx,
    state: {
      ...state,
      lastOriginSeq: originSeq,
      view: applied.nextView,
      baseShadows,
      pending: [...state.pending, tx],
    },
  }
}

// Reconstruct confirmed base `B` by rolling back all dirty keys recorded in `baseShadows`.
function reconstructBase(state: LocalReplicaState, streams: readonly Stream[] = state.streams): MemoryInstance {
  const base = state.view.clone(streams)
  for (const [key, shadow] of state.baseShadows) {
    const [entity, id] = splitRecordKey(key)
    if (shadow.state === 'present') {
      base.set(entity, id, { rev: shadow.rev, values: shadow.values })
    } else {
      base.evict(entity, id)
    }
  }
  return base
}

function replayPendingQueue(
  schema: Schema,
  replica: string,
  base: MemoryInstance,
  remaining: readonly PendingTransaction[],
  substitutions: Map<string, VersionToken | 'aborted'>,
  conflicts: ConflictEvent[],
): {
  readonly view: MemoryInstance
  readonly baseShadows: Map<string, BaseShadow>
  readonly pending: PendingTransaction[]
} {
  let view = base.clone()
  const baseShadows = new Map<string, BaseShadow>()
  const surviving: PendingTransaction[] = []

  for (const tx of remaining) {
    const attemptShadows = new Map(baseShadows)
    const applied = applyPendingLocally(schema, view, attemptShadows, replica, tx, substitutions)
    if (applied.ok) {
      view = applied.nextView
      baseShadows.clear()
      for (const [k, v] of attemptShadows) baseShadows.set(k, v)
      surviving.push(tx)
    } else {
      substitutions.set(receiptKey(tx.meta.origin, tx.meta.txId), 'aborted')
      conflicts.push({ transaction: tx, source: 'rebase', reason: applied.reason })
    }
  }

  return { view, baseShadows, pending: surviving }
}

/**
 * Rebase a local replica onto authoritative stream deltas up to `throughSeq` and push `outcomes`.
 *
 * Restores the confirmed base from `baseShadows`, applies `upsert`/`delete`/`leave` events,
 * prunes settled/rejected pending transactions, replays surviving transactions in FIFO order,
 * and returns the updated state along with any server or rebase conflicts.
 */
export function rebase(
  schema: Schema,
  state: LocalReplicaState,
  input: RebaseInput,
): RebaseResult {
  if (input.throughSeq < state.confirmedSeq) {
    throw new RangeError(`Cannot move confirmedSeq backwards from ${state.confirmedSeq} to ${input.throughSeq}`)
  }

  // 1. Reconstruct confirmed base B and advance it to B' using authoritative stream deltas.
  const base = reconstructBase(state)
  const memberships = new Map<string, Set<string>>()
  for (const [k, set] of state.memberships) memberships.set(k, new Set(set))

  for (const { streamId, event } of input.streamDeltas) {
    const key = recordKey(event.entity, event.id)
    if (event.kind === 'upsert') {
      base.set(event.entity, event.id, { rev: event.rev, values: event.values })
      if (state.mode === 'partial') {
        let owners = memberships.get(key)
        if (!owners) {
          owners = new Set()
          memberships.set(key, owners)
        }
        owners.add(streamId)
      }
    } else if (event.kind === 'delete') {
      base.delete(event.entity, event.id)
      memberships.delete(key)
    } else {
      // event.kind === 'leave': detach stream; evict to unknown only when last stream releases it.
      if (state.mode === 'partial') {
        const owners = memberships.get(key)
        if (owners) {
          owners.delete(streamId)
          if (owners.size === 0) {
            memberships.delete(key)
            base.evict(event.entity, event.id)
          }
        }
      }
    }
  }

  // 2. Prune settled pending transactions and build substitution map theta.
  const outcomeByTxId = new Map(input.outcomes.map(o => [o.txId, o]))
  const substitutions = new Map<string, VersionToken | 'aborted'>()
  const resolvedPending = new Map(state.resolvedPending)
  for (const [txId, seq] of resolvedPending) {
    substitutions.set(receiptKey(state.replica, txId), { kind: 'rev', seq })
  }

  let acknowledgedOriginSeq = state.acknowledgedOriginSeq
  const conflicts: ConflictEvent[] = []
  const remaining: PendingTransaction[] = []

  for (const tx of state.pending) {
    const outcome = outcomeByTxId.get(tx.meta.txId)
    const rKey = receiptKey(tx.meta.origin, tx.meta.txId)
    if (outcome?.status === 'accepted' && outcome.seq <= input.throughSeq) {
      substitutions.set(rKey, { kind: 'rev', seq: outcome.seq })
      resolvedPending.set(tx.meta.txId, outcome.seq)
      acknowledgedOriginSeq = Math.max(acknowledgedOriginSeq, tx.meta.originSeq)
    } else if (outcome?.status === 'rejected') {
      substitutions.set(rKey, 'aborted')
      acknowledgedOriginSeq = Math.max(acknowledgedOriginSeq, tx.meta.originSeq)
      conflicts.push({ transaction: tx, source: 'server', reason: outcome.reason })
    } else {
      remaining.push(tx)
    }
  }

  // 3. Replay surviving pending queue onto B'.
  const replayed = replayPendingQueue(schema, state.replica, base, remaining, substitutions, conflicts)

  // Sweep records that were previously kept alive solely by a pending pin after their stream unsubscribed.
  const nextView = replayed.view
  if (state.mode === 'partial') {
    const pinnedAfter = new Set<string>(replayed.baseShadows.keys())
    for (const tx of replayed.pending) {
      for (const guard of tx.guards) pinnedAfter.add(recordKey(guard.entity, guard.id))
      for (const effect of tx.effects) pinnedAfter.add(recordKey(effect.entity, effect.id))
    }
    for (const entity of Object.keys(schema[schemaInfo].entities)) {
      for (const [id] of [...nextView.entries(entity)]) {
        const key = recordKey(entity, id)
        if (!memberships.has(key) && !pinnedAfter.has(key)) {
          nextView.evict(entity, id)
        }
      }
    }
  }

  // Clear resolvedPending once no surviving pending transactions remain to reference them.
  const nextResolved = replayed.pending.length === 0 ? new Map<string, number>() : resolvedPending

  return {
    conflicts,
    state: {
      ...state,
      confirmedSeq: input.throughSeq,
      acknowledgedOriginSeq,
      view: nextView,
      baseShadows: replayed.baseShadows,
      memberships,
      pending: replayed.pending,
      resolvedPending: nextResolved,
    },
  }
}

/**
 * Install a consistent snapshot for `stream` at `throughSeq` (initial bootstrap or compaction fallback)
 * and rebase any still-pending local transactions onto the refreshed confirmed base.
 */
export function installSnapshot(
  schema: Schema,
  state: LocalReplicaState,
  input: SnapshotInstallInput,
): RebaseResult {
  validateStream(schema, input.stream)
  if (input.throughSeq < state.confirmedSeq) {
    throw new RangeError(`Snapshot sequence ${input.throughSeq} is behind confirmedSeq ${state.confirmedSeq}`)
  }

  const streams = state.streams.some(s => s.id === input.stream.id)
    ? state.streams.map(s => s.id === input.stream.id ? input.stream : s)
    : [...state.streams, input.stream]

  const base = reconstructBase(state, streams)
  const memberships = new Map<string, Set<string>>()
  for (const [k, set] of state.memberships) memberships.set(k, new Set(set))

  // Clear previous records owned exclusively by this stream before installing the fresh snapshot.
  if (state.mode === 'partial') {
    for (const [key, owners] of [...memberships]) {
      if (!owners.has(input.stream.id)) continue
      owners.delete(input.stream.id)
      if (owners.size === 0) {
        memberships.delete(key)
        const [entity, id] = splitRecordKey(key)
        base.evict(entity, id)
      }
    }
  } else {
    for (const [id] of [...base.entries(input.stream.entity)]) {
      base.evict(input.stream.entity, id)
    }
  }

  for (const row of input.records) {
    base.set(row.entity, row.id, { rev: row.rev, values: row.values })
    if (state.mode === 'partial') {
      const key = recordKey(row.entity, row.id)
      let owners = memberships.get(key)
      if (!owners) {
        owners = new Set()
        memberships.set(key, owners)
      }
      owners.add(input.stream.id)
    }
  }

  const substitutions = new Map<string, VersionToken | 'aborted'>()
  for (const [txId, seq] of state.resolvedPending) {
    substitutions.set(receiptKey(state.replica, txId), { kind: 'rev', seq })
  }
  const conflicts: ConflictEvent[] = []
  const replayed = replayPendingQueue(schema, state.replica, base, state.pending, substitutions, conflicts)
  const nextResolved = replayed.pending.length === 0 ? new Map<string, number>() : new Map(state.resolvedPending)

  return {
    conflicts,
    state: {
      ...state,
      streams,
      confirmedSeq: input.throughSeq,
      view: replayed.view,
      baseShadows: replayed.baseShadows,
      memberships,
      pending: replayed.pending,
      resolvedPending: nextResolved,
    },
  }
}

/** Collect every `${entity}\0${id}` key pinned by `baseShadows` or any pending guard/effect. */
function collectPinnedKeys(state: LocalReplicaState): Set<string> {
  const pinned = new Set<string>(state.baseShadows.keys())
  for (const tx of state.pending) {
    for (const guard of tx.guards) pinned.add(recordKey(guard.entity, guard.id))
    for (const effect of tx.effects) pinned.add(recordKey(effect.entity, effect.id))
  }
  return pinned
}

/**
 * Unsubscribe from `streamId` and evict cached records no longer owned by any other active stream.
 *
 * Preserves Eviction Safety: never emits a deletion tombstone, never modifies `pending`, and
 * never evicts records pinned by `baseShadows` or any pending guard/effect.
 */
export function unsubscribeStream(state: LocalReplicaState, streamId: string): LocalReplicaState {
  const streams = state.streams.filter(s => s.id !== streamId)
  const view = state.view.clone(streams)
  if (state.mode !== 'partial') return { ...state, streams, view }

  const pinned = collectPinnedKeys(state)
  const memberships = new Map<string, Set<string>>()
  for (const [key, owners] of state.memberships) {
    const nextOwners = new Set(owners)
    nextOwners.delete(streamId)
    if (nextOwners.size > 0) {
      memberships.set(key, nextOwners)
    } else if (!pinned.has(key)) {
      const [entity, id] = splitRecordKey(key)
      view.evict(entity, id)
    }
  }

  return { ...state, streams, view, memberships }
}
