# sync-engine Documentation

The `sync-engine` package is a library that enables developers to build offline-first Progressive Web Applications (PWAs) with strong schema invariants and eventual convergence across devices, with the remote database as the authoritative source of truth.

## Start here

- **[vinext user guide](./4-guides/vinext-guide.md):** Step-by-step guide to building an offline-first `vinext` (Cloudflare Workers + D1 + React) PWA with `defineSyncConfig`, `sync-engine init`, `useSyncEngine`, and `useLiveQuery`.
- **[Runnable example](../examples/company-pwa/README.md):** Self-contained local D1 + browser PWA + Service Worker demo (`node examples/company-pwa/dev.ts`).
- **[Linear code walkthrough](./4-guides/linear-walkthrough.md):** Traces one cyclic schema from `defineSchema()` through projection, Kleene $K_3$ evaluation, guarded rebase, D1/IndexedDB adapters, the HTTP sync Worker, `SyncEngine`, Service Worker, React hooks, and the CLI.
- **Formal foundations:**
  - [Data model](./2-architecture/1-formal-model.md) — categorical schemas, UUID-indexed instances, path equations, scalar predicates, and projection correctness.
  - [Synchronization model](./2-architecture/2-sync-model.md) — invariant confluence, server-authoritative optimistic replication with rebase, precondition-guarded transactions, stream-defined partial views, compaction horizons, and multi-store blob boundaries.
- **Requirements & use cases:** [SRS](./1-requirements/srs.md) and [Use Cases](./1-requirements/use-cases.md).
- **Architecture Decision Records (ADRs):**
  - [ADR001 — Formal model specification](./3-decisions/001-formal-model-specification.md)
  - [ADR002 — Configuration](./3-decisions/002-configuration.md)
  - [ADR003 — Storing application data and sync artifacts](./3-decisions/003-projection.md)
  - [ADR004 — Query, stream coverage, and three-valued constraint evaluation](./3-decisions/004-query-and-streams.md)
  - [ADR005 — Precondition-guarded transactions, digests, and rebase](./3-decisions/005-mutations-and-rebase.md)
  - [ADR006 — Unified typed QueryBuilder](./3-decisions/006-query-builder.md)
  - [ADR007 — Storage adapter contracts (Cloudflare D1 and IndexedDB)](./3-decisions/007-storage-adapters.md)
  - [ADR008 — Wire protocol, SyncEngine, and framework compiler boundary](./3-decisions/008-wire-protocol-and-engine.md)
  - [ADR009 — Developer CLI](./3-decisions/009-cli.md)
  - [ADR010 — Service Worker background synchronization and CLI generation](./3-decisions/010-service-worker.md)
  - [ADR011 — Shared sync config, reactive live queries, and React/vinext bindings](./3-decisions/011-live-queries-and-react.md)

## Overview

Browsers provide persistent local storage such as `IndexedDB`, `LocalStorage`, `Cache API`, and `OPFS` [^1] (local databases), while platforms such as Cloudflare provide remote storage including `D1`, `R2`, and `KV` (remote databases). Each PWA instance maintains a local copy (complete or stream-defined partial cache), applies optimistic mutations locally while offline, and synchronizes with the authoritative remote store via push, pull, and rebase when the network is available.

[^1]: https://web.dev/articles/storage-for-the-web
