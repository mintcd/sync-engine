# Synchronization model

The [formal model](./1-formal-model.md) defines what a valid complete instance $I \in \operatorname{Inst}(S)$ is and what a single-store transaction must preserve. This document supplies the theoretical foundation for **offline-first replication** across an authoritative remote store and one or more (possibly partial) local replicas, closing the open design questions noted in [1-formal-model.md](./1-formal-model.md) and [ADR003](../3-decisions/003-projection.md).

## Why coordination-free merging cannot preserve schema validity

A valid instance $I \in \operatorname{Inst}(S)$ enforces three families of global constraints simultaneously:

1. **Referential totality:** for every internal arrow $f:A\to B$ and every live key $k\in\operatorname{dom}(M_A)$, $M_A(k)[f]\in\operatorname{dom}(M_B)$.
2. **Path equations:** for every equation $p = q : A \to B$, $\llbracket p \rrbracket_I(k) = \llbracket q \rrbracket_I(k)$ for all $k\in\operatorname{dom}(M_A)$.
3. **Scalar predicates:** for every inequality $p \le q : A \to \mathrm{Int}$, $\llbracket p \rrbracket_I(k) \le \llbracket q \rrbracket_I(k)$ for all $k\in\operatorname{dom}(M_A)$.

Under the **Invariant Confluence** ($\mathcal{I}$-confluence) theorem of [Bailis et al. (2014)](https://arxiv.org/abs/1402.2237) and the **CALM** theorem of [Hellerstein & Alvaro (2019)](https://arxiv.org/abs/1901.01930), concurrent offline transactions can execute without coordination and merge safely if and only if $\operatorname{Inst}(S)$ is closed under the merge operator $\sqcup$. Arbitrary categorical schemas with global constraints are **not $\mathcal{I}$-confluent** under record-wise or field-wise CRDT merges:

| Constraint family    | Locally valid concurrent edits                                                                                                                                               | Merged result                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Referential totality | Replica 1 deletes `ada` (after reassigning existing reports). Replica 2 inserts `eve` with `manager = ada`.                                                                  | `eve.manager = ada` is a dangling reference.                                              |
| Scalar inequality    | Starting from `ada.salary = 100`, `sam.salary = 70`: Replica 1 lowers `ada` to `60` (and `sam` is absent from its cache or lowered to `50`). Replica 2 raises `sam` to `90`. | `sam.salary = 90 > 60 = ada.salary` violates `Employee.salary ≤ Employee.manager.salary`. |
| Path equation        | Replica 1 moves `ada` to `engineering`. Replica 2 sets `sam.manager = ada` while `sam` remains in `sales`.                                                                   | `sam.manager.worksIn = engineering ≠ sales = sam.worksIn`.                                |

Pure join-semilattice CRDTs (such as per-row or per-field LWW registers) guarantee state convergence, but the converged state need not belong to $\operatorname{Inst}(S)$. Because the [requirements](../1-requirements/srs.md) and [README](../README.md) designate the remote database as the source of truth, `sync-engine` adopts **Server-Authoritative Optimistic Replication with Rebase**-building on the tentative/committed execution model of [Bayou (Terry et al., 1995)](https://doi.org/10.1145/224056.224070) and the optimistic replication framework of [Saito & Shapiro (2005)](https://doi.org/10.1145/1057977.1057980), combined with precondition-guarded mutations and stream-defined partial views.

## Authoritative state and linearized history

Within each isolated `scope`, the remote database defines a single total order of committed transactions transforming the empty instance $I_0$ through a sequence of **strictly valid** complete instances:

$$
I_0 \xrightarrow{T_1} I_1 \xrightarrow{T_2} I_2 \xrightarrow{T_3} \cdots \xrightarrow{T_n} I_n,
\qquad \forall s \in \{0,\dots,n\},\; I_s \in \operatorname{Inst}(S).
$$

Each committed step $s \ge 1$ has:

- A strictly increasing **server sequence number** $s \in \mathbb{N}^+$.
- A globally unique **transaction identity** $\mathrm{id}(T_s) = (\mathrm{scope}, \mathrm{origin}, \mathrm{txId})$.
- A **content digest** $h_s = H(G_s, \Delta_s)$ of the submitted guards and mutations, retained for idempotent retry verification.
- A **canonical materialized effect** consisting of the net `put(A, k, r)` (complete record) and `delete(A, k)` (tombstone) transitions from $I_{s-1}$ to $I_s$.

### Record versions

Every entity key $(A, k)$ has a monotonic **authoritative version** at sequence $s$:

$$
v_s(A, k) = \max\bigl(\{0\} \cup \{ j \le s \mid T_j \text{ modified } (A, k) \}\bigr).
$$

Live records carry their last modifying sequence number (`rev(v)`). An unwritten key has version `0`. A deleted key's last version is the sequence of its deletion tombstone (while above the compaction horizon). Record versions provide exact optimistic concurrency control (OCC) without wall-clock timestamps.

## Precondition-guarded transactions

A replica does not submit blind overwrites. A submitted (and locally queued) **transaction** is a triple $T = (\mathrm{meta}, G, \Delta)$:

1. **Metadata** $\mathrm{meta} = (\mathrm{scope}, \mathrm{origin}, \mathrm{originSeq}, \mathrm{txId})$, where $\mathrm{originSeq} \in \mathbb{N}^+$ is the replica's monotonic local commit sequence (from `sync_state.lastSeq`).
2. **Precondition guard set** $G$: a finite set of atomic assertions evaluated against the target state immediately before applying $\Delta$:

   | Guard                              | Meaning                                                          | Conflict class prevented                                                 |
   | ---------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
   | $\mathrm{absent}(A, k)$            | $k \notin \operatorname{dom}(M_A)$                               | Duplicate creation / resurrection of an existing key                     |
   | $\mathrm{exists}(A, k, \tau)$      | $k \in \operatorname{dom}(M_A)$ and record version equals $\tau$ | Row-level write–write and read–write conflicts (strict OCC)              |
   | $\mathrm{fieldEquals}(A, k, f, x)$ | $k \in \operatorname{dom}(M_A)$ and $M_A(k)[f] = x$              | Field-level conflicts while allowing edits to disjoint fields to commute |

3. **Ordered mutation list** $\Delta = [\delta_0, \dots, \delta_{m-1}]$, where each $\delta_i$ is one of:
   - $\mathrm{insert}(A, k, r)$: creates $k \mapsto r$ where $r \in R_A$ supplies every declared arrow in $G_A$ (requires $k \notin \operatorname{dom}(M_A)$).
   - $\mathrm{patch}(A, k, \sigma)$: updates a nonempty subset of fields $\sigma : G_A \rightharpoonup \mathrm{Val}$ on an existing record $k \in \operatorname{dom}(M_A)$, producing a complete record $r' = M_A(k)[\sigma] \in R_A$.
   - $\mathrm{delete}(A, k)$: removes $k$ from $\operatorname{dom}(M_A)$.

Every mutation preserves record totality: live records always carry every declared arrow. A whole-record replacement (`put`) is simply `insert` when absent or `patch` over all fields when present.

### Field-level commutativity vs. strict row OCC

Guards let callers choose conflict granularity declaratively without deploying custom server merge code:

- **Disjoint field edits compose cleanly.** If Replica 1 patches `sam.salary` `70 → 80` with guard $\mathrm{fieldEquals}(\mathrm{Employee}, \mathrm{sam}, \mathrm{salary}, 70)$ and Replica 2 patches `sam.manager` `ada → bob` with guard $\mathrm{fieldEquals}(\mathrm{Employee}, \mathrm{sam}, \mathrm{manager}, \mathrm{ada})$, both succeed sequentially whenever the resulting instance still satisfies `80 ≤ bob.salary` and `bob.worksIn = sam.worksIn`.
- **Same-field or read-set edits conflict explicitly.** If both replicas edit `sam.salary` from `70` (one to `80`, one to `85`), the second transaction's `fieldEquals(..., salary, 70)` fails rather than silently overwriting the first. If a transaction requires that no field of `sam` or `ada` changed since it was read, it attaches $\mathrm{exists}(\mathrm{Employee}, \mathrm{sam}, \mathrm{rev}(v))$ and $\mathrm{exists}(\mathrm{Employee}, \mathrm{ada}, \mathrm{rev}(v))$.

### Chained offline transactions and tentative versions

While offline, a user can create a record in $T_1$ and update it in $T_2$ before either reaches the server. At authoring time, the record has no server sequence yet. Every version token $\tau$ in a guard is therefore either:

- **Confirmed:** $\mathrm{rev}(s)$ for a server sequence $s \in \mathbb{N}^+$, or
- **Tentative:** $\mathrm{pending}(\mathrm{origin}, \mathrm{txId})$ identifying the local pending transaction that most recently wrote the record.

A replica pushes its pending queue in FIFO local commit order. When $T_1$ commits at server sequence $s_1$, the symbolic token $\mathrm{pending}(\mathrm{origin}, \mathrm{txId}_1)$ resolves to $\mathrm{rev}(s_1)$ for any subsequent pending transaction $T_2$. If $T_1$ is rejected, $\mathrm{pending}(\mathrm{origin}, \mathrm{txId}_1)$ resolves to `aborted`, causing dependent guards in $T_2$ to fail deterministically rather than applying an orphaned follow-up edit.

### Pending log vs. committed replication log

The model distinguishes two representations of a transaction:

- **Outbound / pending log (client-owned):** stores the guarded transaction $(\mathrm{meta}, G, \Delta)$ so the client can rebase it onto new server states and push it for validation.
- **Authoritative committed log (server-owned):** stores the canonical materialized effects (`put` full records and `delete` tombstones) alongside $(\mathrm{scope}, \mathrm{origin}, \mathrm{txId}, h_s)$. Materializing full records lets any downstream replica-including a partial replica seeing a record enter its view for the first time-apply updates without needing prior field values.

## Authoritative commit transition

When the remote store at head sequence $n$ (state $I_n$) receives a push of $T = (\mathrm{meta}, G, \Delta)$, it executes the following steps inside one atomic database transaction:

1. **Authorize.** Verify the caller's current identity and permissions for `scope` and every entity/record referenced in $G$ or $\Delta$. On failure, return `unauthorized` without modifying state.
2. **Deduplicate.** Look up $(\mathrm{scope}, \mathrm{origin}, \mathrm{txId})$:
   - If already committed with matching digest $H(G, \Delta)$, return `accepted(seq)` without re-evaluating $G$ or $\Delta$.
   - If already committed with a different digest, return `rejected(txIdReuse)` without modifying state.
   - If $\mathrm{originSeq}$ falls at or below the replica's pruned retry horizon $H_{\mathrm{tx}}(\mathrm{origin})$ (or the replica binding expired/was revoked in `sync_auth`), return `rejected(resyncRequired)` rather than risking double-application.
3. **Evaluate guards.** Resolve any in-batch tentative version tokens from earlier accepted transactions in the same push batch, then check every guard $g \in G$ against $(I_n, v_n)$. If any guard fails, return `rejected(preconditionFailed, details)`.
4. **Apply effects.** Compute candidate state $I' = \operatorname{apply}(I_n, \Delta)$. If any effect is structurally invalid (e.g., patching a missing key or inserting an existing key), return `rejected(invalidEffect)`.
5. **Validate global invariants.** Verify $I' \in \operatorname{Inst}(S)$ across the entire candidate instance (referential totality, path equations, scalar predicates). If any constraint fails, return `rejected(invariantViolation, details)`.
6. **Commit atomically.** Allocate $n' = n + 1$, persist $I_{n'}$ and updated record versions $v_{n'}(A, k) = n'$ for all keys touched by $\Delta$, append `sync_log` and materialized `sync_change` rows, and return `accepted(n')`.

If a push contains an ordered batch $[T_1, \dots, T_k]$ from one replica, the server evaluates them sequentially: each accepted $T_i$ advances the sequence and binds $\mathrm{pending}(\mathrm{origin}, \mathrm{txId}_i) \mapsto \mathrm{rev}(s_i)$ for later entries in the batch, while any rejected $T_i$ binds $\mathrm{pending}(\mathrm{origin}, \mathrm{txId}_i) \mapsto \mathrm{aborted}$ without rolling back already-accepted earlier entries.

## Local replica state and rebase

A local replica's state is a 4-tuple $(C, s, B, Q)$:

- $C$: the finite set of active subscribed **streams** (its coverage; for a complete replica, $C = \top$).
- $s \in \mathbb{N}$: the **confirmed watermark**-a single consistent server sequence across all active streams in $C$.
- $B = \pi_C(I_s)$: the **confirmed base partial instance** at sequence $s$, together with confirmed versions $v_B(A, k) = v_s(A, k)$ for present keys.
- $Q = [T_1, \dots, T_m]$: the FIFO **pending queue** of locally admitted, not-yet-confirmed transactions.

### Derived optimistic view

The state exposed to local queries is a deterministic function of the confirmed base and pending queue:

$$
V(B, Q) = \operatorname{apply}_{\mathrm{opt}}(B, Q).
$$

An adapter may materialize $V(B, Q)$ directly in `app_*` stores for fast indexed queries, provided it also preserves the confirmed base record (or undo image) for every key touched by $Q$. Without the base image, a rejected local transaction or an incoming update to a different field cannot cleanly reconstruct $B$ before replaying the remaining queue.

```mermaid
flowchart LR
    subgraph Remote["Authoritative remote store"]
        H["Linear history: I0 -> ... -> Is -> Is'"]
    end

    subgraph Local["Local replica (C, s, B, Q)"]
        Base["Confirmed base B = pi_C(Is)"]
        Queue["Pending queue Q = [T1, ..., Tm]"]
        View["Optimistic view V = apply_opt(B, Q)"]
        Base --> View
        Queue --> View
    end

    Queue -- "Push (meta, G, Delta)" --> Remote
    Remote -- "Pull stream deltas (s, s'] + push outcomes" --> Rebase["Rebase: advance B -> B', prune Q, replay Q'"]
    Rebase --> Base
    Rebase --> Queue
```

### Rebase algorithm

When a replica receives authoritative stream deltas covering $(s, s']$ together with push outcomes (accepted sequences and explicit rejections):

1. **Advance confirmed base.** Apply all authoritative stream events for $(s, s']$ to $B$ to obtain $B' = \pi_C(I_{s'})$ and advance $s \leftarrow s'$.
2. **Prune settled transactions.** Build a version substitution map $\theta$:
   - For each $T \in Q$ accepted at sequence $s_k \le s'$, remove $T$ from $Q$ (its materialized effect is already in $B'$) and record $\theta[\mathrm{pending}(\mathrm{origin}, \mathrm{txId})] = \mathrm{rev}(s_k)$.
   - For each $T \in Q$ explicitly rejected by the server, remove $T$ from $Q$, record $\theta[\mathrm{pending}(\mathrm{origin}, \mathrm{txId})] = \mathrm{aborted}$, and emit a conflict event $(T, \mathrm{reason}, B')$.
   *(Transactions accepted at $s_k > s'$ stay in $Q$ until the replica pulls through $s_k$, preserving read-your-writes.)*
3. **Replay surviving pending queue.** Set $V_0 = B'$ and $Q' = []$. For each remaining $T_i = (\mathrm{meta}_i, G_i, \Delta_i)$ in FIFO order:
   - Rewrite tentative version tokens in $G_i$ using $\theta$.
   - Evaluate $G_i$ against $V_{i-1}$ under three-valued partial semantics (below).
   - If no guard evaluates to $\mathbf{F}$, compute candidate $V_{\mathrm{cand}} = \operatorname{apply}_{\mathrm{opt}}(V_{i-1}, \Delta_i)$ and evaluate schema constraints under three-valued semantics.
   - If no constraint evaluates to $\mathbf{F}$, append $T_i$ to $Q'$ and set $V_i = V_{\mathrm{cand}}$.
   - Otherwise (**rebase conflict**): drop $T_i$, record $\theta[\mathrm{pending}(\mathrm{origin}, \mathrm{txId}_i)] = \mathrm{aborted}$, keep $V_i = V_{i-1}$, and invoke the application conflict handler with $(T_i, \mathrm{reason}, B', V_{i-1})$.
4. **Commit atomically.** Persist the new watermark $s'$, updated base $B'$, pruned queue $Q'$, and materialized view $V_{|Q'|}$ in one local database transaction.

### Conflict resolution policies

Rebase detection is deterministic; resolution of a rejected transaction $T$ is a policy choice layered on top of it:

- **Reject and notify (default):** drop $T$, restore the authoritative state, and surface the conflict event to the application UI.
- **Re-author and enqueue:** an application conflict handler inspects $(T, \mathrm{reason}, B', V_{i-1})$ and optionally submits a brand-new transaction $T_{\mathrm{new}}$ with a fresh `txId` and updated guards.

Because $T_{\mathrm{new}}$ enters the normal guarded pipeline, **no conflict handler can ever violate $\operatorname{Inst}(S)$**.

## Partial replicas, coverage, and stream views

A complete replica holds every record in a `scope`. A bounded local cache (such as IndexedDB with a storage limit) holds only a subset. Because [ADR003](../3-decisions/003-projection.md) allows an `Employee` to be cached without its `Department` (`whenAvailable`), a partial replica is **not** necessarily a closed subfunctor of $I$.

### Three-valued open-world knowledge

Replace the complete-instance two-state lookup (`r | ⊥`) with a three-state knowledge domain for each entity $A$ and key $k \in U_A$:

$$
P_A(k) \in \{\; \mathrm{Present}(r),\; \mathrm{Absent},\; \mathrm{Unknown} \;\}.
$$

- $\mathrm{Present}(r)$: key $k$ exists with complete record $r \in R_A$.
- $\mathrm{Absent}$: key $k$ is **known not to exist** in $I$ (covered by a complete-domain stream and absent, or deleted by an observed tombstone).
- $\mathrm{Unknown}$: key $k$ lies outside known coverage; it may exist or not exist remotely.

Equip this domain with the **information order** $\mathrm{Unknown} \sqsubseteq \mathrm{Present}(r)$ and $\mathrm{Unknown} \sqsubseteq \mathrm{Absent}$ (with $\mathrm{Present}(r)$ and $\mathrm{Absent}$ incomparable). A partial instance $P$ is **sound** for complete instance $I$ iff $P \sqsubseteq I$ pointwise.

### Stream definitions and coverage

A **stream** (or *shape*) $\phi$ is a deterministic, side-effect-free selection query over $I \in \operatorname{Inst}(S)$ that yields a set of typed keys:

$$
\llbracket \phi \rrbracket(I) \subseteq \bigsqcup_{A \in \operatorname{Obj}(S)} \{A\} \times I(A).
$$

Examples include a full entity (`Employee`), a point lookup (`Employee where id = sam`), or a predicate filter (`Employee where worksIn = sales`).

Streams govern **two distinct kinds of completeness**:

1. **Query completeness (local answerability):** A local query $q$ is *soundly answerable* from coverage $C$ iff its result domain is contained in the union of active streams in $C$ (e.g., querying `Employee where worksIn = sales and salary ≥ 70` is completely answered by the active stream `Employee where worksIn = sales`).
2. **Global existence decidability:** A missing key $(A, k)$ is globally `Absent` only when an active stream covers $(A, k)$'s full existence domain (a full-entity stream on $A$, or a point stream on $(A, k)$) or an authoritative `delete(A, k)` tombstone has been received. Missing from a filtered stream like `worksIn = sales` tells the replica that $k$ is not in `sales`, while its global existence in `Employee` remains `Unknown`.

### Consistent cut across active streams

If Stream 1 (`Department`) were held at sequence `10` while Stream 2 (`Employee`) advanced to `12`, local queries could observe an employee referencing a department created at `11` that has not yet arrived. Therefore:

- All active streams in $C$ expose a **consistent cut** at a single confirmed sequence $s$, so $B = \pi_C(I_s)$.
- When subscribing to a new stream $\phi_{\mathrm{new}}$, the replica bootstraps $\phi_{\mathrm{new}}$ at a snapshot sequence $s_{\mathrm{new}}$ and pulls existing streams up to $\max(s, s_{\mathrm{new}})$ before activating $\phi_{\mathrm{new}}$ atomically in $B$.

### Four stream events: deletion vs. leaving a view

When authoritative transaction $T_s$ transitions $I_{s-1} \to I_s$, let $M_{\mathrm{old}} = \llbracket \phi \rrbracket(I_{s-1})$ and $M_{\mathrm{new}} = \llbracket \phi \rrbracket(I_s)$. For each affected key $(A, k)$, stream $\phi$ emits one of four transitions:

| Condition across $I_{s-1} \to I_s$                                                                     | Meaning                            | Event on $\phi$         | Client base update (ref-counted across $C$)                                                                            |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| $(A, k) \notin M_{\mathrm{old}},\; (A, k) \in M_{\mathrm{new}}$                                        | Created or updated to enter $\phi$ | `upsert(A, k, r', v=s)` | Set `Present(r')`; attach $\phi$ to $(A, k)$                                                                           |
| $(A, k) \in M_{\mathrm{old}},\; (A, k) \in M_{\mathrm{new}},\; r \neq r'$                              | Modified while staying in $\phi$   | `upsert(A, k, r', v=s)` | Update `Present(r')` and version `s`                                                                                   |
| $(A, k) \in M_{\mathrm{old}},\; (A, k) \notin M_{\mathrm{new}},\; k \notin \operatorname{dom}(I_s(A))$ | Globally deleted                   | `delete(A, k, v=s)`     | Transition to `Absent`; detach all streams                                                                             |
| $(A, k) \in M_{\mathrm{old}},\; (A, k) \notin M_{\mathrm{new}},\; k \in \operatorname{dom}(I_s(A))$    | Still exists globally, left $\phi$ | `leave(A, k)`           | Detach $\phi$; if no other active stream in $C$ holds $(A, k)$ and $Q$ does not pin it, transition `Present → Unknown` |

```mermaid
stateDiagram-v2
    [*] --> Unknown
    Unknown --> Present: upsert (enter view / snapshot)
    Unknown --> Absent: delete (tombstone) or covered miss
    Present --> Present: upsert (in-view update)
    Present --> Absent: delete (global deletion)
    Present --> Unknown: leave (last stream) or local unsubscribe/evict
    Absent --> Present: upsert (re-created / new insert)
    Absent --> Unknown: stream unsubscribed / tombstone pruned
```

### Eviction and pending pinning

To reclaim local cache space without breaking query soundness, a replica **unsubscribes** from a stream $\phi \in C$: it removes $\phi$ and its cursor, detaches $\phi$ from its records, and drops any record no longer held by another active stream in $C$.

Two safety rules govern eviction:

1. **Eviction is never deletion.** Eviction shrinks coverage $C \to C' \subset C$ (moving records from `Present` to `Unknown`). It never writes a `delete` entry to `sync_log` and never sends a deletion to the remote store.
2. **Pending pinning.** Any record read, guarded, or modified by a pending transaction in $Q$ is pinned in local storage and cannot be evicted until all referencing pending transactions settle.

### Three-valued local constraint evaluation ($K_3$)

On a partial replica $P$, references, guards, and schema constraints are evaluated in **Kleene's strong three-valued logic** $K_3 = \{\mathbf{T}, \mathbf{F}, \mathbf{U}\}$ (`Satisfied`, `Violated`, `Unknown / Pending-Server`):

- **Path evaluation** $\llbracket p \rrbracket_P(k)$ starting from $P_A(k) = \mathrm{Present}(r)$:
  - The empty path yields $k$.
  - Each step $f: X \to Y$ reads $k' = r[f]$. If $Y \in \mathbf{T}$ or no further steps remain, return $k'$. If $Y$ is an entity and further steps follow, look up $P_Y(k')$: continue if `Present(r')`; terminate with $\mathbf{U}$ if `Unknown`; if `Absent`, dereferencing fails and any constraint traversing this step (along with the reference check for $f$) evaluates to $\mathbf{F}$.
- **Atomic predicates:**
  - Referential check $k[f] \in \operatorname{dom}(M_B)$ yields $\mathbf{T}$ if `Present`, $\mathbf{F}$ if `Absent`, and $\mathbf{U}$ if `Unknown`-giving exact formal semantics to `enforcement: 'whenAvailable'` in [ADR003](../3-decisions/003-projection.md).
  - Path comparisons $p(k) = q(k)$ and $p(k) \le q(k)$ yield $\mathbf{T}$ or $\mathbf{F}$ when both endpoints evaluate to concrete values, and $\mathbf{U}$ if either endpoint evaluates to $\mathbf{U}$.
- **Universal quantification** $\forall k \in I(A).\; \psi(k)$:
  - $\mathbf{F}$ if **any** present $k \in P_A$ satisfies $\psi_P(k) = \mathbf{F}$ (since $\mathbf{F} \land \mathbf{U} = \mathbf{F}$ in $K_3$).
  - $\mathbf{T}$ if $A$ has full-entity coverage in $C$ and every present $k$ satisfies $\psi_P(k) = \mathbf{T}$.
  - $\mathbf{U}$ otherwise.

**Optimistic Admission Rule:** A local transaction is admitted optimistically iff **no** guard or constraint evaluates to $\mathbf{F}$. Every $\mathbf{U}$ check is deferred to the authoritative server, where complete state resolves every check strictly to $\mathbf{T}$ or $\mathbf{F}$.

**Soundness of partial checks:** Because $K_3$ operations are monotone with respect to $\sqsubseteq$ and $P \sqsubseteq I$, any check that evaluates to $\mathbf{F}$ on a current partial state $P$ is guaranteed to evaluate to $\mathbf{F}$ on $I$. Thus local rejection never produces false positives against an up-to-date snapshot, while every deferred $\mathbf{U}$ check is safely enforced before authoritative commit.

*Example:* If Sam's replica caches `sam` (`salary = 70`, `manager = ada`) but not `ada` (`P(ada) = Unknown`), raising `sam.salary` to `120` evaluates `Employee.salary ≤ Employee.manager.salary` to $\mathbf{U}$ and is admitted optimistically offline. On sync, the server evaluates `120 ≤ 100 = F` and rejects the transaction; rebase restores `sam` to `70` and reports the conflict. If `ada` (`salary = 100`) *is* cached locally, the check evaluates immediately to $\mathbf{F}$ and the bad edit is rejected before entering $Q$.

## Log compaction and catch-up recovery

An unbounded log grows indefinitely with writes. Compaction is governed by two separate monotonic watermarks on the authoritative store (per `scope`):

1. **Change-log horizon** $H_{\mathrm{log}} \le n$ (`minRetainedSeq`): all committed `sync_change` entries, tombstones, and stream transition metadata for sequences $s > H_{\mathrm{log}}$ are guaranteed intact. Entries at or below $H_{\mathrm{log}}$ may be pruned.
2. **Per-replica retry-identity horizon** $H_{\mathrm{tx}}(\mathrm{origin})$: compact deduplication entries $(\mathrm{scope}, \mathrm{origin}, \mathrm{originSeq}, \mathrm{txId}, h, \mathrm{seq})$ are retained longer than full change payloads so slow offline clients can safely retry pushes after network drops. Entries up to $\mathrm{originSeq} \le H_{\mathrm{tx}}(\mathrm{origin})$ may be pruned once the replica reports acknowledgement past them (or once the replica expires or is revoked in `sync_auth`), making pruned retries cleanly detectable via $\mathrm{originSeq}$.

### Delta catch-up vs. snapshot fallback

When a replica pulls stream $\phi$ from confirmed watermark $s$:

- **Incremental delta catch-up ($s \ge H_{\mathrm{log}}$):** the server streams all `upsert`, `delete`, and `leave` events for $\phi$ across $(s, s']$.
- **Snapshot fallback ($s < H_{\mathrm{log}}$, or initial subscription $s = 0$):** tombstones or `leave` events between $s$ and $H_{\mathrm{log}}$ may have been pruned, so incremental replay is unsound. The server serves a **consistent snapshot** of $\llbracket \phi \rrbracket(I_{s'})$ at a single sequence $s'$ (either from a snapshot read or by sending paginated rows plus catch-up deltas through $s'$). The replica replaces $\phi$'s base records with the snapshot, updates its watermark to $s'$, and **rebases** any still-pending local queue $Q$ onto the refreshed base $B'$.

## Multi-store composition boundary

The [configuration design](../3-decisions/002-configuration.md) allows pairing a transactional store with an object store (e.g., D1 + R2 remotely, IndexedDB + Cache API / OPFS locally). Rather than introducing distributed two-phase commit across heterogeneous stores, the formal model splits storage along a clean immutability boundary:

- **Transactional core store (D1 / IndexedDB):** owns all entity records, references, scalar attributes, constraints, and `sync_*` metadata inside a single ACID transaction boundary.
- **Content-addressed object store (R2 / OPFS / Cache API):** stores offloaded `Type.Blob` values via a collision-resistant hash $h : \mathrm{Blob} \to \mathrm{Hash}$. An offloaded arrow $f : A \to \mathrm{Blob}$ is factored through $h$: the core store holds the immutable hash, and the object store holds the monotone map $\mathrm{Hash} \rightharpoonup \mathrm{Blob}$.

Because content-addressed writes are immutable and idempotent, writing a blob **before** committing the referencing core transaction requires no distributed coordinator. Replicas fetch missing blobs lazily by hash (modeling uncached blobs as `Unknown` content without breaking referential identity), and unreferenced blobs are garbage-collected asynchronously after log compaction.

## System guarantees

Together, [1-formal-model.md](./1-formal-model.md) and this model establish seven invariants that every storage adapter and protocol implementation must preserve:

1. **Authoritative Validity (Safety):** Every committed server state $I_s$ belongs to $\operatorname{Inst}(S)$.
2. **Local Optimistic Soundness:** In every local view $V(B, Q)$, no locally decidable guard or schema constraint evaluates to $\mathbf{F}$.
3. **At-Most-Once Commit (Idempotency):** Each $(\mathrm{scope}, \mathrm{origin}, \mathrm{txId})$ commits at most once on the server; identical retries return the original outcome, and conflicting reuse of a `txId` is rejected.
4. **Transaction & Cut Atomicity:** Confirmed base state $B$ always equals $\pi_C(I_s)$ for a single committed sequence $s$-never a half-applied transaction or a torn cross-stream cut.
5. **Quiescent Convergence:** When all pending queues drain ($Q = \emptyset$) and replicas synchronize to sequence $s$, any two replicas $R_1, R_2$ agree identically on every record in $C_1 \cap C_2$, matching $I_s$.
6. **Session Consistency (Monotonic Reads & Read-Your-Writes):** A replica's confirmed watermark $s$ never decreases, and every locally admitted transaction remains visible in $V(B, Q)$ until confirmed into $B$ or explicitly rejected during rebase.
7. **Eviction Safety:** Local stream unsubscription shrinks coverage $C$ without producing tombstones, affecting authoritative state, or evicting records pinned by $Q$.

## Implications for storage projection and implementation

This foundation maps directly onto the storage projection and core modules:

- **Storage projection ([ADR003](../3-decisions/003-projection.md), [storage-schema.ts](../../src/core/storage-schema.ts), [sync-schema.ts](../../src/core/sync-schema.ts), and [projection.ts](../../src/core/projection.ts)):**
  1. **Inline record versions (`_rev`):** carried directly on synced `app_*` relations (`>= 1` on `remote`, `>= 0` on `local`), with tentative `pendingTxId` stored only for dirty keys in `sync_base`.
  2. **Role-specific sync artifacts (`syncArtifacts`):** `remote` projects `sync_state` (`minRetainedSeq`), `sync_auth` (`minRetainedOriginSeq`), `sync_log` (`originSeq`, `digest`), and `sync_change` (`beforePayload`/`afterPayload`); `local` projects `sync_state`, `sync_auth`, `sync_pending_tx`, `sync_base`, `sync_stream`, `sync_bootstrap_stage`, plus `sync_membership` when `replica: 'partial'`.
- **Core module responsibilities:**
  - [src/core/query.ts](../../src/core/query.ts) ([ADR004](../3-decisions/004-query-and-streams.md)): stream/shape definitions, sound query-containment checks against coverage $C$, `streamTransition`, and Kleene $K_3$ path/constraint evaluation.
  - [src/core/mutation.ts](../../src/core/mutation.ts) ([ADR005](../3-decisions/005-mutations-and-rebase.md)): guarded transaction types (`Guard`, `Effect`, `PendingTransaction`), pure synchronous SHA-256 digests, authoritative batch commits, local optimistic commits, rebase, snapshot installation, and safe stream unsubscription.
  - [src/core/database.ts](../../src/core/database.ts) ([ADR006](../3-decisions/006-query-builder.md)): unified typed `database.from(entity).[select/insert/update/delete](...).where(...)` facade shared across application, local, and remote backends.
  - [src/core/engine.ts](../../src/core/engine.ts) *(next)*: replica state machine $(C, s, B, Q)$ coordinating background pull/push, consistent-cut stream activation, and conflict callbacks over concrete storage adapters.
