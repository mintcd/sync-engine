# ADR008 - Wire protocol, SyncEngine orchestrator, and framework compiler boundary

* **Status:** Proposed
* **Date:** 2026-12-30

## Context

Milestones 1–3 established the formal data/sync models, role-aware storage projections, pure query/mutation/rebase engines, unified `Database<S>` query builder, and concrete Cloudflare D1 (`remote`) and IndexedDB (`local`) adapters.

To connect a browser PWA to a remote Cloudflare Worker cleanly-while supporting application frameworks such as `vinext` alongside standalone Workers ([ADR002](./002-configuration.md))-we need three remaining pieces:

1. A wire protocol between client replicas and the authoritative remote adapter.
2. A client-side `SyncEngine` orchestrator ([src/core/engine.ts](../../src/core/engine.ts)) fulfilling [UR001–UR004](../1-requirements/srs.md) (`database`, `status`, `sync`, stream subscriptions, offline resilience, and conflict callbacks).
3. A framework-aware endpoint compiler ([src/compiler/index.ts](../../src/compiler/index.ts)) that emits ready-to-deploy endpoints and SQL migrations without leaking framework dependencies into `src/core/`.

## Decisions

### Keep transport and engine framework-agnostic; isolate framework knowledge in `src/compiler/`

- **[src/server/endpoint.ts](../../src/server/endpoint.ts)** exports `handleSyncRequest(request, storage, authorize, env, options)` over standard Web Fetch `Request` → `Response`. Because Cloudflare Workers, `vinext`, Next.js App Router, Hono, SvelteKit, and Node.js all speak standard `Request`/`Response`, one handler serves every framework.
- **[src/client/remote.ts](../../src/client/remote.ts)** exports `HttpSyncClient` implementing a narrow `SyncTransport` interface (`query`, `push`, `pull`, `snapshot`) over standard `fetch` (injectable for Service Workers, tests, and Miniflare).
- **[src/core/engine.ts](../../src/core/engine.ts)** exports `createSyncEngine(...)` returning `{ database, status, sync, subscribe, unsubscribe, onConflict, onStatusChange, close }` using plain subscription callbacks so any UI framework (e.g., React `useSyncExternalStore` in `vinext`) can bind cleanly without coupling `src/core/` to a UI library.
- **[src/compiler/index.ts](../../src/compiler/index.ts)** is the sole framework-aware layer: `generateD1Migration(schema)` outputs SQL DDL and `generateEndpoint(schema, options)` emits thin framework wrappers (`framework: 'cloudflare-worker' | 'vinext'`) that load the D1 binding, import the app's `authorize` module, and delegate directly to `handleSyncRequest()`.

### Binary RPC envelope reusing the versioned sync payload codec

Send all four sync operations (`query`, `push`, `pull`, `snapshot`) via `POST /sync` encoded with [src/storage/codec.ts](../../src/storage/codec.ts) (`Content-Type: application/vnd.sync-engine+bin`, bounded to `maxBodyBytes = 1 MiB` by default):

| Operation (`SyncOperation.kind`) | Payload fields                        | Response (`SyncResponse`)                   |
| -------------------------------- | ------------------------------------- | ------------------------------------------- |
| `query`                          | `scope`, `query`                      | `{ kind: 'query', result: QueryResult }`    |
| `push`                           | `scope`, `transactions`               | `{ kind: 'push', outcomes: PushOutcome[] }` |
| `pull`                           | `scope`, `streams`, `afterSeq`        | `{ kind: 'pull', result: PullResult }`      |
| `snapshot`                       | `scope`, `stream`, `after?`, `limit?` | `{ kind: 'snapshot', page: SnapshotPage }`  |

Reusing the binary codec preserves `Uint8Array` blobs and SHA-256 digests verbatim without base64 overhead or JSON type loss.

### Fail-closed authorization on every request

`handleSyncRequest` validates HTTP method (`POST`), path, body size, and decoded operation structure, then calls `await authorize(request, operation, env)`. **Only an explicit `=== true` return value authorizes execution** (matching [ADR003](./003-projection.md) OWASP authorization guidance). Unauthorized calls return `403 Forbidden`, malformed requests return `400 Bad Request`, and oversized bodies return `413 Payload Too Large`.

### Single-flight `SyncEngine` orchestration with compaction recovery

`SyncEngine` serializes sync cycles (coalescing concurrent `sync()` calls into a single in-flight run plus at most one queued follow-up) and runs:

1. **Push** all local pending transactions (`local.getPending(scope)`) to `transport.push(...)`.
2. **Pull** deltas for all active streams (`transport.pull(scope, activeStreams, confirmedSeq)`).
   - If `resyncRequired === false`: run `local.rebase(scope, { throughSeq, streamDeltas, outcomes })`.
   - If `resyncRequired === true` (client fell behind server `minRetainedSeq`): re-bootstrap every active stream via multi-page `snapshot` → `stageSnapshotPage` → catch-up `pull` → `activateStagedStream`, then settle push `outcomes` via `rebase`.
3. **Offline resilience:** transport failures transition `status.state` to `'offline'` (retaining all local pending writes durably in `LocalStorageAdapter`) and recover automatically on the next successful `sync()`.

## Options Considered

* **Option 1: Standard Fetch `Request → Response` handler + framework-aware `src/compiler/` wrappers (Chosen)**
  * *Pros:* Zero framework lock-in in core/server/client; adding a new framework requires only one ~20-line compiler template; testable end-to-end with Miniflare + `esbuild`.
  * *Cons:* Framework-specific DX helpers (e.g., React hooks) live in thin companion wrappers rather than inside `src/core/engine.ts`.
* **Option 2: Build framework-specific server runtimes directly inside `src/server/`**
  * *Pros:* Fewer indirection files for a single framework.
  * *Cons:* Duplicates auth, body validation, and codec logic across every framework target.
* **Option 3: JSON wire protocol with base64-encoded `Uint8Array` wrappers**
  * *Pros:* Readable with `curl` without a decoder.
  * *Cons:* Adds base64 bloat and custom JSON reviver/replacer boilerplate for `Type.Blob` values and 32-byte SHA-256 digests.

## Consequences

* **Positive:** The entire stack-from `defineSchema` through `generateEndpoint` + `esbuild` + Miniflare D1 Worker + `HttpSyncClient` + `SyncEngine` + `IndexedDBLocalStorage`-can be exercised end-to-end in automated tests.
* **Negative / Trade-offs:** Debugging raw wire payloads requires decoding with `decodePayload` (easily wrapped in dev tools or middleware).
* **Follow-up Actions:** Implement `src/server/endpoint.ts`, `src/client/remote.ts`, `src/core/engine.ts`, and `src/compiler/index.ts`, then add end-to-end bundled Worker + SyncEngine tests.
