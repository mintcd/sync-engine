# @mintcd/sync-engine

Zero-dependency offline-first synchronization engine built on a categorical data model with global schema invariants, Cloudflare D1 authoritative remote storage, browser IndexedDB local replicas, reactive live queries, Service Worker background sync, and SSR-safe React / `vinext` bindings.

## Highlights

- **Global schema invariants across cycles:** declare entities, cyclic references, path equations (`equal`), and integer orderings (`lessThanOrEqual`) once in `sync.config.ts`.
- **Server-authoritative optimistic replication with rebase:** precondition-guarded offline mutations (`field` or `row` guards), deterministic SHA-256 retry receipts, Kleene $K_3$ partial-replica validation, and automatic rebase on sync.
- **One unified typed `database.from(...)` API:** identical fluent `select` / `insert` / `update` / `delete` / `transaction` builder across application code, IndexedDB local storage, and Cloudflare D1 remote storage.
- **Multi-tab & background Service Worker sync:** Web Locks serialization, `BroadcastChannel` live updates, Chromium Background Sync (`sync-engine:<scope>`), and transparent in-tab fallback for Safari/Firefox.
- **First-class React / `vinext` ergonomics:** CLI-generated `lib/sync.ts` exporting `<SyncProvider>`, `useLiveQuery`, `useDatabase`, `useSyncStatus`, and `useSyncEngine` with Context re-render isolation and SSR safety.

## Install

```bash
npm install @mintcd/sync-engine
```

Requires Node.js `>=22.18.0` for the CLI (`sync.config.ts` loading) and React `>=18.0.0` (optional peer dependency) if using `@mintcd/sync-engine/react`.

## Quick start (`vinext` + Cloudflare D1)

### 1. Define `sync.config.ts`

```ts
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import { defineSyncConfig } from '@mintcd/sync-engine'

export const schema = defineSchema({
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

export default defineSyncConfig({
  schema,
  framework: 'vinext',
  binding: 'DB',
  endpoint: '/api/sync',
  dbName: 'company-app',
  replica: 'partial',
})
```

### 2. Validate and scaffold with the CLI

```bash
npx sync-engine validate
npx sync-engine init
```

For `framework: 'vinext'`, `init` generates:
- `initial.sql` - Cloudflare D1 DDL (`app_*`, `sync_*`, deferred composite FKs, `__sync_check__`)
- `app/api/sync/route.ts` - App Router `POST` handler backed by `D1RemoteStorage`
- `app/sync-sw.ts` - Service Worker calling `attachSyncWorker(self, ...)`
- `lib/sync.ts` - `'use client'` module exporting schema-typed `{ SyncProvider, useSyncEngine, useLiveQuery, useDatabase, useSyncStatus }`
- `authorize.ts` - fail-closed authorization stub (created only if missing; never overwritten by `--force`)

### 3. Mount `<SyncProvider>` in a Server Component layout

```tsx
// app/(workspace)/layout.tsx (Server Component)
import type { ReactNode } from 'react'
import { SyncProvider } from '../../lib/sync'

export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  return (
    <SyncProvider scope="acme" account="alice">
      {children}
    </SyncProvider>
  )
}
```

### 4. Query and mutate in Client Components

```tsx
'use client'
import { useDatabase, useLiveQuery, useSyncStatus } from '../lib/sync'

export function SalesTeam() {
  const db = useDatabase()
  const { status, sync } = useSyncStatus()
  const employees = useLiveQuery(q =>
    q.from('Employee').select().where('worksIn', '=', 'sales')
  )

  return (
    <div>
      <button onClick={() => sync()}>Sync ({status.state})</button>
      <ul>
        {employees.rows.map(emp => (
          <li key={emp.id}>
            {emp.id}: {emp.values.salary}
            <button onClick={() => db.from('Employee').update({ salary: emp.values.salary + 10 }).whereId(emp.id).exec()}>
              +10
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
```

## Subpath exports

| Subpath                           | Contents                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `@mintcd/sync-engine`             | Core exports (`defineSchema`, `defineSyncConfig`, `createSyncEngine`, projections, query, mutation, database) |
| `@mintcd/sync-engine/schema`      | `defineSchema`, `equal`, `lessThanOrEqual`, `Type`                                                            |
| `@mintcd/sync-engine/projection`  | `projectSQL`, `projectOrderedKV`, `syncArtifacts`                                                             |
| `@mintcd/sync-engine/query`       | Streams, query containment, Kleene $K_3$ evaluator                                                            |
| `@mintcd/sync-engine/mutation`    | Guarded transactions, SHA-256 digests, authoritative commit, rebase                                           |
| `@mintcd/sync-engine/database`    | Unified typed `Database` QueryBuilder                                                                         |
| `@mintcd/sync-engine/storage`     | `D1RemoteStorage`, `IndexedDBLocalStorage`, `compileD1`, binary payload codec                                 |
| `@mintcd/sync-engine/client`      | `HttpSyncClient`, `DirectSyncTransport`, `createBrowserSyncEngine`, `BrowserEngineRegistry`                   |
| `@mintcd/sync-engine/server`      | `handleSyncRequest`, `AuthorizeFn`                                                                            |
| `@mintcd/sync-engine/worker`      | `attachSyncWorker` for Service Workers                                                                        |
| `@mintcd/sync-engine/react`       | `createTypedSyncHooks`, `useSyncEngine`, `useLiveQuery`                                                       |
| `@mintcd/sync-engine/react/hooks` | `createSyncReactHooks` factory for custom React runtimes and testing                                          |
| `@mintcd/sync-engine/compiler`    | `generateD1Migration`, `generateEndpoint`, `generateServiceWorker`, `generateClientHooks`                     |
| `@mintcd/sync-engine/cli`         | Programmatic `runCli`, `validateSchema`, `loadSchemaConfig`                                                   |

## Documentation & Example

- [Using `@mintcd/sync-engine` with `vinext`](./docs/4-guides/vinext-guide.md)
- [Linear code walkthrough](./docs/4-guides/linear-walkthrough.md)
- [Formal data model](./docs/2-architecture/1-formal-model.md) & [Synchronization model](./docs/2-architecture/2-sync-model.md)
- [Runnable local demo (`examples/company-pwa`)](./examples/company-pwa/README.md)

## License

[MIT](./LICENSE)
