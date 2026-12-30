# ADR006 - Unified typed QueryBuilder for application, local, and remote stores

* **Status:** Proposed
* **Date:** 2026-12-30

## Context

[UR002](../1-requirements/srs.md) requires that application developers manipulate data as if there is a single copy, while engine internals and tests also read and write directly against local replicas and the authoritative remote store. Lower-level modules ([query.ts](../../src/core/query.ts) and [mutation.ts](../../src/core/mutation.ts)) expose explicit ASTs (`Query`, `Stream`, `Guard`, `Effect`, `PendingTransaction`), which are ideal for serialization and storage adapters but verbose for everyday queries and writes.

We want one strongly-typed, fluent builder shape—`database.from(entity).[select/insert/update/delete](...).where(...)`—shared across application code, local replicas, and remote stores, while remaining faithful to the [formal model](../2-architecture/1-formal-model.md) and [synchronization model](../2-architecture/2-sync-model.md).

## Decisions

### Provide one fluent `Database<S>` interface over a pluggable `DatabaseDriver`

Expose `createDatabase(schema, driver)` in [src/core/database.ts](../../src/core/database.ts) backed by a two-method `DatabaseDriver` (`query(query)` and `write(operations, options)`):

- **Application layer** (`SyncEngine.database` in Milestone 4), **local replicas** (`createLocalDatabase`, later IndexedDB), and **remote stores** (`createRemoteDatabase`, later Cloudflare D1) all expose the exact same `Database<S>` API.
- All execution methods (`.exec()` and `.transaction(...)`) return `Promise` across every driver—including in-memory reference drivers—so application code and tests never change call syntax when swapping backends.
- A driverless `createQueryBuilder(schema)` exposes the exact same fluent chain with `.toQuery()`, `.toStream(streamId)`, and `.toOperation()` so developers can build typed `Query`, `Stream`, and `WriteOperation` ASTs purely.

### Derive full static types from `Schema<S>` without code generation

Carry the literal entity/arrow map `S` on `Schema<S>` via an erased type-only symbol so `database.from(entity)` automatically checks:

- **Entity names:** `database.from('Employe')` is a compile-time error.
- **Complete inserts with explicit key separation:** `.insert(id, values)` keeps the record key `id` separate from `values: EntityRecord<S, E>` so entities that declare an arrow named `id` never collide with the primary key, and missing or mistyped arrows fail at compile time.
- **Typed patches and predicates:** `.update(patch)` accepts `Partial<EntityRecord<S, E>>`; `.where(arrow, op, value)` restricts `<`, `<=`, `>`, `>=` to `Type.Int` arrows and checks value types against the target arrow.
- **Explicit key targeting via `.whereId(id)`:** avoids ambiguity when an entity has an arrow named `id`.

### Prevent accidental full-table writes at the type level

`update()` and `delete()` return an untargeted builder that has **no** `.exec()` method until the caller explicitly selects a target via `.whereId(id)`, `.where(arrow, op, value)`, or `.all()`.

### Lower fluent writes into guarded transactions and support cyclic batches

- Single calls (`.insert(...).exec()`, `.update(...).whereId(...).exec()`, `.delete().whereId(...).exec()`) lower into one guarded transaction with sensible OCC defaults:
  - `insert` defaults to `guard: 'absent'` (`absent(entity, id)`),
  - `update` defaults to `guard: 'field'` (`fieldEquals` on each patched arrow so disjoint field edits commute),
  - `delete` defaults to `guard: 'row'` (`exists(rev | pending)` for strict row-level OCC).
  Callers can override the policy per operation via `.guard('field' | 'row' | 'absent' | 'none')`.
- Multi-entity atomic transactions use `database.transaction(tx => { ... })` so cyclic graphs (`Department` ↔ `Employee`) can be created or updated in a single atomic commit.
- On partial local replicas, predicate-targeted `update` / `delete` (`.where(...)` or `.all()`) requires active stream coverage for the target predicate; if coverage is incomplete, the write rejects cleanly rather than silently omitting uncached records.

## Options Considered

* **Option 1: Fluent `database.from(entity).[select/insert/update/delete]` lowering to `Query`/`Stream`/`Guard`/`Effect` over `DatabaseDriver` (Chosen)**
  * *Pros:* Familiar SQL/Supabase-like ergonomics, compile-time arrow and operator checking from `Schema<S>`, single shape across app/local/remote, and lossless lowering to guarded transactions.
  * *Cons:* Slight abstraction layer between fluent calls and raw `Guard`/`Effect` arrays (mitigated by keeping `.toQuery()`, `.toStream()`, `.toOperation()`, and low-level `mutation.ts` APIs public).
* **Option 2: Separate APIs for local (`localStore.put`), remote (`remote.mutate`), and application (`db.select`)**
  * *Pros:* Fewer generic types in core.
  * *Cons:* Forces developers to learn three mental models and duplicates query/mutation construction across layers.
* **Option 3: Inline `{ id, ...values }` in `.insert(...)`**
  * *Pros:* One argument instead of two.
  * *Cons:* Breaks whenever an entity declares an arrow named `id` (explicitly supported by [ADR003](./003-projection.md)) and blurs record identity with outgoing arrows.

## Consequences

* **Positive:** Developers can write queries, stream subscriptions (`.select().where(...).toStream(id)`), single writes, and cyclic transactions with one consistent, autocompleted API across every layer of the engine.
* **Negative / Trade-offs:** Predicate-based writes on partial replicas require an active covering stream (matching the soundness rules of [ADR004](./004-query-and-streams.md)).
* **Follow-up Actions:** Implement `src/core/database.ts`, `src/core/database.test.ts`, and reuse `DatabaseDriver` as the target contract for the D1 and IndexedDB adapters in Milestone 3.
