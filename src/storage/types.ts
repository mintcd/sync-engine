import type { DatabaseDriver } from '../core/database.ts'
import type {
  ConflictEvent, LocalMutationInput, PendingTransaction, PushOutcome, RebaseInput,
  RejectionReason, SnapshotInstallInput, SnapshotRecord, TaggedStreamEvent,
} from '../core/mutation.ts'
import type { OrderedKVSchema, SQLSchema } from '../core/projection.ts'
import type { Query, QueryResult, Stream } from '../core/query.ts'

/** Account binding recorded in `sync_auth` for one `(scope, replica)` pair. */
export type AuthBinding = {
  readonly issuer: string
  readonly subject: string
}

/** Remote `sync_auth` entry including revocation state and retry-retention horizon. */
export type RemoteReplicaAuth = AuthBinding & {
  readonly scope: string
  readonly replica: string
  readonly state: 'active' | 'revoked'
  readonly minRetainedOriginSeq: number
}

/** Authoritative per-scope watermarks stored in remote `sync_state`. */
export type RemoteScopeState = {
  readonly scope: string
  readonly lastSeq: number
  readonly minRetainedSeq: number
}

/** Local per-scope state stored in local `sync_state`. */
export type LocalScopeState = {
  readonly scope: string
  readonly replica: string
  readonly lastOriginSeq: number
  readonly confirmedSeq: number
  readonly acknowledgedOriginSeq: number
}

/** Persisted stream metadata stored in local `sync_stream`. */
export type StoredStream = {
  readonly stream: Stream
  readonly status: 'bootstrapping' | 'active'
  readonly snapshotSeq: number
  readonly pageCursor?: string
}

/** Result of pulling authoritative stream deltas after `afterSeq`. */
export type PullResult =
  | { readonly resyncRequired: true }
  | {
      readonly resyncRequired: false
      readonly throughSeq: number
      readonly streamDeltas: readonly TaggedStreamEvent[]
    }

/** One key-ordered page of a stream snapshot returned by {@link RemoteStorageAdapter.snapshotPage}. */
export type SnapshotPage = {
  /** Authoritative `lastSeq` observed when reading this page (`s_start` on page 1). */
  readonly snapshotSeq: number
  readonly rows: readonly SnapshotRecord[]
  /** Present when additional rows remain; pass as `after` to fetch the next page. */
  readonly next?: string
}

/** Options controlling pagination on {@link RemoteStorageAdapter.snapshotPage}. */
export type SnapshotPageOptions = {
  readonly after?: string
  readonly limit?: number
}

/** Result of {@link LocalStorageAdapter.commitOptimistic}. */
export type LocalCommitOutcome =
  | { readonly ok: true, readonly transaction: PendingTransaction }
  | { readonly ok: false, readonly reason: RejectionReason }

/** Result of {@link LocalStorageAdapter.rebase}, {@link LocalStorageAdapter.activateStagedStream}, or {@link LocalStorageAdapter.installSnapshot}. */
export type LocalRebaseOutcome = {
  readonly confirmedSeq: number
  readonly conflicts: readonly ConflictEvent[]
}

/**
 * Authoritative remote storage adapter contract (e.g., Cloudflare D1).
 *
 * Implements the server-side linear history, global constraint validation, idempotent receipts,
 * delta catch-up, paginated snapshots, compaction, and a `DatabaseDriver` for fluent reads/writes.
 */
export type RemoteStorageAdapter = {
  readonly plan: SQLSchema
  initialize(): Promise<void>
  registerReplica(scope: string, replica: string, binding: AuthBinding): Promise<void>
  revokeReplica(scope: string, replica: string): Promise<void>
  getReplicaAuth(scope: string, replica: string): Promise<RemoteReplicaAuth | undefined>
  getScopeState(scope: string): Promise<RemoteScopeState>
  query(scope: string, query: Query): Promise<QueryResult>
  commitBatch(scope: string, transactions: readonly PendingTransaction[]): Promise<readonly PushOutcome[]>
  pullDeltas(scope: string, streams: readonly Stream[], afterSeq: number): Promise<PullResult>
  snapshotPage(scope: string, stream: Stream, options?: SnapshotPageOptions): Promise<SnapshotPage>
  compact(scope: string, throughSeq: number, pruneOriginHorizons?: ReadonlyMap<string, number>): Promise<void>
  /** Return a {@link DatabaseDriver} scoped to `scope` for use with `createDatabase(schema, driver)`. */
  driver(scope: string, options?: { readonly origin?: string }): DatabaseDriver
}

/**
 * Optimistic local replica storage adapter contract (e.g., browser IndexedDB).
 *
 * Maintains the materialized optimistic view `V(B, Q)` alongside `sync_base`, `sync_pending_tx`,
 * `sync_stream`, `sync_bootstrap_stage`, and (when partial) `sync_membership` inside atomic local transactions.
 */
export type LocalStorageAdapter = {
  readonly plan: OrderedKVSchema
  initialize(): Promise<void>
  close?(): void
  setAuth(scope: string, binding: AuthBinding, state?: 'active' | 'revoked'): Promise<void>
  getScopeState(scope: string): Promise<LocalScopeState>
  getStreams(scope: string): Promise<readonly StoredStream[]>
  getPending(scope: string): Promise<readonly PendingTransaction[]>
  query(scope: string, query: Query): Promise<QueryResult>
  commitOptimistic(scope: string, input: LocalMutationInput): Promise<LocalCommitOutcome>
  rebase(scope: string, input: RebaseInput): Promise<LocalRebaseOutcome>
  /** Durably stage one snapshot page into `sync_bootstrap_stage` without exposing partial rows in `app_*`. */
  stageSnapshotPage(
    scope: string,
    stream: Stream,
    snapshotSeq: number,
    rows: readonly SnapshotRecord[],
    pageCursor?: string,
  ): Promise<void>
  /** Atomically activate a staged stream at consistent cut `throughSeq`, applying catch-up deltas and rebasing pending writes. */
  activateStagedStream(
    scope: string,
    streamId: string,
    throughSeq: number,
    catchupDeltas?: readonly TaggedStreamEvent[],
  ): Promise<LocalRebaseOutcome>
  /** Convenience single-shot atomic snapshot install + rebase (for complete snapshots already in memory). */
  installSnapshot(scope: string, input: SnapshotInstallInput): Promise<LocalRebaseOutcome>
  /** Unsubscribe from `streamId`, evicting unowned records while respecting pending pinning. */
  unsubscribeStream(scope: string, streamId: string): Promise<void>
  /** Return a {@link DatabaseDriver} scoped to `scope` for use with `createDatabase(schema, driver)`. */
  driver(scope: string): DatabaseDriver
}
