# ADR011 - Shared sync config, reactive live queries, and React/vinext bindings

* **Status:** Proposed
* **Date:** 2026-12-30

## Context

[UC002](../1-requirements/use-cases.md) requires that a local query return immediately from IndexedDB and automatically refresh if background synchronization makes it obsolete. [ADR002](./002-configuration.md) and [ADR010](./010-service-worker.md) further envision a single `sync.config.ts` read by both the CLI (`validate`, `init`, `generate`) and a `vinext` (React) client application using `useSyncEngine(...)` and live queries.

Before exposing `database` and `status` directly to client apps, three layers are needed:

1. A pure, framework-agnostic **`defineSyncConfig()`** helper so `sync.config.ts` carries full TypeScript schema inference for client apps without pulling React or browser globals into the Node.js CLI or Service Worker.
2. Core **live queries (`engine.watch(...)`)** with entity-level invalidation, structural row deduplication, generation fencing, and automatic partial-stream subscription.
3. A **browser preset + ref-counted engine registry** (`createBrowserSyncEngine` / `acquireBrowserSyncEngine`) and SSR-safe **React / `vinext` bindings** (`sync-engine/react`) built on `useSyncExternalStore`.

## Decisions

### Pure shared config helper (`defineSyncConfig` in `src/core/config.ts`)

Provide `defineSyncConfig<S>({ schema, framework?, binding?, path?, endpoint?, dbName?, replica?, authorizeModule?, headersModule?, sqlOut?, endpointOut?, swOut?, maxBodyBytes?, snapshotPageSize? })` returning a frozen `SyncConfig<S>` carrying a branded symbol.

- **CLI (`loadSchemaConfig` in [src/cli/index.ts](../../src/cli/index.ts)):** accepts `export default defineSyncConfig(...)` (as well as the existing `export const schema` + `export const config` form) with zero React or DOM imports.
- **Client apps (`createBrowserSyncEngine` and `useSyncEngine`):** accept `SyncConfig<S>` directly, preserving full static inference of `S` for `database.from(...)` and live queries.

### Framework-agnostic live queries (`engine.watch()` in `src/core/engine.ts`)

Add `watch(buildOrQuery, options?)` to `SyncEngine<S>`, returning a `LiveQuery<S, E>` exposing `{ getSnapshot(), subscribe(listener), refresh(), close() }`—matching React's `useSyncExternalStore` contract directly while staying UI-framework-agnostic:

1. **Canonical query key (`canonicalQueryKey(query)`):** deterministically serializes `Query` (`kind`, `entity`, sorted `where` clauses, `after`, `limit`) so multiple subscribers watching the same query share **one** IndexedDB read and **one** invalidation listener.
2. **Entity-level invalidation (`changedEntities`):** `SyncUpdateEvent` and `BroadcastChannel` (`sync-engine:updated`) include `changedEntities?: readonly string[]` (`undefined` means "any entity may have changed", e.g., after a full resync or rebase across streams). Live queries skip re-reading IndexedDB when `changedEntities` does not include `query.entity`.
3. **Structural row deduplication:** compares the new `(complete, next, rows)` snapshot against the previous snapshot using `valuesEqual` (including byte-wise `Uint8Array` equality) and emits only when the result actually changed, eliminating redundant UI re-renders.
4. **Monotonic generation fencing:** each async IndexedDB read tags itself with an incrementing generation counter and discards out-of-order stale results so an older read never overwrites a newer local write or rebase.
5. **UC002 background sync & auto-subscription:** on initial subscribe, `watch()` reads local IndexedDB immediately. When `complete === false` on a partial replica and `autoSubscribe` is enabled (default `true`), it derives the covering stream and subscribes in the background; when `syncOnMount` is enabled, it triggers a non-blocking background `sync()` via the Service Worker.

### Account-scoped browser preset and ref-counted registry (`src/client/browser.ts`)

Provide `createBrowserSyncEngine(syncConfig, options)` and a ref-counted browser registry `acquireBrowserSyncEngine(syncConfig, options)`:

- Names IndexedDB per account and endpoint (`account ? "${dbName}:${account}" : dbName`) so signing in as another account isolates local data, pending queues, and cursors per [ADR003](./003-projection.md).
- Automatically wires `IndexedDBLocalStorage`, `HttpSyncClient` (`credentials: 'same-origin'`), `BroadcastChannel`, `navigator.locks`, `createBrowserServiceWorkerBridge()`, and `window` `online` / `visibilitychange` sync listeners.
- Multiple components referencing the same `(dbName, account, endpoint, scope)` share **one** `SyncEngine` instance; releasing the final reference (or switching accounts) closes the engine and detaches browser event listeners cleanly.

### SSR-safe React / `vinext` hooks and `<SyncProvider>` (`src/react/index.ts`, exported as `sync-engine/react`)

Keep `react` as an optional `peerDependency` so core stays zero-dependency, and structure the React layer around two levels—a zero-boilerplate `<SyncProvider>` factory for `vinext` apps, plus standalone hooks as an escape hatch:

- **`createTypedSyncHooks(syncConfig)`** (scaffolded into `lib/sync.ts` by `sync-engine init --framework vinext` / `sync-engine generate client`) returns `{ SyncProvider, useSyncEngine, useLiveQuery, useDatabase, useSyncStatus }` bound once to `sync.config.ts`:
  - **Context re-render isolation:** `<SyncProvider scope={...} account={...}>` places only stable references (`{ schema, scope, engine, ready, serverStatus, database }`) in React Context—never `status` or `conflicts`. As a result, components using `useDatabase()` or `useLiveQuery(...)` do **not** re-render when sync status flickers `idle → syncing → idle`, while components calling `useSyncStatus()` or `useSyncEngine()` subscribe independently via `useSyncExternalStore`.
  - **Automatic Service Worker registration:** `<SyncProvider>` registers `swUrl` (default `'/sync-sw.js'`, opt-out via `swUrl={false}`) inside `useEffect` on client mount, eliminating a separate `<SyncWorkerBootstrap />` component while keeping `app/layout.tsx` a Server Component.
  - **Single-hook component ergonomics:** leaf components call only `useLiveQuery(db => ...)` or `useDatabase()` without repeating `syncConfig`, `scope`, `account`, or calling `useSyncEngine` alongside `useLiveQuery`.
- **`createSyncReactHooks(react)`** builds `{ useSyncEngine, useLiveQuery, createTypedSyncHooks }` over standard React 18/19 primitives (`useState`, `useEffect`, `useMemo`, `useRef`, `useSyncExternalStore`, `createContext`, `useContext`, `createElement`), keeping the implementation 100% testable in Node.js without requiring React in core `devDependencies`, while `sync-engine/react` exports `createTypedSyncHooks`, `useSyncEngine`, and `useLiveQuery` directly for `vinext` / React apps.
- **SSR safety:** during `vinext` server rendering (`typeof window === 'undefined'` or `typeof indexedDB === 'undefined'`), `<SyncProvider>` and `useSyncEngine` never touch browser APIs and return stable server snapshots (`ready: false`, `status.state: 'idle'`), initializing on client mount inside `useEffect`.
- **Zero dependency-array footguns in `useLiveQuery(db => ...)`:** evaluates `db => ...` synchronously on a pure `createQueryBuilder(schema)` during render to derive `canonicalQueryKey(query)`, recreating the underlying `LiveQuery` subscription only when the canonical query key actually changes.

## Options Considered

* **Option 1: Pure `defineSyncConfig` + core `engine.watch()` + browser registry + thin `sync-engine/react` hooks (Chosen)**
  * *Pros:* Keeps `sync.config.ts` importable by CLI/SW/client, zero React coupling in `src/core/`, shared IndexedDB handle across components, no manual dependency arrays in `useLiveQuery`, and clean SSR behavior in `vinext`.
  * *Cons:* Adds one small config helper (`defineSyncConfig`) and optional `sync-engine/react` subpath.
* **Option 2: Put `useSyncEngine` directly inside `sync.config.ts`**
  * *Pros:* Single import for client components.
  * *Cons:* Breaks Node.js CLI execution and Service Worker bundling because `sync.config.ts` would import React and `'use client'` hooks.
* **Option 3: Require callers to pass manual React `deps` arrays to `useLiveQuery`**
  * *Pros:* Slightly less code than `canonicalQueryKey`.
  * *Cons:* Easy to cause infinite re-render loops or stale filter values when developers forget a variable in `deps`.

## Consequences

* **Positive:** A `vinext` app mounts `<SyncProvider scope={...} account={...}>` once in a Server Component layout (from CLI-generated `lib/sync.ts`) and calls a single schema-typed hook per component (`useLiveQuery`, `useDatabase`, `useSyncStatus`, or `useSyncEngine`)—getting instant optimistic reads, automatic partial-stream subscriptions, re-render isolation from sync status transitions, automatic Service Worker registration, and clean account isolation.
* **Negative / Trade-offs:** `sync-engine/react` requires React 18+ (`useSyncExternalStore`) as a peer dependency in apps that import it.
* **Implementation:** Implemented in [src/core/config.ts](../../src/core/config.ts), [src/core/engine.ts](../../src/core/engine.ts), [src/client/browser.ts](../../src/client/browser.ts), [src/react/hooks.ts](../../src/react/hooks.ts), [src/react/index.ts](../../src/react/index.ts), [src/compiler/index.ts](../../src/compiler/index.ts), and [src/cli/index.ts](../../src/cli/index.ts), verified by [src/react/hooks.test.ts](../../src/react/hooks.test.ts), [src/compiler/endpoint.test.ts](../../src/compiler/endpoint.test.ts), and [src/cli/index.test.ts](../../src/cli/index.test.ts).
