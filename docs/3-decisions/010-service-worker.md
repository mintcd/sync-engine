# ADR010 - Service Worker background synchronization and CLI generation

* **Status:** Proposed
* **Date:** 2026-12-30

## Context

[SRS SR003](../1-requirements/srs.md), [UC002](../1-requirements/use-cases.md), and [ADR002](./002-configuration.md) call for background synchronization driven by a browser Service Worker-and for the CLI to generate the Service Worker alongside the remote endpoint according to the target application framework.

Up through [ADR009](./009-cli.md), `sync-engine` implemented `IndexedDBLocalStorage`, `HttpSyncClient`, `SyncEngine`, the framework-aware endpoint compiler (`cloudflare-worker`, `vinext`), and the CLI (`validate`, `init`, `generate sql|endpoint`). To add background synchronization safely across tabs and browser engines, we need an explicit contract defining what the Service Worker owns, how it coordinates with open browser tabs, how authentication works when tabs are closed, and what the CLI generates.

## Decisions

### Clear division of responsibilities: Tabs vs. Service Worker

Both open browser tabs and the Service Worker share the same origin **IndexedDB** database ([ADR007](./007-storage-adapters.md)). Responsibilities split strictly along the storage vs. network boundary:

| Concern                                                                                     | Owner                                                                        | Why                                                                                                                            |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Optimistic reads (`select`, `get`) and writes (`insert`, `update`, `delete`, `transaction`) | **Window tab** (directly against IndexedDB)                                  | Zero-hop local latency, works immediately offline even when the Service Worker is asleep or updating.                          |
| Network sync pump (`push` → `pull` → `rebase` / snapshot fallback)                          | **Service Worker** (or tab fallback when SW is unavailable)                  | Survives tab navigation and (on Chromium Background Sync) tab closure, and avoids duplicating sync loops across multiple tabs. |
| Multi-tab / SW mutual exclusion                                                             | **Web Locks API** (`navigator.locks.request('sync-engine:<scope>')`)         | Ensures at most one sync cycle runs per `(origin, scope)` across all tabs and the Service Worker.                              |
| Notifying open tabs of new data, status, or conflicts (UC002)                               | **BroadcastChannel** (`sync-engine:<scope>`, fallback to `clients.matchAll`) | Lets all open tabs update `SyncStatus`, fire `onConflict`, and re-query obsolete views after background rebase.                |

Because `IndexedDBLocalStorage.rebase()` reads the current `sync_pending_tx` inside one atomic `IDBTransaction`, a tab writing a new local transaction `T2` while the Service Worker is mid-HTTP-push for `T1` is safe: `rebase()` settles `T1` and replays `T2` on top of the refreshed confirmed base without data loss.

### Progressive enhancement across browsers (3 sync triggers)

The Background Sync API (`registration.sync.register`) is supported in Chromium browsers but not in Safari or Firefox. The Service Worker and `SyncEngine` coordinate through three layered triggers:

1. **Explicit tab-to-SW message (`postMessage`):** When a tab calls `engine.sync()` or commits with `autoSync: true`, it sends `{ type: 'sync-engine:sync', scope }` to the active Service Worker. The Service Worker runs the sync cycle inside `event.waitUntil(...)` so the browser keeps it alive until completion.
2. **OS-scheduled Background Sync (`sync` event, Chromium):** When offline writes queue or a sync fails due to network loss, the client registers a tag `sync-engine:<scope>` via `registration.sync.register(...)` when available. When connectivity returns-even with all tabs closed-the browser wakes the Service Worker and fires `self.addEventListener('sync', ...)`.
3. **In-tab fallback (Safari, Firefox, SSR, or unregistered SW):** When no active Service Worker controls the page, `SyncEngine` runs the exact same `sync()` cycle in the tab (triggered by `online`, `visibilitychange`, and explicit `sync()` calls), synchronized under the same Web Lock.

```mermaid
sequenceDiagram
    participant Tab as Browser Tab (SyncEngine)
    participant IDB as IndexedDB (Shared)
    participant SW as Service Worker
    participant Remote as Remote /sync Endpoint

    Tab->>IDB: Optimistic query / write (0ms)
    IDB-->>Tab: Local result
    Tab->>SW: postMessage(sync) or registration.sync.register(tag)
    SW->>IDB: Acquire Web Lock + read pending & streams
    SW->>Remote: POST /sync (push + pull)
    Remote-->>SW: Push outcomes + stream deltas
    SW->>IDB: Atomic rebase()
    SW-->>Tab: BroadcastChannel(updated, status, conflicts)
    Tab->>IDB: Re-read obsolete query (if subscribed)
```

### Credentials and OWASP compliance in background sync

Consistent with [ADR003](./003-projection.md), **secrets, access tokens, and refresh tokens must never be stored in IndexedDB**.

- **Recommended default:** Same-origin `HttpOnly; Secure; SameSite=Lax` session cookies with `fetch(..., { credentials: 'same-origin' })`. The browser automatically attaches cookies to Service Worker requests even after all tabs close.
- **Token-based apps:** If an application relies on short-lived bearer tokens instead of cookies, the Service Worker accepts an optional custom headers hook; if background sync receives HTTP `401`/`403` with no open tab to refresh credentials, it transitions status to `'error'` (`authRequired`), leaves all pending local transactions intact in IndexedDB, and waits for the next interactive session.

### Reusable runtime (`src/worker/`) + framework-aware CLI generation (`generate sw` & `init`)

Mirroring [ADR008](./008-wire-protocol-and-engine.md)'s server boundary, all Service Worker protocol logic lives in one reusable, framework-agnostic library helper (planned: `sync-engine/worker`, exporting `attachSyncWorker(self, options)`), while `src/compiler/` and `src/cli/` generate a thin framework-aware entry file:

- **Compiler API (`generateServiceWorker(schema, options)` in `src/compiler/`):** Embeds the schema definition (`renderSchemaCode`), `dbName`, `replica` (`'complete' | 'partial'`), and default remote sync URL (`'/sync'` for `'cloudflare-worker'`, `'/api/sync'` for `'vinext'`), and calls `attachSyncWorker(self, ...)`. Applications with an existing custom PWA Service Worker can import the generated setup into their own SW instead of replacing it.
- **CLI extensions (`src/cli/`):**
  - `sync-engine generate sw [--schema ./sync.config.ts] [--framework cloudflare-worker|vinext] [--endpoint /sync] [--replica complete|partial] [--out <file>] [--force]`
  - `sync-engine init` gains `--sw-out` (defaulting to `src/sync-sw.ts` for standalone Workers or `app/sync-sw.ts` / `public/sync-sw.js` per framework conventions) and `--no-sw` to opt out when only generating server files.
- **Notice on `self.fetch` caching:** The generated sync Service Worker intentionally does **not** intercept general HTTP `fetch` events for static asset caching; it only handles sync lifecycle (`message`, `sync`) so it composes cleanly alongside existing PWA/Workbox caching strategies.

## Options Considered

* **Option 1: Tabs read/write IndexedDB directly; SW runs network sync under Web Locks + BroadcastChannel; CLI generates thin SW entry calling library runtime (Chosen)**
  * *Pros:* Instant offline UI even if SW is inactive, safe multi-tab concurrency via Web Locks, progressive fallback for Safari/Firefox, no secrets in IndexedDB, and composable with existing custom Service Workers.
  * *Cons:* Requires Web Locks + BroadcastChannel coordination between tab `SyncEngine` and SW `SyncEngine`.
* **Option 2: Route all `database.from(...)` queries and writes through Service Worker `postMessage` RPC**
  * *Pros:* Single process touches IndexedDB.
  * *Cons:* Adds serialization latency to every UI read/write, breaks completely when SW is unregistered or installing, and complicates Safari/Firefox support.
* **Option 3: Rely exclusively on the Background Sync API (`registration.sync`)**
  * *Pros:* Minimal client signaling code.
  * *Cons:* Unsupported on Safari/iOS and Firefox, breaking core PWA offline sync on a large share of devices.

## Consequences

* **Positive:** Satisfies [SR003](../1-requirements/srs.md), [UC002](../1-requirements/use-cases.md), and [ADR002](./002-configuration.md) with a clear, browser-portable, OWASP-compliant boundary and minimal generated boilerplate.
* **Negative / Trade-offs:** True post-tab-close background sync depends on Chromium's Background Sync API; on Safari/Firefox, pending edits remain safely persisted in IndexedDB and sync automatically as soon as the user reopens the PWA online.
* **Implementation:** Implemented in [src/worker/index.ts](../../src/worker/index.ts), [src/core/engine.ts](../../src/core/engine.ts), [src/compiler/index.ts](../../src/compiler/index.ts), and [src/cli/index.ts](../../src/cli/index.ts), verified by [src/worker/index.test.ts](../../src/worker/index.test.ts), [src/compiler/endpoint.test.ts](../../src/compiler/endpoint.test.ts), and [src/cli/index.test.ts](../../src/cli/index.test.ts).
