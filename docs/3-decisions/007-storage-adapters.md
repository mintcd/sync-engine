# ADR007 - Storage adapter contracts for Cloudflare D1 and IndexedDB

* **Status:** Proposed
* **Date:** 2026-12-30

## Context

[ADR003](./003-projection.md) produces role-specific, serializable storage plans (`SQLSchema` for `role: 'remote'`, `OrderedKVSchema` for `role: 'local'`), and [ADR004](./004-query-and-streams.md)–[ADR006](./006-query-builder.md) define the pure query/stream, guarded-mutation/rebase, and unified `Database<S>` query-builder layers.

We now need concrete persistence adapters for the two initial storage targets—**Cloudflare D1** (authoritative remote SQL) and **IndexedDB** (optimistic local Ordered KV)—under explicit storage contracts that guarantee:

1. Both adapters expose the exact same `DatabaseDriver` so `createDatabase(schema, adapter.driver(scope))` provides one fluent `database.from(...)` surface everywhere.
2. All writes, constraint checks, log appends, and cursor/base-shadow updates are atomic within each database's native transaction model (`D1Database.batch()` for D1; single `IDBTransaction` without non-IDB microtasks for IndexedDB).
3. Multi-page snapshots from D1 into IndexedDB achieve consistent cuts without holding open SQLite locks across HTTP requests.

## Decisions

### Separate `RemoteStorageAdapter` and `LocalStorageAdapter` contracts

Define two role-specific interfaces in [src/storage/types.ts](../../src/storage/types.ts), both exposing `initialize()` and `driver(scope): DatabaseDriver`:

- **`RemoteStorageAdapter`** (authoritative store):
  - `plan: SQLSchema` (always `role: 'remote'`, `replica: 'complete'`)
  - `registerReplica`, `revokeReplica`, `getReplicaAuth`, `getScopeState`
  - `query(scope, query)`
  - `commitBatch(scope, transactions)` — executes the 6-step authoritative transition atomically per transaction
  - `pullDeltas(scope, streams, afterSeq)` — streams `upsert`/`delete`/`leave` events or `{ resyncRequired: true }` when `afterSeq < minRetainedSeq`
  - `snapshotPage(scope, stream, options?)` — returns `{ snapshotSeq, rows, next? }` in key order for multi-page bootstrap
  - `compact(scope, throughSeq, pruneOriginHorizons?)` — advances `minRetainedSeq` and `sync_auth.minRetainedOriginSeq` atomically
- **`LocalStorageAdapter`** (optimistic replica):
  - `plan: OrderedKVSchema` (`role: 'local'`, `replica: 'complete' | 'partial'`)
  - `getScopeState`, `getStreams`, `getPending`, `query(scope, query)`
  - `commitOptimistic(scope, input)` — validates under Kleene $K_3$, updates `app_*`, `sync_base`, `sync_pending_tx`, and `sync_pending_by_tx` in one transaction
  - `rebase(scope, input)` — restores confirmed base from `sync_base`, applies stream deltas, prunes settled work, replays surviving pending writes, and sweeps unowned non-pinned keys
  - `stageSnapshotPage(...)` + `activateStagedStream(...)` — crash-resumable multi-page bootstrap through `sync_bootstrap_stage` aligned to a consistent cut
  - `installSnapshot(scope, input)` — single-shot snapshot activation + rebase
  - `unsubscribeStream(scope, streamId)` — ref-counted eviction respecting pending pinning

### Use a versioned binary codec for `Blob` payloads (`src/storage/codec.ts`)

Store `beforePayload`, `afterPayload`, `guards`, `effects`, `sync_base.payload`, `sync_stream.definition`, and `sync_bootstrap_stage.payload` using a small, deterministic, versioned binary codec (`0x01` header) that losslessly round-trips `boolean`, safe-integer `number`, UTF-8 `string`, `Uint8Array`, arrays, and plain objects across SQLite `BLOB` and IndexedDB structured-clone values.

### Serialize D1 commits via `D1Database.batch()` + `lastSeq` CAS fence

Cloudflare D1 executes atomic multi-statement transactions via `db.batch([...])` rather than interactive multi-roundtrip `BEGIN`/`COMMIT` sessions:

1. `compileD1(schema)` compiles `projectSQL(schema, { role: 'remote' })` directly into `CREATE TABLE` / `CREATE INDEX` DDL (including `DEFERRABLE INITIALLY DEFERRED` composite foreign keys and SQL `CHECK` constraints for `oneOf`, `presentIff`, `Bool`, and `Int` bounds), plus the `__sync_check__` helper table and compiled SQL path-constraint violation queries (`equal`, `lessThanOrEqual`).
2. `D1RemoteStorage.commitBatch()` pre-reads scope state, receipts, and referenced rows, validates auth/idempotency/guards/effects, and commits all writes (`app_*` with `_rev = nextSeq`, `sync_state`, `sync_log`, `sync_change`) together with a **`lastSeq` compare-and-swap check** and **all SQL constraint checks** inside a single `db.batch([...])`.
3. If a concurrent writer advances `lastSeq` between pre-read and batch execution, the CAS check trips `__sync_check__` (rolling back the batch cleanly) and the runtime retries from the pre-read phase up to a bounded retry limit.
4. `D1RemoteStorage` normalizes D1 binding conversions on read (`Bool` `0/1 → boolean`, `Blob` `number[] | ArrayBuffer | Uint8Array → Uint8Array`).

### Keep IndexedDB transactions strictly synchronous-continuation

`IndexedDBLocalStorage` consumes `projectOrderedKV(schema, { role: 'local', replica })`, creates one `IDBObjectStore` per projected store (including companion index stores `sync_pending_by_tx` and `sync_by_stream`) using out-of-line compound array keys (`[scope, id]`, `[scope, originSeq]`, etc.), and executes every read-write transition (`commitOptimistic`, `rebase`, `stageSnapshotPage`, `activateStagedStream`, `unsubscribeStream`) inside a single `IDBTransaction` without awaiting any non-IDB Promises (relying on our synchronous `sha256`, `codec`, and $K_3$ evaluator).

## Options Considered

* **Option 1: Role-specific adapters over `SQLSchema` / `OrderedKVSchema`, both exposing `DatabaseDriver` (Chosen)**
  * *Pros:* Adapters enforce their role's exact invariants, reuse `projectSQL`/`projectOrderedKV` directly with no duplicated schema logic, and still expose one uniform `database.from(...)` API.
  * *Cons:* Two adapter interfaces instead of one generic key-value interface.
* **Option 2: Interactive SQL transactions (`BEGIN` / `COMMIT`) on D1**
  * *Pros:* Simpler read-modify-write code on local SQLite.
  * *Cons:* Unsupported across separate `await` round-trips in Cloudflare D1 Workers; fails in production D1.
* **Option 3: JSON-encoded text payloads in `sync_*` tables**
  * *Pros:* Human-readable in SQL inspectors.
  * *Cons:* Requires base64 wrapping for `Type.Blob` (`Uint8Array`) values and does not match the `Blob` column encodings in [ADR003](./003-projection.md).

## Consequences

* **Positive:** Real Cloudflare D1 tests (via Miniflare) and IndexedDB tests verify the full storage + sync stack—cyclic deferred FKs, cross-record SQL constraint rollbacks, D1 blob/bool conversions, CAS serialization, crash-resumable multi-page bootstrap, rebase, and pending-pinned eviction.
* **Negative / Trade-offs:** High contention on a single `scope` in D1 can trigger CAS retries on `lastSeq`; per-scope partitioning (one scope per workspace/account) keeps contention low.
* **Follow-up Actions:** Implement `src/storage/` (D1 and IndexedDB adapters) with tests, then build the HTTP wire protocol and `SyncEngine` orchestrator in Milestone 4.
