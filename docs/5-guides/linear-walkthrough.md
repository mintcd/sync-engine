# A linear walkthrough of sync-engine

How does a cyclic schema declared in TypeScript turn into SQL migrations, framework-specific sync endpoints, a Cloudflare D1 authoritative remote store, an offline-first browser IndexedDB replica, and one typed `database.from(...)` API across every layer?

This guide traces one concrete schema linearly through the entire implemented pipeline-starting from the top-of-file type declarations in each module:

```mermaid
flowchart LR
    S["defineSchema()<br/>src/core/schema.ts"]
    A["applicationRelations()<br/>src/core/storage-schema.ts"]
    Y["syncArtifacts()<br/>src/core/sync-schema.ts"]
    P["projectSQL / projectOrderedKV<br/>src/core/projection.ts"]
    Q["Query / Stream / K3<br/>src/core/query.ts"]
    M["Guarded Tx / Rebase<br/>src/core/mutation.ts"]
    D["Database QueryBuilder<br/>src/core/database.ts"]
    ST["D1 & IndexedDB Adapters<br/>src/storage/"]
    NET["Endpoint + HttpSyncClient + SyncEngine<br/>src/server/ · src/client/ · src/core/engine.ts"]
    SW["Service Worker & Browser / React Hooks<br/>src/worker/ · src/client/browser.ts · src/react/"]
    CLI["Compiler & CLI<br/>src/compiler/ · src/cli/"]

    S --> A --> P --> ST
    Y --> P
    S --> Q --> M --> D --> ST --> NET --> SW
    P --> CLI
    NET --> CLI
    SW --> CLI
```

Every snippet below runs directly from the project root with Node.js 24 (`npm test` runs the full suite including real Miniflare D1, Service Worker, and React live-query tests). For the mathematical and architectural foundations, see the [formal data model](../2-architecture/1-formal-model.md), [synchronization model](../2-architecture/2-sync-model.md), and ADRs [001](../3-decisions/001-formal-model-specification.md)–[011](../3-decisions/011-live-queries-and-react.md).

## 1. The running example

Consider a small company with two entities that point to each other:

- **`Employee`** has a `manager` (`Employee`), a department `worksIn` (`Department`), and an integer `salary`.
- **`Department`** has a `secretary` (`Employee`) and a `departmentName` (`String`).

Suppose a valid snapshot in scope `acme` contains:

| Employee ID | Manager | Department | Salary |
| ----------- | ------- | ---------- | -----: |
| `ada`       | `ada`   | `sales`    |    100 |
| `sam`       | `ada`   | `sales`    |     70 |

The `sales` department names `sam` as its `secretary`. Three global rules govern every valid instance:

1. An employee and their manager work in the same department: `Employee.manager.worksIn = Employee.worksIn`.
2. A department's secretary works in that department: `Department.secretary.worksIn = Department`.
3. No employee earns more than their manager: `Employee.salary ≤ Employee.manager.salary`.

Notice two things that shape the entire engine: the graph is **cyclic** (`sam → sales → sam`), and rule 3 is **cross-record** (lowering `ada.salary` to `60` breaks `sam`'s constraint even when `sam`'s row never changes).

## 2. Stage 1 - Categorical schema and typed paths

Open [schema.ts](../../src/core/schema.ts) and read the top-level types first: `Definition`, `Path`, `Expression`, `Constraint`, and `Schema`.

`defineSchema(definition, constraints?)` takes all entities in one object so TypeScript can type-check forward references and cycles together:

```ts
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'

const company = defineSchema({
  Employee: {
    manager: 'Employee',
    worksIn: 'Department',
    salary: Type.Int,
  },
  Department: {
    secretary: 'Employee',
    departmentName: Type.String,
  },
}, ({ Employee, Department }) => [
  equal(Employee.manager.worksIn, Employee.worksIn),
  equal(Department.secretary.worksIn, Department),
  lessThanOrEqual(Employee.salary, Employee.manager.salary),
])
```

Follow what happens inside `defineSchema`:

1. **`snapshot(definition)`** validates that every arrow target is either a declared entity name (using `Object.hasOwn`, rejecting inherited properties like `'constructor'`) or one of the four primitive markers in `Type` (`Bool`, `Int`, `String`, `Blob`), then freezes the entity graph.
2. **`expression(from, to, arrows)`** wraps each entity root in a lazy `Proxy`. Accessing a property (such as `Employee.manager.worksIn`) looks up that arrow on the current target `to` and returns a new frozen `Expression` extending `arrows`. TypeScript's recursive `At<S, From, To>` type autocompletes valid arrows across cycles and rejects invalid paths.
3. **Owner scoping (`owner` symbol):** each `defineSchema` call allocates a fresh scope symbol so `equal()` and `lessThanOrEqual()` reject paths from different schemas, mismatched sources/targets, and non-`Int` orderings.
4. **Metadata access (`schemaInfo` and `schemaDef` symbols):** entity names stay free for the application, runtime stages read `schema[schemaInfo]`, and TypeScript builders recover the literal entity/arrow map `S` via the erased `schemaDef` carrier.

**Try it in PowerShell.** Print the frozen paths recorded on `company`:

```powershell
@'
import { defineSchema, equal, lessThanOrEqual, schemaInfo, Type } from '@mintcd/sync-engine/schema'

const company = defineSchema({
  Employee: { manager: 'Employee', worksIn: 'Department', salary: Type.Int },
  Department: { secretary: 'Employee', departmentName: Type.String },
}, ({ Employee, Department }) => [
  equal(Employee.manager.worksIn, Employee.worksIn),
  equal(Department.secretary.worksIn, Department),
  lessThanOrEqual(Employee.salary, Employee.manager.salary),
])

for (const c of company[schemaInfo].constraints) {
  const fmt = p => [p.from, ...p.arrows].join('.')
  console.log(`${c.kind}: ${fmt(c.left)}  vs  ${fmt(c.right)}`)
}
'@ | node --input-type=module
```

**Checkpoint:** [schema.test.ts](../../src/core/schema.test.ts).

## 3. Stage 2 - Lowering to storage-agnostic relations

Open [storage-schema.ts](../../src/core/storage-schema.ts) and read the top-of-file types: `SyncRole`, `ReplicaMode`, `Field`, `Index`, `Check`, `Reference`, and `Relation`.

`applicationRelations(schema, { role })` converts entities into storage-agnostic `Relation` descriptors:

1. **`physicalNames()`** allocates deterministic physical table (`app_<Entity>`) and column/property names independently of declaration order, resolving reserved names (`scope`, `id`, and `_rev` when synced) and case-folding collisions.
2. **Engine-managed fields vs. application arrows:** every entity gets composite primary key `[scope, id]`. When `role !== 'none'`, `_rev` is prepended (`minimum: 1` on `remote`, `minimum: 0` on `local` for unconfirmed inserts). Declared arrows retain `field.arrow`, whereas engine fields leave `arrow` undefined so decoders strip metadata cleanly.
3. **Scoped references and translated constraints:** entity arrows emit scoped `Reference` rules (`['scope', col] → app_<Target>`), and `equal`/`lessThanOrEqual` paths are translated into physical names while keeping empty identity paths (`arrows: []`).

## 4. Stage 3 - Role-specific sync artifacts

Open [sync-schema.ts](../../src/core/sync-schema.ts) and read `SyncArtifactOptions`, `remoteSyncSchema`, `localSyncSchema`, and `localPartialSyncSchema` ([ADR003](../3-decisions/003-projection.md)).

Because the remote store and local replicas hold different state alongside `app_*`, `syncArtifacts(options)` selects the minimal co-located artifact set for each role:

| Role & replica               | Artifacts emitted                                                                                | Responsibility inside `app_*`'s ACID boundary                                                                                                                                                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remote` *(always complete)* | `sync_state`, `sync_auth`, `sync_log`, `sync_change`                                             | Head sequence `lastSeq`, compaction horizons (`minRetainedSeq`, `minRetainedOriginSeq`), compact retry receipts (`originSeq`, `digest`, unique `sync_by_tx`), and `beforePayload`/`afterPayload` transitions for stream catch-up (`upsert`, `delete`, `leave`).                                       |
| `local`, `complete`          | `sync_state`, `sync_auth`, `sync_pending_tx`, `sync_base`, `sync_stream`, `sync_bootstrap_stage` | Consistent-cut watermark `confirmedSeq`, FIFO guarded pending queue (`sync_pending_tx` + unique `sync_pending_by_tx`), confirmed base shadow + `pendingTxId` for dirty keys (`sync_base`), active streams (`sync_stream`), and crash-resumable multi-page bootstrap staging (`sync_bootstrap_stage`). |
| `local`, `partial`           | All local artifacts **plus** `sync_membership`                                                   | Ref-counts which active streams own each cached record (index `sync_by_stream`) so `leave` and stream unsubscribe evict a record only when its last stream releases it.                                                                                                                               |

## 5. Stage 4 - Physical projection to SQL and Ordered KV

Open [projection.ts](../../src/core/projection.ts) and read `ProjectionOptions`, `ReferenceEnforcement`, `StorageConstraint`, `SQLTable`, `OrderedKVStore`, `SQLSchema`, and `OrderedKVSchema`.

`projectSQL(schema, options)` and `projectOrderedKV(schema, options)` share one validation pipeline in `layout()`:

- Rejects `{ role: 'remote', replica: 'partial' }` at both compile time and runtime.
- Enforces case-folded name uniqueness, required keys, valid `oneOf` / `presentIff` value sets, and positional reference key matching.
- Assigns reference enforcement: partial application references become `'whenAvailable'` (Kleene $K_3$), while complete and sync-artifact references remain strict (`'deferredForeignKey'` in SQL, `'lookup'` in Ordered KV).
- Materializes every secondary index in `projectOrderedKV` as an explicit companion store (`indexOf: parentName`, such as `sync_pending_by_tx` and `sync_by_stream`).

**Checkpoint:** [projection.test.ts](../../src/core/projection.test.ts).

## 6. Stage 5 - Streams, query containment, and Kleene $K_3$ evaluation

Open [query.ts](../../src/core/query.ts) ([ADR004](../3-decisions/004-query-and-streams.md)) and read `Value`, `RecordData`, `TruthValue`, `Knowledge`, `FieldPredicate`, `Stream`, `StreamEvent`, `Query`, `InstanceView`, `PathResult`, and `ValidationResult`.

Built over the storage-agnostic `InstanceView` interface (with `MemoryInstance` as reference implementation):

- **Three-valued open-world lookup (`Knowledge`):** distinguishes `'present'`, `'absent'` (complete replica, tombstone, or covered miss), and `'unknown'` (outside coverage).
- **Stream deltas (`streamTransition`):** computes `'upsert'`, `'delete'`, `'leave'`, or `undefined` from any `before`/`after` record pair.
- **Sound query containment (`isQueryCovered`):** proves whether active streams cover a query's entire result domain so `executeQuery()` accurately reports `{ complete: boolean }`.
- **Kleene $K_3$ constraint evaluation (`evaluatePath`, `evaluateConstraints`):** evaluates record shapes, referential totality, `equal`, and `lessThanOrEqual`; `'false'` rejects locally, `'unknown'` admits optimistically pending server validation, and complete instances always resolve strictly to `'true'` or `'false'`.

**Checkpoint:** [query.test.ts](../../src/core/query.test.ts).

## 7. Stage 6 - Precondition-guarded transactions, digests, and rebase

Open [mutation.ts](../../src/core/mutation.ts) ([ADR005](../3-decisions/005-mutations-and-rebase.md)) and read `VersionToken`, `Guard`, `Effect`, `PendingTransaction`, `MaterializedChange`, `RejectionReason`, `PushOutcome`, `ConflictEvent`, `RemoteState`, `BaseShadow`, and `LocalReplicaState`.

- **Immutable transactions & pure synchronous `sha256`:** canonical, key-order-independent SHA-256 digests over `(guards, effects)` stay immutable across split pushes and retries (preventing false `txIdReuse` on chained `pending(origin, txId)` writes) and run synchronously inside IndexedDB transactions.
- **Authoritative remote commit (`commitAuthoritativeBatch`):** executes the 6-step server transition-deduplication & `txIdReuse`, per-replica retry horizon (`minRetainedOriginSeq`), guard checks (resolving `pending` tokens from batch or `sync_log` receipts), net materialized `before`/`after` changes, global constraint validation, and atomic commit with `_rev = seq`.
- **Local optimistic commit, rebase, snapshot fallback, and eviction (`commitLocalOptimistic`, `rebase`, `installSnapshot`, `unsubscribeStream`):** reconstructs confirmed base $B$ from `baseShadows`, applies stream deltas, prunes settled work, replays surviving pending writes onto $B'$, emits structured `ConflictEvent`s, and respects pending pinning on stream eviction.

**Checkpoint:** [mutation.test.ts](../../src/core/mutation.test.ts).

## 8. Stage 7 - Unified typed `Database` QueryBuilder

Open [database.ts](../../src/core/database.ts) ([ADR006](../3-decisions/006-query-builder.md)) and read `EntityRecord`, `EntityPatch`, `TypedQueryResult`, `WriteOperation`, `WriteResult`, `DatabaseDriver`, `QueryBuilder`, and `Database`.

One fluent surface-`database.from(entity).[select/insert/update/delete](...).where(...)`-works identically across application code (`SyncEngine.database`), local storage (`IndexedDBLocalStorage.driver(scope)`), remote storage (`D1RemoteStorage.driver(scope)`), and pure AST building (`createQueryBuilder(schema)`):

- Entity names, arrow types, and integer-only ordering operators (`<`, `<=`, `>`, `>=`) are inferred directly from `Schema<S>`.
- Primary keys stay separate from arrows via `.insert(id, values)` and `.whereId(id)`.
- `update()` and `delete()` cannot execute until targeted via `.whereId()`, `.where()`, or `.all()`.
- Cyclic multi-entity writes commit atomically inside `database.transaction(tx => { ... })`.

**Checkpoint:** [database.test.ts](../../src/core/database.test.ts).

## 9. Stage 8 - Persistent storage adapters (Cloudflare D1 and IndexedDB)

Open [storage/types.ts](../../src/storage/types.ts) and [storage/codec.ts](../../src/storage/codec.ts) ([ADR007](../3-decisions/007-storage-adapters.md)) to see the shared binary payload codec (`encodePayload` / `decodePayload`) and the two role contracts: `RemoteStorageAdapter` and `LocalStorageAdapter`.

- **Cloudflare D1 (`remote`) - [d1/compiler.ts](../../src/storage/d1/compiler.ts) & [d1/runtime.ts](../../src/storage/d1/runtime.ts):**
  - `compileD1(schema)` compiles `projectSQL(schema, { role: 'remote' })` into `CREATE TABLE`/`CREATE INDEX` DDL with `DEFERRABLE INITIALLY DEFERRED` composite foreign keys, SQL `CHECK` constraints (`oneOf`, `presentIff`, `Bool`, `Int` bounds), `__sync_check__`, and compiled SQL join checks for every `equal` and `lessThanOrEqual` constraint.
  - `D1RemoteStorage` executes each commit inside one atomic `D1Database.batch()` guarded by a `lastSeq` CAS fence, normalizes D1 `Bool`/`Blob` binding conversions, serves `pullDeltas` and paginated `snapshotPage`, and supports `compact()`.
- **IndexedDB (`local`) - [indexeddb/runtime.ts](../../src/storage/indexeddb/runtime.ts):**
  - `IndexedDBLocalStorage` consumes `projectOrderedKV(schema, { role: 'local', replica })`, creates every application, sync, and companion lookup store (`sync_pending_by_tx`, `sync_by_stream`) with out-of-line compound array keys (`[scope, id]`, etc.), and runs every transition inside a single synchronous-continuation `IDBTransaction`-including crash-resumable multi-page staging (`stageSnapshotPage` → `activateStagedStream`).

**Checkpoints:** [d1/runtime.test.ts](../../src/storage/d1/runtime.test.ts) (runs against real Miniflare D1) and [indexeddb/runtime.test.ts](../../src/storage/indexeddb/runtime.test.ts) (includes a full end-to-end real D1 ↔ IndexedDB partial sync test using [testing/idb.ts](../../src/testing/idb.ts)).

## 10. Stage 9 - Wire protocol, `SyncEngine`, and framework compiler

Read [ADR008](../3-decisions/008-wire-protocol-and-engine.md) for the boundary between framework-agnostic runtime modules and framework-aware code generation:

- **[server/endpoint.ts](../../src/server/endpoint.ts):** `handleSyncRequest(request, storage, authorize, env, options)` serves `query`, `push`, `pull`, and `snapshot` over standard Web Fetch (`Request → Response`) with binary codec framing (`application/vnd.sync-engine+bin`), 1 MiB body limit, and fail-closed `authorize === true` enforcement.
- **[client/remote.ts](../../src/client/remote.ts):** `HttpSyncClient` (over injectable `fetch` + per-request headers) and `DirectSyncTransport` implement `SyncTransport`.
- **[core/config.ts](../../src/core/config.ts):** `defineSyncConfig({ schema, framework, binding, endpoint, dbName, replica })` declares one pure `sync.config.ts` consumed by the CLI, browser preset, and `vinext` React hooks without pulling React or browser globals into Node/Worker builds ([ADR011](../3-decisions/011-live-queries-and-react.md)).
- **[core/engine.ts](../../src/core/engine.ts):** `createSyncEngine({ schema, scope, local, remote, locks?, channel?, serviceWorker? })` returns `{ database, watch, initialize, status, subscribe, unsubscribe, sync, onConflict, onStatusChange, onUpdate, close }` with single-flight coalesced sync, entity-level invalidation (`changedEntities`), deduplicated reactive live queries (`watch()`, structural row equality, generation fencing, and automatic partial-stream subscription), Web Locks serialization, `BroadcastChannel` UC002 refresh notifications, and compaction snapshot recovery.
- **[client/browser.ts](../../src/client/browser.ts) & [react/index.ts](../../src/react/index.ts):** `createBrowserSyncEngine` and the ref-counted `BrowserEngineRegistry` wire account-isolated IndexedDB (`dbName:account`), `HttpSyncClient`, `BroadcastChannel`, `navigator.locks`, `ServiceWorkerBridge`, and `online`/`visibilitychange` reconnects; `sync-engine/react` exposes SSR-safe `createTypedSyncHooks(syncConfig)` (`<SyncProvider>`, `useSyncEngine`, `useLiveQuery`, `useDatabase`, `useSyncStatus` - isolating status updates from query/database components and registering `/sync-sw.js` automatically) plus standalone `useSyncEngine` and `useLiveQuery` built on `useSyncExternalStore` and `canonicalQueryKey`.
- **[worker/index.ts](../../src/worker/index.ts):** `attachSyncWorker(self, options)` ([ADR010](../3-decisions/010-service-worker.md)) runs background sync inside a browser Service Worker on `message` (`sync-engine:sync`) and Chromium Background Sync `sync` (`sync-engine:<scope>`) events over shared IndexedDB-holding the same per-scope Web Lock, broadcasting updates to open tabs via `BroadcastChannel`, defaulting to same-origin `HttpOnly` cookies (`credentials: 'same-origin'`), and never hijacking static-asset `fetch` caching.
- **[compiler/index.ts](../../src/compiler/index.ts):** `generateD1Migration(schema)` outputs SQL DDL, `generateEndpoint(schema, options)` emits thin server wrappers (`'cloudflare-worker'` or `'vinext'`), `generateServiceWorker(schema, options)` emits a thin, browser-bundleable Service Worker calling `attachSyncWorker(self, ...)`, and `generateClientHooks(options)` emits a `'use client'` module (`lib/sync.ts`) binding `<SyncProvider>` and typed hooks once to `sync.config.ts`.

**Checkpoints:** [engine.test.ts](../../src/core/engine.test.ts), [worker/index.test.ts](../../src/worker/index.test.ts), [react/hooks.test.ts](../../src/react/hooks.test.ts) (verifies `engine.watch()` live queries, account-isolated registry, SSR safety, `<SyncProvider>` re-render isolation & SW registration, dynamic filter/account switching, and browser `esbuild` bundling), and [compiler/endpoint.test.ts](../../src/compiler/endpoint.test.ts).

## 11. Stage 10 - Developer CLI (`src/cli/`)

Open [src/cli/index.ts](../../src/cli/index.ts) and [src/cli/bin.ts](../../src/cli/bin.ts) ([ADR009](../3-decisions/009-cli.md), [ADR010](../3-decisions/010-service-worker.md), [ADR011](../3-decisions/011-live-queries-and-react.md)). Kept outside runtime-agnostic `src/core/`, the CLI loads `./sync.config.ts` directly on Node.js 24:

```powershell
# Inspect available commands and flags
node ./src/cli/bin.ts --help

# Validate a schema across SQL remote, Ordered KV complete/partial, and D1 checks
npx sync-engine validate --schema ./sync.config.ts

# Generate initial.sql, server endpoint, Service Worker, typed client hooks (lib/sync.ts for vinext), and fail-closed authorize.ts stub
npx sync-engine init --schema ./sync.config.ts --framework vinext --binding DB

# Emit a single artifact (sql, endpoint, sw, or client) to stdout or --out
npx sync-engine generate sql --schema ./sync.config.ts --out initial.sql
npx sync-engine generate endpoint --schema ./sync.config.ts --framework cloudflare-worker --out worker.ts
npx sync-engine generate sw --schema ./sync.config.ts --framework vinext --out app/sync-sw.ts
npx sync-engine generate client --schema ./sync.config.ts --out lib/sync.ts
```

**Checkpoint:** [cli/index.test.ts](../../src/cli/index.test.ts). Run the full suite and type check from the project root:

```powershell
npm test
npm run typecheck
```

## Find the right place for a change

| If you want to change…                                                                                  | Start here                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema syntax, path typing, or constraint predicates                                                    | [schema.ts](../../src/core/schema.ts) and [schema.test.ts](../../src/core/schema.test.ts)                                                                                                                                        |
| Logical `Relation` types, reserved names, or `_rev` lowering                                            | [storage-schema.ts](../../src/core/storage-schema.ts)                                                                                                                                                                            |
| Which sync tables/stores exist for `remote`, `local`, or `partial`                                      | [sync-schema.ts](../../src/core/sync-schema.ts)                                                                                                                                                                                  |
| SQL / Ordered KV encodings, index-store lowering, or validation rules                                   | [projection.ts](../../src/core/projection.ts) and [projection.test.ts](../../src/core/projection.test.ts)                                                                                                                        |
| Streams, query containment, or Kleene $K_3$ path/constraint evaluation                                  | [query.ts](../../src/core/query.ts) and [query.test.ts](../../src/core/query.test.ts)                                                                                                                                            |
| Guarded transactions, SHA-256 digests, authoritative commit, or rebase                                  | [mutation.ts](../../src/core/mutation.ts) and [mutation.test.ts](../../src/core/mutation.test.ts)                                                                                                                                |
| Fluent `database.from(...)` QueryBuilder API                                                            | [database.ts](../../src/core/database.ts) and [database.test.ts](../../src/core/database.test.ts)                                                                                                                                |
| Adapter contracts or binary payload codec                                                               | [storage/types.ts](../../src/storage/types.ts) and [storage/codec.ts](../../src/storage/codec.ts)                                                                                                                                |
| Cloudflare D1 SQL DDL/checks or remote batch runtime                                                    | [d1/compiler.ts](../../src/storage/d1/compiler.ts), [d1/runtime.ts](../../src/storage/d1/runtime.ts), [d1/runtime.test.ts](../../src/storage/d1/runtime.test.ts)                                                                 |
| Browser IndexedDB local adapter or in-memory IDB harness                                                | [indexeddb/runtime.ts](../../src/storage/indexeddb/runtime.ts), [indexeddb/runtime.test.ts](../../src/storage/indexeddb/runtime.test.ts), [testing/idb.ts](../../src/testing/idb.ts)                                             |
| HTTP sync protocol, authorization framing, or client transport                                          | [server/endpoint.ts](../../src/server/endpoint.ts) and [client/remote.ts](../../src/client/remote.ts)                                                                                                                            |
| Shared `sync.config.ts` definition helper (`defineSyncConfig`)                                          | [core/config.ts](../../src/core/config.ts)                                                                                                                                                                                       |
| `SyncEngine` orchestration, live `watch()`, Web Locks, or BroadcastChannel                              | [core/engine.ts](../../src/core/engine.ts) and [core/engine.test.ts](../../src/core/engine.test.ts)                                                                                                                              |
| Browser preset, account-scoped IndexedDB registry, `<SyncProvider>`, or React/`vinext` hooks            | [client/browser.ts](../../src/client/browser.ts), [react/hooks.ts](../../src/react/hooks.ts), [react/index.ts](../../src/react/index.ts), [react/hooks.test.ts](../../src/react/hooks.test.ts)                                   |
| Service Worker background sync runtime (`message` & `sync` events)                                      | [worker/index.ts](../../src/worker/index.ts) and [worker/index.test.ts](../../src/worker/index.test.ts)                                                                                                                          |
| Framework endpoint templates (`cloudflare-worker`, `vinext`), SW/client-hooks generators, or SQL output | [compiler/index.ts](../../src/compiler/index.ts) and [compiler/endpoint.test.ts](../../src/compiler/endpoint.test.ts)                                                                                                            |
| CLI commands (`validate`, `init`, `generate sql\|endpoint\|sw\|client`)                                 | [cli/index.ts](../../src/cli/index.ts), [cli/bin.ts](../../src/cli/bin.ts), [cli/index.test.ts](../../src/cli/index.test.ts)                                                                                                     |
| Formal models and architectural decisions                                                               | [1-formal-model.md](../2-architecture/1-formal-model.md), [2-sync-model.md](../2-architecture/2-sync-model.md), ADRs [001](../3-decisions/001-formal-model-specification.md)–[011](../3-decisions/011-live-queries-and-react.md) |
