# ADR005 - Precondition-guarded transactions, digests, and rebase

* **Status:** Proposed
* **Date:** 2026-12-30

## Context

The [synchronization model](../2-architecture/2-sync-model.md) adopts **Server-Authoritative Optimistic Replication with Rebase** and **precondition-guarded mutations**. Before wiring network transports or storage adapters, the engine needs a pure, deterministic state-transition module ([src/core/mutation.ts](../../src/core/mutation.ts)) implementing:

1. Guarded transaction representations (`absent`, `exists`, `fieldEquals` + `insert`, `patch`, `delete`) with tentative version tokens for chained offline writes.
2. Deterministic content digests for idempotent retry deduplication and `txId` reuse detection.
3. The authoritative remote commit transition (`commitAuthoritativeBatch`).
4. The local optimistic commit, rebase, snapshot installation, and safe stream unsubscription transitions (`commitLocalOptimistic`, `rebase`, `installSnapshot`, `unsubscribeStream`).

## Decisions

### Keep `PendingTransaction` immutable after creation; resolve tentative tokens via a substitution map

A pending transaction carries `meta = { scope, origin, originSeq, txId }`, `guards`, `effects`, and `digest = H(guards, effects)`.

When offline transaction $T_2$ depends on an earlier offline transaction $T_1$ (`exists(entity, id, { kind: 'pending', origin, txId: t1 })`), **$T_2$'s guards and digest are never mutated after creation**, even if $T_1$ commits at server sequence `117` before $T_2$ finishes syncing:

- If a client rewrote $T_2$'s guard from `pending(origin, t1)` to `rev(117)` and recomputed `T_2.digest`, a retry of $T_2$ after a dropped acknowledgement would arrive with the same `txId` and a different digest, triggering a false `txIdReuse` error.
- Instead, the client retains a small `resolvedPending` map (`txId → seq`) while $Q$ is non-empty and resolves `pending(origin, t1)` through that map during rebase; the server resolves `pending(origin, t1)` directly from its committed `sync_log` receipts (`sync_by_tx`) when validating $T_2$.

### Pure synchronous canonical encoding + SHA-256 content digest

Compute `digest` as SHA-256 over a deterministic, length- and type-tagged binary encoding of `(guards, effects)` where record-value maps sort keys in UTF-16 code-unit order and distinguish `Bool`, `Int`, `String`, `Blob`, and `VersionToken` tags unambiguously.

Implement SHA-256 as a pure synchronous function over `Uint8Array` (verified bit-for-bit against `node:crypto` in tests) rather than relying on `node:crypto` or async `crypto.subtle.digest`:

- Works identically across browsers, Cloudflare Workers, and Node.js with zero dependencies.
- Stays synchronous so adapters can compute and verify digests inside IndexedDB read-write transactions without risking transaction auto-commit across microtasks.

### Canonical net materialized changes on authoritative commit

Within a single transaction, `effects` execute sequentially (`insert`, `patch`, `delete`), allowing intermediate steps to temporarily violate cyclic references or touch the same key more than once.

- `insert` requires the key to be absent and supplies all declared arrows.
- `patch` requires the key to be present and updates a non-empty subset of declared arrows.
- `delete` removes the key if present (succeeds as a no-op if already absent; callers that require existence attach an `exists` guard).
- Before emitting `MaterializedChange` entries for `sync_change`, the remote transition computes the **net** diff between pre-commit and post-commit states for every touched key (`insert`, `update` with `before`/`after`, or `delete` with `before`), avoiding redundant or self-cancelling log entries.

### Functional state transitions for both authoritative and local sides

Expose pure functions over explicit state snapshots (`RemoteState` and `LocalReplicaState`):

- **`commitAuthoritativeBatch(schema, state, transactions)`:** executes the 6-step remote transition (deduplication + digest check, retry-horizon check via `originSeq`, guard evaluation with in-batch and committed tentative-token resolution, effect application, global constraint check, and atomic commit assigning `_rev = seq`). Rejected transactions bind `pending(origin, txId) → aborted` for later entries in the same batch without rolling back earlier accepted entries.
- **`commitLocalOptimistic(schema, state, input)`:** evaluates guards and schema constraints under Kleene $K_3$ (`status !== 'false'`), updates the optimistic `view`, records the pre-pending base image + latest `pendingTxId` in `baseShadows`, and appends to `pending`.
- **`rebase(schema, state, input)`:** reconstructs the confirmed base $B$ from `(view, baseShadows)`, applies authoritative stream deltas (`upsert`, `delete`, `leave`) through `throughSeq`, prunes settled/rejected items from `pending`, replays surviving pending transactions in FIFO order (evaluating tentative tokens through `resolvedPending`), and returns the updated `LocalReplicaState` plus structured `ConflictEvent[]`.
- **`installSnapshot(schema, state, input)`:** installs a consistent stream snapshot (initial bootstrap or compaction fallback $s < H_{\mathrm{log}}$) and rebases any non-empty `pending` queue onto the refreshed base.
- **`unsubscribeStream(state, streamId)`:** detaches `streamId` from active streams and memberships, evicting unowned records (`present → unknown`) only when they are **not pinned** by `baseShadows` or any pending guard/effect.

## Options Considered

* **Option 1: Immutable guarded transactions + synchronous pure SHA-256 + pure state-transition functions (Chosen)**
  * *Pros:* Eliminates retry-digest drift on chained offline writes, safe inside IndexedDB transactions, 100% deterministic and testable in memory without mocks or databases.
  * *Cons:* Requires maintaining a small `resolvedPending` lookup on the client until $Q$ drains and looking up prior receipts on the server when resolving tentative version tokens.
* **Option 2: Mutating pending guards in place during rebase (`pending → rev`)**
  * *Pros:* Server never needs to resolve `pending(origin, txId)` outside a single batch.
  * *Cons:* Either changes `digest` (breaking idempotent retry after dropped ACKs) or excludes guards from `digest` (allowing silent guard tampering under a reused `txId`).
* **Option 3: Async Web Crypto (`crypto.subtle.digest`)**
  * *Pros:* Built into runtimes with zero code.
  * *Cons:* Forces async boundaries into pure transitions and can auto-commit active IndexedDB transactions if awaited mid-transaction.

## Consequences

* **Positive:** Every safety, convergence, chained-offline, rebase, snapshot-fallback, and eviction-pinning invariant from [2-sync-model.md](../2-architecture/2-sync-model.md) can be unit-tested exhaustively in milliseconds before writing storage adapters.
* **Negative / Trade-offs:** Pure in-memory transitions clone affected maps per commit; storage adapters in Milestone 3 will apply the same transition rules incrementally inside SQL/IndexedDB transactions rather than cloning entire datasets.
* **Follow-up Actions:** Implement `src/core/mutation.ts` and `src/core/mutation.test.ts`, then define the storage adapter interface (ADR006) in Milestone 3.
