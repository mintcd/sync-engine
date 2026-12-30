# ADR004 - Query, stream coverage, and three-valued constraint evaluation

* **Status:** Proposed
* **Date:** 2026-12-30

## Context

The [formal model](../2-architecture/1-formal-model.md) and [synchronization model](../2-architecture/2-sync-model.md) require evaluating queries, stream membership, and schema constraints against both complete authoritative instances (`remote`) and stream-defined partial caches (`local`). Before building concrete D1 and IndexedDB adapters, the core library needs a pure, storage-agnostic module ([src/core/query.ts](../../src/core/query.ts)) that:

1. Represents logical values, complete records, and open-world three-valued knowledge (`present` | `absent` | `unknown`).
2. Declares serializable **streams** (matching `sync_stream.coverageMode` in [ADR003](./003-projection.md)) and decides **sound query containment** against a replica's active coverage.
3. Computes the four authoritative stream transitions (`upsert`, `delete`, `leave`, or no-op) from a committed `before`/`after` record pair.
4. Evaluates categorical paths, referential totality, path equations, and scalar inequalities under Kleene's strong three-valued logic ($K_3$).

## Decisions

### Separate storage-agnostic evaluation (`InstanceView`) from storage adapters

Define a minimal read-only `InstanceView` interface (`mode`, `streams`, `lookup(entity, id)`, `entries(entity)`, `hasFullCoverage(entity)`) together with a pure in-memory reference implementation (`MemoryInstance`). All path, constraint, and query evaluators operate strictly through `InstanceView` so the same logic powers in-memory testing, optimistic rebase, and future D1/IndexedDB adapters.

### Represent streams as a closed, serializable algebraic union

Model `Stream` as a discriminated union matching `sync_stream.coverageMode` in [sync-schema.ts](../../src/core/sync-schema.ts):

- `fullEntity`: `{ id, coverageMode: 'fullEntity', entity }` - covers the entire existence domain of `entity`; missing keys are globally `absent`.
- `point`: `{ id, coverageMode: 'point', entity, key }` - covers one key's existence domain; missing `key` is globally `absent`.
- `predicate`: `{ id, coverageMode: 'predicate', entity, where }` - conjunction (`AND`) of atomic `FieldPredicate` filters (`eq`, `gt`, `gte`, `lt`, `lte`, `in`) on declared arrows of `entity`; missing keys are known not to satisfy `where`, while their global existence remains `unknown`.

Every stream value is plain JSON-compatible data (with `Uint8Array` for `Type.Blob`) that can be validated against a `Schema` via `validateStream(schema, stream)`, stored in `sync_stream.definition`, and evaluated in $O(1)$ per record via `matchesStream()`.

### Sound syntactic query containment (`isQueryCovered`)

Model `Query` as either a point lookup (`get`) or a filtered, key-ordered scan (`select` with `where?`, `after?`, `limit?`).

- A `get(entity, key)` query is coverage-complete when an active stream covers `(entity, key)` (`fullEntity` or matching `point`), or answerable locally whenever `lookup(entity, key)` is already `present` or `absent`.
- A `select(entity, where)` query is covered whenever an active stream on `entity` is `fullEntity`, or is a `predicate` stream whose every clause is syntactically implied by `query.where` (for example, `worksIn = 'sales' ∧ salary >= 70` implies `worksIn = 'sales'`, and `salary >= 70` implies `salary >= 50`).
- Containment is deliberately **sound but incomplete** (false negatives simply trigger a remote pull or stream subscription; false positives are impossible, so local queries never silently return truncated results as complete).

### Compute stream deltas from `before` and `after` images (`streamTransition`)

Given a stream $\phi$, an entity/key, and the `before` / `after` logical records of a committed `sync_change` at sequence `seq`, `streamTransition()` emits:

- `upsert(entity, id, rev: seq, values: after)` when `after` matches $\phi$ (covers both enter-view and in-view updates),
- `delete(entity, id, rev: seq)` when `before` matched $\phi$ and `after` is absent (global deletion),
- `leave(entity, id)` when `before` matched $\phi$ and `after` exists but does not match $\phi$,
- `undefined` when neither `before` nor `after` matches $\phi$.

### Kleene $K_3$ path and constraint evaluation (`evaluatePath`, `evaluateConstraints`)

- `evaluatePath(schema, instance, path, startId)` returns `{ status: 'value', value }`, `{ status: 'broken', missingEntity, missingId }` (encountered an `absent` target while traversing), or `{ status: 'unknown', unknownEntity, unknownId }` (encountered an `unknown` target outside local coverage).
- `evaluateConstraints(schema, instance)` checks record field shapes/types, referential totality, `equal`, and `lessThanOrEqual` across all present records and returns `{ status: 'true' | 'false' | 'unknown', violations }`:
  - Any definite violation yields `status: 'false'` ($\mathbf{F} \land \mathbf{U} = \mathbf{F}$).
  - Universal quantification over an entity without full coverage yields at most `'unknown'`, never `'true'`-so modifying `ada.salary` while `sam` is uncached is optimistically admissible locally and strictly verified on the server.
  - On any `mode: 'complete'` instance, `status` is strictly `'true'` or `'false'`.

## Options Considered

* **Option 1: Closed algebraic `FieldPredicate` / `Stream` AST with sound syntactic containment (Chosen)**
  * *Pros:* Serializable across wire and storage, type-validated against `Schema`, supports $O(1)$ `streamTransition()` from `before`/`after` payloads, and guarantees sound containment without a general SMT solver.
  * *Cons:* Multi-hop join streams (e.g. `Employee where worksIn.departmentName = 'Sales'`) are deferred until server-side IVM is added.
* **Option 2: Arbitrary JavaScript filter functions**
  * *Pros:* Unrestricted expressiveness in memory.
  * *Cons:* Not serializable to `sync_stream.definition`, cannot be sent to a remote Worker, and makes query containment undecidable.
* **Option 3: Full SQL / relational algebra query language upfront**
  * *Pros:* Supports arbitrary joins and aggregations immediately.
  * *Cons:* Vastly expands the containment and IVM surface before the core replication loop is proven.

## Consequences

* **Positive:** `query.ts` has zero external dependencies, runs identically in browsers, Workers, and Node.js, and lets `mutation.ts` and future adapters share one exact $K_3$ constraint engine.
* **Negative / Trade-offs:** Cross-entity filtered queries must be expressed via entity-level streams (for instance, subscribing to `Department` and `Employee where worksIn = deptId`) until multi-hop stream materialization is added.
* **Follow-up Actions:** Implement `src/core/query.ts` and `src/core/query.test.ts`, then build guarded mutations and rebase on top of `InstanceView` and `evaluateConstraints` ([ADR005](./005-mutations-and-rebase.md)).
