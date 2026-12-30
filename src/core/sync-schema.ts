import type { Field, Relation, ReplicaMode } from './storage-schema.ts'

/**
 * Selects the protocol artifact layout for a synced database role.
 *
 * - `remote`: authoritative store (always complete); tracks commit order, before/after
 *   materialized deltas, retry receipts, and compaction horizons (`H_log`, `H_tx`).
 * - `local`: optimistic client replica; tracks pending guarded transactions, confirmed base
 *   shadows for rebase/rollback, active streams, and multi-page bootstrap staging.
 *   Setting `replica: 'partial'` adds per-record stream membership for ref-counted eviction.
 */
export type SyncArtifactOptions =
  | { readonly role: 'remote' }
  | { readonly role: 'local', readonly replica?: ReplicaMode }

const scope = { name: 'scope', type: 'String' } as const satisfies Field
const replica = { name: 'replica', type: 'UUID' } as const satisfies Field
const entity = { name: 'entity', type: 'String' } as const satisfies Field
const id = { name: 'id', type: 'UUID' } as const satisfies Field
const stream = { name: 'stream', type: 'String' } as const satisfies Field
const seq = { name: 'seq', type: 'Int', minimum: 1 } as const satisfies Field
const originSeq = { name: 'originSeq', type: 'Int', minimum: 1 } as const satisfies Field

/**
 * Authoritative remote sync artifacts co-located with `app_*` in the same ACID boundary.
 *
 * - `sync_state`: head sequence (`lastSeq`) and change-log compaction horizon (`minRetainedSeq`).
 * - `sync_auth`: replica account binding and per-replica retry horizon (`minRetainedOriginSeq`).
 * - `sync_log`: linearized commit order and compact retry receipts (`digest` detects `txId` reuse
 *   even after `sync_change` payloads are compacted).
 * - `sync_change`: materialized `before`/`after` transitions enabling `upsert`, `delete`, and
 *   stream `leave` events for delta catch-up above `minRetainedSeq`.
 */
export const remoteSyncSchema = [
  {
    name: 'sync_state',
    key: [scope],
    properties: [
      { name: 'lastSeq', type: 'Int', minimum: 0 },
      { name: 'minRetainedSeq', type: 'Int', minimum: 0 },
    ],
  },
  {
    name: 'sync_auth',
    key: [scope, replica],
    properties: [
      { name: 'issuer', type: 'String' },
      { name: 'subject', type: 'String' },
      { name: 'state', type: 'String' },
      { name: 'minRetainedOriginSeq', type: 'Int', minimum: 0 },
    ],
    constraints: [{ kind: 'oneOf', field: 'state', values: ['active', 'revoked'] }],
  },
  {
    name: 'sync_log',
    key: [scope, seq],
    properties: [
      { name: 'origin', type: 'UUID' },
      originSeq,
      { name: 'txId', type: 'UUID' },
      { name: 'digest', type: 'Blob' },
    ],
    indexes: [{ name: 'sync_by_tx', fields: ['scope', 'origin', 'txId'], unique: true }],
  },
  {
    name: 'sync_change',
    key: [scope, seq, { name: 'position', type: 'Int', minimum: 0 }],
    properties: [
      entity,
      id,
      { name: 'kind', type: 'String' },
      { name: 'beforePayload', type: 'Blob', optional: true },
      { name: 'afterPayload', type: 'Blob', optional: true },
    ],
    constraints: [
      { kind: 'reference', fields: ['scope', 'seq'], target: 'sync_log' },
      { kind: 'oneOf', field: 'kind', values: ['insert', 'update', 'delete'] },
      { kind: 'presentIff', field: 'beforePayload', when: 'kind', values: ['update', 'delete'] },
      { kind: 'presentIff', field: 'afterPayload', when: 'kind', values: ['insert', 'update'] },
    ],
  },
] as const satisfies readonly Relation[]

/**
 * Local optimistic replica artifacts shared by both complete and partial replicas.
 *
 * - `sync_state`: replica identity, monotonic `originSeq` counter, consistent-cut watermark
 *   (`confirmedSeq`), and highest settled local sequence (`acknowledgedOriginSeq`).
 * - `sync_auth`: local account binding tying pending work to the authenticated identity.
 * - `sync_pending_tx`: FIFO outbound queue of guarded transactions (`guards`, `effects`, `digest`).
 * - `sync_base`: confirmed base shadow (plus latest `pendingTxId`) for keys currently dirty in
 *   `sync_pending_tx`, enabling clean rollback and rebase; empty once pending work drains.
 * - `sync_stream`: persisted stream definitions, coverage modes, and bootstrap cursors.
 * - `sync_bootstrap_stage`: crash-safe staging for multi-page snapshot downloads prior to atomic cut activation.
 */
export const localSyncSchema = [
  {
    name: 'sync_state',
    key: [scope],
    properties: [
      replica,
      { name: 'lastOriginSeq', type: 'Int', minimum: 0 },
      { name: 'confirmedSeq', type: 'Int', minimum: 0 },
      { name: 'acknowledgedOriginSeq', type: 'Int', minimum: 0 },
    ],
  },
  {
    name: 'sync_auth',
    key: [scope, replica],
    properties: [
      { name: 'issuer', type: 'String' },
      { name: 'subject', type: 'String' },
      { name: 'state', type: 'String' },
    ],
    constraints: [{ kind: 'oneOf', field: 'state', values: ['active', 'revoked'] }],
  },
  {
    name: 'sync_pending_tx',
    key: [scope, originSeq],
    properties: [
      { name: 'txId', type: 'UUID' },
      { name: 'digest', type: 'Blob' },
      { name: 'guards', type: 'Blob' },
      { name: 'effects', type: 'Blob' },
    ],
    indexes: [{ name: 'sync_pending_by_tx', fields: ['scope', 'txId'], unique: true }],
  },
  {
    name: 'sync_base',
    key: [scope, entity, id],
    properties: [
      { name: 'state', type: 'String' },
      { name: 'rev', type: 'Int', minimum: 0 },
      { name: 'payload', type: 'Blob', optional: true },
      { name: 'pendingTxId', type: 'UUID' },
    ],
    constraints: [
      { kind: 'oneOf', field: 'state', values: ['present', 'absent'] },
      { kind: 'presentIff', field: 'payload', when: 'state', values: ['present'] },
    ],
  },
  {
    name: 'sync_stream',
    key: [scope, stream],
    properties: [
      { name: 'definition', type: 'Blob' },
      { name: 'coverageMode', type: 'String' },
      { name: 'status', type: 'String' },
      { name: 'snapshotSeq', type: 'Int', minimum: 0 },
      { name: 'pageCursor', type: 'String', optional: true },
    ],
    constraints: [
      { kind: 'oneOf', field: 'coverageMode', values: ['fullEntity', 'point', 'predicate'] },
      { kind: 'oneOf', field: 'status', values: ['bootstrapping', 'active'] },
    ],
  },
  {
    name: 'sync_bootstrap_stage',
    key: [scope, stream, entity, id],
    properties: [
      { name: 'rev', type: 'Int', minimum: 1 },
      { name: 'payload', type: 'Blob' },
    ],
    constraints: [
      { kind: 'reference', fields: ['scope', 'stream'], target: 'sync_stream' },
    ],
  },
] as const satisfies readonly Relation[]

/**
 * Additional artifact for partial local replicas: ref-counts which active streams own each
 * cached record so `leave` and stream unsubscribe evict a record only when its last stream releases it.
 */
const partialMembership = {
  name: 'sync_membership',
  key: [scope, entity, id, stream],
  properties: [],
  indexes: [{ name: 'sync_by_stream', fields: ['scope', 'stream'], unique: false }],
  constraints: [
    { kind: 'reference', fields: ['scope', 'stream'], target: 'sync_stream' },
  ],
} as const satisfies Relation

/** Local sync artifacts for a partial replica (`localSyncSchema` plus `sync_membership`). */
export const localPartialSyncSchema = [
  ...localSyncSchema,
  partialMembership,
] as const satisfies readonly Relation[]

/** Return the protocol artifact declarations for a given role and replica mode. */
export function syncArtifacts(options: SyncArtifactOptions): readonly Relation[] {
  if (options.role === 'remote') return remoteSyncSchema
  return options.replica === 'partial' ? localPartialSyncSchema : localSyncSchema
}
