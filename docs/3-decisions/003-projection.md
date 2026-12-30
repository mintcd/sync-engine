# ADR003 - Storing application data and sync artifacts

* **Status:** Proposed
* **Date:** 2026-12-30

## Context

The [formal model](../2-architecture/1-formal-model.md) defines a valid instance and what a projection must preserve. The [synchronization model](../2-architecture/2-sync-model.md) defines how offline replicas converge via a linearized authoritative remote log, precondition-guarded mutations, optimistic local rebase, and stream-defined partial views. The [offline and sync requirements](../1-requirements/srs.md) require storing application records together with the synchronization metadata needed for crash recovery, optimistic concurrency control, rebase, stream coverage, and compaction.

Because the remote store and local replicas play distinct roles in the synchronization model, they require different co-located sync artifacts:

- The **authoritative remote store** maintains complete scope state, linearized commit history, `before`/`after` delta transitions for stream catch-up, retry receipts, and compaction horizons.
- A **local replica** materializes the optimistic view $V(B, Q)$ for fast local queries, queues pending guarded transactions, retains confirmed base shadows for rollback/rebase, and tracks active stream coverage (plus per-record stream membership when partial).

## Decisions

### Parameterize projection by storage model, role, and coverage

The projection takes the [declared entities, properties and constraints](./002-configuration.md) and produces a serializable schema along three orthogonal axes:

1. **Storage model:** SQL (`projectSQL`, initial adapter Cloudflare D1) or ordered key-value (`projectOrderedKV`, initial adapter IndexedDB).
2. **Role:** `remote` (authoritative store), `local` (optimistic client replica), or `none` (application-only database).
3. **Coverage (`replica`):** `complete` or `partial`. Authoritative `remote` stores are always `complete` (enforced both at compile time in TypeScript and at runtime).

Both application data and engine-managed sync artifacts live in the **same database** so a single local ACID transaction commits data changes atomically with their sync state.

| Projection | Output | Initial adapter |
| --- | --- | --- |
| SQL | Named tables with primary and alternate keys, typed columns, indexes and constraints | Cloudflare D1 |
| Ordered key-value | Named stores with ordered key components, typed value properties, explicit index stores and constraints | IndexedDB |

Each database holds a replica of one or more datasets. A `scope` identifies one isolated dataset. A `replica` identifies a client copy participating in sync. We propose one local database per account and remote endpoint so a change of account switches local data, pending queue, and stream state together.

Use distinct physical namespaces for application objects (`app_`) and engine objects (`sync_`). The projection maintains a mapping from declared names (`entity`, `arrow`) to physical names, resolving reserved names (`scope`, `id`, and `_rev` when synced) and case-folding collisions deterministically. Engine records and engine-managed fields (`arrow === undefined`) stay outside the application's entity graph and are stripped when decoding back to a logical instance.

### Generate a role-aware layout for an adapter

The [projection functions](../../src/core/projection.ts) return plain, JSON- and `structuredClone`-safe descriptions carrying `{ kind, role, replica }` so adapters can reject mismatched plans before opening a database.

```ts
import { projectSQL, projectOrderedKV, syncArtifacts } from 'sync-engine/projection'

const remoteD1 = projectSQL(schema, { role: 'remote' })
const localIDB = projectOrderedKV(schema, { role: 'local', replica: 'partial' })
const appOnly  = projectSQL(schema, { role: 'none' })
```

`syncArtifacts` exposes the role-specific [sync artifact declarations](../../src/core/sync-schema.ts) as plain `Relation[]` data. Callers may override `artifacts` for custom protocols or tests, or use `role: 'none'` for an unsynced database (`artifacts: []` and no `_rev` field).

In a partial replica, `whenAvailable` marks application references whose targets may lie outside local coverage, realizing the Kleene $K_3$ semantics in [2-sync-model.md](../2-architecture/2-sync-model.md). Sync artifact references remain strict (`deferredForeignKey` or `lookup`).

### Application tables and stores

Create one table or store per entity. Its primary key is `(scope, id)`. When `role !== 'none'`, the projection injects one engine-managed integer field `_rev` recording the record's confirmed authoritative sequence (`minimum: 1` on `remote`; `minimum: 0` on `local`, where `0` denotes an unconfirmed local insert). Its remaining required properties correspond to the entity's declared outgoing arrows.

| Entity | Key components, in order | Engine field (when synced) | Required application properties | Reference constraints |
| --- | --- | --- | --- | --- |
| `Employee` | `scope, id` | `_rev: Int` | `manager: UUID`, `worksIn: UUID`, `salary: Int` | `manager` targets Employee; `worksIn` targets Department |
| `Department` | `scope, id` | `_rev: Int` | `secretary: UUID`, `departmentName: String` | `secretary` targets Employee |

Keeping `_rev` inline on `app_*` makes 1-to-1 record-version lifecycle structural (deleting a row deletes its `_rev`), halves D1 row reads/writes during snapshot pagination, and checks `exists(A, k, rev)` and `fieldEquals(A, k, f, x)` in one lookup. Tentative local version tokens (`pendingTxId`) live on `sync_base` (only for dirty keys), so `app_*` has the same shape on remote and local databases.

**SQL.** Use composite primary key `(scope, id)` and non-null columns for `_rev` and every property. On complete replicas, generate composite deferred foreign keys such as `(scope, worksIn)` referencing `app_Department(scope, id)`.

| scope | id | _rev | manager | worksIn | salary |
| --- | --- | ---: | --- | --- | ---: |
| acme | ada | 1 | ada | sales | 100 |
| acme | sam | 1 | ada | sales | 70 |

**Ordered key-value.** Use a separate store `app_Employee` with ordered key `[scope, id]` and store `_rev` and declared properties in the value:

```text
["acme", "ada"] → { _rev: 1, manager: "ada", worksIn: "sales", salary: 100 }
["acme", "sam"] → { _rev: 1, manager: "ada", worksIn: "sales", salary: 70 }
```

### Value encodings

| Logical value | SQL with D1 | Ordered KV with IndexedDB |
| --- | --- | --- |
| UUID | Canonical lowercase UUID text | The same text |
| `Bool` | Integer constrained to 0 or 1 | Boolean |
| `Int` | Integer (JavaScript safe integer range) | Integer-valued number |
| `String` | Text | String |
| `Blob` | Binary column | Byte array |

Both adapters must recover the same logical values on read, including booleans and byte sequences. The D1 adapter accounts for [binding conversions](https://developers.cloudflare.com/d1/worker-api/#type-conversion).

### Remote sync artifacts (`role: 'remote'`)

Each entry denotes a SQL table or ordered KV store co-located with the authoritative snapshot $I_n$.

| Name | Key components, in order | Properties | Purpose and constraints |
| --- | --- | --- | --- |
| `sync_state` | `scope` | `lastSeq`, `minRetainedSeq` | Head authoritative sequence $n$ and change-log compaction horizon $H_{\mathrm{log}}$ (`seq <= minRetainedSeq` may be pruned). |
| `sync_auth` | `scope, replica` | `issuer`, `subject`, `state`, `minRetainedOriginSeq` | Bind replica to an authenticated account (`active` \| `revoked`) and record per-replica retry horizon $H_{\mathrm{tx}}(\mathrm{origin})$. |
| `sync_log` | `scope, seq` | `origin`, `originSeq`, `txId`, `digest` | Linearized commit order and compact retry receipts. Unique index `sync_by_tx(scope, origin, txId)`; `digest` detects `txId` reuse even after `sync_change` compaction. |
| `sync_change` | `scope, seq, position` | `entity`, `id`, `kind`, `beforePayload?`, `afterPayload?` | Ordered materialized transitions belonging to `sync_log(scope, seq)`. `kind` is `insert`, `update`, or `delete`. `beforePayload` is present iff `kind` is `update` or `delete`; `afterPayload` is present iff `kind` is `insert` or `update`. |

Storing both `beforePayload` and `afterPayload` lets stream catch-up over $(s, s']$ distinguish a record **leaving** a filtered stream (`leave`, e.g., moving `sales → engineering`) from a record that was never in the stream, and separates global deletions (`delete`, no `afterPayload`) from updates. `sync_change` rows at or below `minRetainedSeq` can be pruned independently while retaining compact `sync_log` retry receipts down to each replica's `minRetainedOriginSeq`.

### Local sync artifacts (`role: 'local'`)

Each entry denotes an ordered KV store or SQL table co-located with the local optimistic view $V(B, Q)$.

| Name | Key components, in order | Properties | Purpose and constraints |
| --- | --- | --- | --- |
| `sync_state` | `scope` | `replica`, `lastOriginSeq`, `confirmedSeq`, `acknowledgedOriginSeq` | Replica UUID, monotonic local `originSeq` counter, consistent-cut server watermark $s$, and highest settled `originSeq`. |
| `sync_auth` | `scope, replica` | `issuer`, `subject`, `state` | Local account binding (`active` \| `revoked`) tying pending work to the authenticated account. |
| `sync_pending_tx` | `scope, originSeq` | `txId`, `digest`, `guards`, `effects` | FIFO pending queue $Q$ of guarded transactions (`insert`/`patch`/`delete` + guards). Unique index `sync_pending_by_tx(scope, txId)`. |
| `sync_base` | `scope, entity, id` | `state`, `rev`, `payload?`, `pendingTxId` | Confirmed base shadow $B$ for keys currently dirty in $Q$, plus latest `pendingTxId`. `state` is `present` or `absent`; `payload` is present iff `state = 'present'`. Empty when $Q = \emptyset$. |
| `sync_stream` | `scope, stream` | `definition`, `coverageMode`, `status`, `snapshotSeq`, `pageCursor?` | Persisted stream definitions (`fullEntity` \| `point` \| `predicate`), lifecycle (`bootstrapping` \| `active`), consistent-cut sequence, and resumable pagination cursor. |
| `sync_bootstrap_stage` | `scope, stream, entity, id` | `rev`, `payload` | Crash-safe staging for multi-page snapshot downloads prior to atomic cut activation. References `sync_stream(scope, stream)`. |
| `sync_membership` *(partial only)* | `scope, entity, id, stream` | *(key-only)* | Tracks which active streams own each cached record so `leave` and stream unsubscribe evict a record only when its last stream releases it. References `sync_stream(scope, stream)`; index `sync_by_stream(scope, stream)`. |

For example, while offline, replica `phone` raises Sam's salary from 70 to 80 at `originSeq = 42` (`txId = t7`). Locally, `app_Employee[acme, sam]` updates optimistically while `sync_pending_tx` and `sync_base` commit in the same transaction:

```text
sync_pending_tx [acme, 42]            → { txId: t7, digest: h7,
                                          guards: [fieldEquals(Employee, sam, salary, 70)],
                                          effects: [patch(Employee, sam, { salary: 80 })] }
sync_base       [acme, Employee, sam] → { state: present, rev: 1, pendingTxId: t7,
                                          payload: { manager: ada, worksIn: sales, salary: 70 } }
```

When pushed, the authoritative remote store validates the guard and schema constraints, updates `app_Employee[acme, sam]` with `_rev: 117`, and commits:

```text
sync_log    [acme, 117]    → { origin: phone, originSeq: 42, txId: t7, digest: h7 }
sync_change [acme, 117, 0] → { entity: Employee, id: sam, kind: update,
                               beforePayload: { manager: ada, worksIn: sales, salary: 70 },
                               afterPayload:  { manager: ada, worksIn: sales, salary: 80 } }
```

When `phone` pulls through sequence 117, it updates `app_Employee[acme, sam]._rev` to 117, removes `[acme, 42]` from `sync_pending_tx`, removes `[acme, Employee, sam]` from `sync_base`, and advances `confirmedSeq` and `acknowledgedOriginSeq`.

### Enforce sync constraints in each model

| Invariant | SQL | Ordered key-value |
| --- | --- | --- |
| A transaction is recorded once per scope | Unique index `sync_by_tx(scope, origin, txId)` (remote) or `sync_pending_by_tx(scope, txId)` (local) | Explicit unique lookup store mapping indexed fields to remaining primary-key fields (`seq` or `originSeq`) |
| Child rows belong to an existing parent (`sync_change → sync_log`, `sync_bootstrap_stage / sync_membership → sync_stream`) | Composite deferred foreign key | Transaction-time lookup against the parent store |
| Conditional payloads match their tag (`beforePayload`, `afterPayload`, `sync_base.payload`) | `CHECK` constraint enforcing `presentIff` (`IS NOT NULL` iff tag ∈ `values`) | Validate allowed forms before writing |
| Stream members can be enumerated on unsubscribe (`sync_by_stream`) | Secondary index on `sync_membership(scope, stream)` | Companion index store keyed by `[scope, stream, entity, id]` |
| Snapshots, watermarks, and queues never tear | Commit affected `app_*` and `sync_*` tables in one atomic batch/transaction | Include all affected `app_*` and `sync_*` stores in one read-write transaction |

Explicit lookup stores work even when an index includes key fields such as `scope` that are not stored inside the IndexedDB value ([IndexedDB derives secondary index keys from the stored value](https://www.w3.org/TR/IndexedDB-3/#index-construct)). The adapter must keep companion index stores consistent with their primary store in the same transaction.

### Authentication and account isolation

The application authenticates the user. The remote store records the verified issuer, subject, replica binding, and `minRetainedOriginSeq` in `sync_auth`. The device keeps its own binding so pending work stays associated with the account that created it. On an account change, the engine closes the previous account's database and pauses its pending work. A new account gets a fresh replica identifier.

The server checks the current identity and permissions on every sync request, including retries. A local binding cannot grant remote access. Revocation blocks further sync for that binding. Keep passwords, session cookies, access tokens and refresh tokens out of these tables, stores and payloads, following OWASP guidance on [browser storage](https://cheatsheetseries.owasp.org/cheatsheets/HTML5_Security_Cheat_Sheet.html#indexeddb) and [request authorization](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html#validate-the-permissions-on-every-request).

### Commit, rebase, and bootstrap rules

1. **Local optimistic commit.** Evaluate guards and schema constraints under Kleene $K_3$ semantics. Commit optimistic changes to `app_*`, allocate `lastOriginSeq`, append `sync_pending_tx`, and save pre-pending snapshots (plus `pendingTxId`) in `sync_base` atomically. A definite violation ($\mathbf{F}$) leaves all stores unchanged.
2. **Authoritative remote commit.** Verify permissions, check `sync_by_tx` and `sync_auth.minRetainedOriginSeq`, evaluate guards against `app_*` (including `_rev`), apply effects, and check all global schema invariants. Commit `app_*` (with `_rev = seq`), `sync_state.lastSeq`, `sync_log`, and `sync_change` atomically.
3. **Pull and rebase.** Apply stream deltas `(confirmedSeq, s']` to the confirmed base (`sync_base` for dirty keys, `app_*` otherwise), prune settled entries from `sync_pending_tx`, restore `sync_base` where needed, replay surviving guarded transactions onto the new base, and advance `confirmedSeq` and `acknowledgedOriginSeq` in one local transaction.
4. **Snapshot bootstrap and fallback.** When a stream starts at `0` or falls below `minRetainedSeq`, download paginated rows + `_rev` into `sync_bootstrap_stage` alongside catch-up deltas to a consistent cut $s'$, then swap staged rows into `app_*`, `sync_stream`, `sync_membership` (if partial), and `sync_state.confirmedSeq` atomically while rebasing any non-empty `sync_pending_tx`.
5. **Partial cache eviction.** Eviction unsubscribes a stream in `sync_stream`, detaches its entries in `sync_membership`, and deletes records only when no other active stream holds them and `sync_base` / `sync_pending_tx` do not pin them. Eviction never appends a deletion.

For cyclic references, D1 can [defer foreign key checks](https://developers.cloudflare.com/d1/sql-api/foreign-keys/) and run writes and failing validation statements in one [atomic batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch). IndexedDB includes all affected application and sync stores in one [read-write transaction](https://www.w3.org/TR/IndexedDB-3/#transaction-construct). Atomicity is local to each database; offloaded `Type.Blob` payloads in R2 or OPFS live outside this transaction boundary via content-addressed hashes as defined in [2-sync-model.md](../2-architecture/2-sync-model.md).

## Options considered

| Decision | Chosen option | Alternative considered | Trade-off |
| --- | --- | --- | --- |
| **Record versions (`_rev`)** | Inline reserved `_rev` on `app_*` (+ `pendingTxId` on `sync_base`) | Separate `sync_version(scope, entity, id)` table | Inline `_rev` halves D1 row reads/writes and IndexedDB lookups and makes orphaned versions impossible, at the cost of reserving `_rev` on synced `app_*` relations. |
| **Sync artifact layout** | Role-specific remote vs. local schemas (`syncArtifacts`) | One shared `sync_log`/`sync_change` layout for both | Splitting roles matches the server-authoritative rebase model, avoids unbounded local history growth, and keeps partial-only `sync_membership` out of remote and complete stores. |
| **Co-location** | Dedicated `sync_*` tables/stores in the same database as `app_*` | Separate database for sync state | Same-database storage guarantees atomic crash recovery without a cross-database recovery protocol. |

## Consequences

- **Positive:** Adapters receive a self-describing, role-validated plan (`{ kind, role, replica }`), illegal combinations such as partial remote stores are rejected at compile time and runtime, and local storage overhead stays bounded by cached records plus pending edits rather than unbounded write history.
- **Trade-offs:** Remote `sync_change` stores both `beforePayload` and `afterPayload` above `minRetainedSeq` (roughly doubling retained log payload bytes before compaction) in exchange for exact stream `leave` detection on local-predicate streams without per-stream server materialization.
- **Follow-up:** The pure query/stream evaluator ([ADR004](./004-query-and-streams.md)), guarded transactions and rebase ([ADR005](./005-mutations-and-rebase.md)), and unified `QueryBuilder` ([ADR006](./006-query-builder.md)) build on this layout; the concrete storage adapter interface, wire protocol, and credential lifecycle remain separate implementation steps.
