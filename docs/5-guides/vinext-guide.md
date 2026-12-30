# Using sync-engine with vinext

This guide walks through integrating `sync-engine` into a **`vinext`** application (Next.js App Router running on Cloudflare Workers with Cloudflare D1) to get offline-first IndexedDB storage, live React queries, background Service Worker sync, and global schema invariants.

To try a runnable local demo without setting up a Cloudflare account first, see [examples/company-pwa](../../examples/company-pwa/README.md).

## Prerequisites

- **Node.js 24+** and **React 18+** (for `useSyncExternalStore`)
- A Cloudflare D1 database binding declared in `wrangler.jsonc` (for example `"binding": "DB"`)
- `@mintcd/sync-engine` installed in your project (`npm install @mintcd/sync-engine`)

```jsonc
// wrangler.jsonc (excerpt)
{
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "company-app",
      "database_id": "<your-d1-database-id>"
    }
  ]
}
```

## 1. Declare `sync.config.ts` once

Create `sync.config.ts` at your project root using `defineSchema` and `defineSyncConfig`. Keep this file pure (no `'use client'` and no React imports) so the **CLI**, **server route**, **Service Worker**, and **`vinext` client components** can all share the exact same file.

```ts
// sync.config.ts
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

## 2. Validate and scaffold with the CLI

Run `validate` to verify your schema across SQL remote, Ordered KV local (complete and partial), and D1 checks, then run `init`:

```powershell
npx sync-engine validate
npx sync-engine init
```

Because `sync.config.ts` sets `framework: 'vinext'`, `init` generates five files without overwriting existing files (pass `--force` to regenerate generated files; `init` **never** overwrites an existing `authorize.ts`):

| File                    | Role                                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `initial.sql`           | Initial Cloudflare D1 DDL (`app_*`, `sync_*`, deferred composite FKs, and `__sync_check__`)                                                                                                                        |
| `app/api/sync/route.ts` | App Router `POST` handler importing `env` from `cloudflare:workers`, your `authorize` function, and `handleSyncRequest()`                                                                                          |
| `app/sync-sw.ts`        | Thin Service Worker entry calling `attachSyncWorker(self, ...)` against `/api/sync`                                                                                                                                |
| `lib/sync.ts`           | `'use client'` module exporting schema-typed `{ SyncProvider, useSyncEngine, useLiveQuery, useDatabase, useSyncStatus }` bound once to `sync.config.ts` (skip with `--no-client`, change path with `--client-out`) |
| `authorize.ts`          | Fail-closed authorization stub (`return false`) created only if missing                                                                                                                                            |

> **Why `init` generates `lib/sync.ts` instead of `app/layout.tsx`:** Root `app/layout.tsx` is a Server Component that owns your app's `<html>`, fonts, CSS, and session lookup, and many apps only want sync inside an authenticated route group (`app/(workspace)/layout.tsx`). Generating `lib/sync.ts` keeps your layouts Server Components and avoids clobbering existing app shells.

## 3. Apply the D1 migration and implement `authorize.ts`

Apply `initial.sql` to your local and remote D1 databases:

```powershell
npx wrangler d1 execute company-app --local --file=initial.sql
npx wrangler d1 execute company-app --remote --file=initial.sql
```

Next, replace the fail-closed stub in `authorize.ts`. Check **every** incoming operation-including retries-using your application's verified session credentials. Only an explicit `true` permits the operation; any other return value or thrown error responds with HTTP `403 Forbidden`.

```ts
// authorize.ts
import type { AuthorizeFn } from '@mintcd/sync-engine/server'
import { verifySessionCookie } from './lib/auth'

export const authorize: AuthorizeFn = async (request, operation, env) => {
  const session = await verifySessionCookie(request.headers.get('cookie'), env)
  if (!session) return false

  // Ensure the signed-in user belongs to the target dataset scope.
  if (!session.allowedScopes.includes(operation.scope)) return false

  // Optionally enforce fine-grained checks per operation kind (query, push, pull, snapshot).
  if (operation.kind === 'push') {
    return operation.transactions.every(tx => tx.meta.scope === operation.scope)
  }
  return true
}
```

> **Security note ([ADR003](../3-decisions/003-projection.md), [ADR010](../3-decisions/010-service-worker.md)):** Prefer same-origin `HttpOnly; Secure; SameSite=Lax` session cookies (`credentials: 'same-origin'`, the default in `HttpSyncClient` and `attachSyncWorker`). Never write passwords, session cookies, or access/refresh tokens into IndexedDB or application records.

## 4. Mount `<SyncProvider>` in a Server Component layout

Bundle `app/sync-sw.ts` to a public root path (such as `/sync-sw.js` via your Vite/vinext build config), then mount `<SyncProvider>` once in your authenticated layout. Notice that `layout.tsx` **stays a Server Component**-only `lib/sync.ts` has `'use client'`-and `<SyncProvider>` automatically registers `/sync-sw.js` on client mount (pass `swUrl={false}` to disable automatic registration, or `swUrl="/custom-sw.js"` for a custom path):

```tsx
// app/(workspace)/layout.tsx (Server Component)
import type { ReactNode } from 'react'
import { SyncProvider } from '../../lib/sync'
import { getVerifiedSession } from '../../lib/auth'

export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const session = await getVerifiedSession()

  return (
    <SyncProvider scope={session.workspaceScope} account={session.accountId}>
      {children}
    </SyncProvider>
  )
}
```

How browser compatibility works automatically:
- **Chromium:** `<SyncProvider>` registers `/sync-sw.js` on mount; tabs post `sync-engine:sync` messages to the Service Worker and register Chromium Background Sync tags (`sync-engine:<scope>`), allowing queued offline edits to finish syncing even after tabs close.
- **Safari / Firefox / unregistered SW:** `SyncEngine` transparently runs the exact same sync loop in-tab under `navigator.locks`, retrying on `online` and `visibilitychange` events.
- **Custom PWA caching:** `attachSyncWorker` listens only to `message` and `sync` events-never `fetch`-so you can import `app/sync-sw.ts` inside an existing static-asset caching Service Worker without conflicts.

## 5. Build live UI components with `lib/sync.ts`

Import only the hook each `'use client'` component needs from `lib/sync.ts`-no repeating `syncConfig`, `scope`, `account`, or calling `useSyncEngine` alongside `useLiveQuery`:

| Hook from `lib/sync`      | Re-renders when…                                                | Use it for…                                           |
| ------------------------- | --------------------------------------------------------------- | ----------------------------------------------------- |
| `useLiveQuery(db => ...)` | Only when **that query's rows or completeness** actually change | Lists, detail views, filtered tables                  |
| `useDatabase()`           | **Never** after initial mount                                   | Write-only buttons, forms, mutations                  |
| `useSyncStatus()`         | Only when `status` (`idle`/`syncing`/counts) or `ready` changes | Header sync badge, "Sync now" button                  |
| `useSyncEngine()`         | When `status` or `conflicts` changes                            | Conflict banners, debug panels, or all-in-one widgets |

`<SyncProvider>` places only stable engine references (`{ schema, scope, engine, ready, database }`) in React Context-never `status` or `conflicts`-so status transitions (`idle → syncing → idle`) **never** trigger unnecessary re-renders in `useLiveQuery()` or `useDatabase()` components. All hooks are SSR-safe during `vinext` server rendering (`ready: false` / `status: 'loading'` until hydration).

```tsx
// app/components/SalesTeam.tsx
'use client'
import { useState } from 'react'
import { useDatabase, useLiveQuery, useSyncEngine } from '../../lib/sync'

export function SyncHeader() {
  // Only this header subscribes to sync status and conflicts.
  const { ready, status, conflicts, clearConflicts, sync } = useSyncEngine()

  return (
    <header>
      <span>
        Sync: {status.state} · seq {status.confirmedSeq} · {status.pendingCount} pending
      </span>
      <button onClick={() => sync()} disabled={!ready}>Sync now</button>
      {conflicts.length > 0 && (
        <div role="alert">
          {conflicts.length} offline edit(s) conflicted during sync and were rolled back.
          <button onClick={() => clearConflicts()}>Dismiss</button>
        </div>
      )}
    </header>
  )
}

export function SeedCompanyButton() {
  // Write-only component: never re-renders when sync status or query results change.
  const db = useDatabase()

  async function seedCompany() {
    // Cyclic graphs (Department.secretary <-> Employee.worksIn) commit atomically in transaction().
    await db.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
      tx.from('Department').insert('eng', { secretary: 'jo', departmentName: 'Engineering' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
      tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
      tx.from('Employee').insert('jo', { manager: 'jo', worksIn: 'eng', salary: 110 })
    })
  }

  return <button onClick={seedCompany}>Seed demo</button>
}

export function SalesTeam() {
  const [department, setDepartment] = useState('sales')
  const db = useDatabase()

  // Live query: reads IndexedDB immediately, auto-subscribes the covering partial stream,
  // skips re-renders when unrelated entities or sync status change, and needs no deps array.
  const employees = useLiveQuery(q =>
    q.from('Employee').select().where('worksIn', '=', department)
  )

  async function raiseSalary(id: string, currentSalary: number) {
    // Default update guard is `field` (fieldEquals on `salary`), so disjoint field edits commute.
    const res = await db
      .from('Employee')
      .update({ salary: currentSalary + 10 })
      .whereId(id)
      .exec()

    if (!res.ok) {
      console.warn('Local validation rejected write:', res.reason)
    }
  }

  return (
    <section>
      <SyncHeader />
      <SeedCompanyButton />
      <select value={department} onChange={e => setDepartment(e.target.value)}>
        <option value="sales">Sales</option>
        <option value="eng">Engineering</option>
      </select>

      {employees.status === 'loading' ? (
        <p>Loading…</p>
      ) : (
        <ul>
          {employees.rows.map(emp => (
            <li key={emp.id}>
              {emp.id} - salary: {emp.values.salary}
              <button onClick={() => raiseSalary(emp.id, emp.values.salary)}>+10</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
```

> **Standalone escape hatch:** If you ever need to bind a single component to a second scope without adding another `<SyncProvider>`, you can still call `useSyncEngine(syncConfig, { scope, account })` and `useLiveQuery(engine, q => ...)` directly from `@mintcd/sync-engine/react`.

### Why `useLiveQuery` needs no dependency array

During render, `useLiveQuery` executes your callback synchronously on a pure `createQueryBuilder(schema)` and hashes the resulting `Query` AST with `canonicalQueryKey()`. Changing `department` from `'sales'` to `'eng'` changes the canonical key and switches subscriptions automatically; re-rendering with the same `department` keeps the existing `LiveQuery` subscription untouched.

## 6. Production checklist

1. **Account switching:** Pass the signed-in user's ID as `account` on `<SyncProvider scope={...} account={...}>`. Changing `account` releases and closes the previous account's IndexedDB (`company-app:<oldAccount>`) and opens the new account's isolated database (`company-app:<newAccount>`).
2. **Conflict UX:** On partial replicas, a local edit whose cross-row constraint references uncached records evaluates to Kleene `unknown` and is admitted optimistically offline; if D1 rejects it on sync, rebase restores the confirmed value automatically and pushes a `ConflictEvent` into `conflicts` (via `useSyncEngine()`). Surface conflicts in a toast or banner rather than silently dropping feedback.
3. **Log compaction (Cloudflare Cron Trigger):** `sync_change` grows with writes. Schedule a periodic Worker cron job calling `new D1RemoteStorage(env.DB, schema).compact(scope, throughSeq)` to prune old change payloads. Any offline client whose `confirmedSeq` falls below `minRetainedSeq` automatically recovers via paginated snapshot fallback (`resyncRequired: true`) and rebases its surviving pending queue.
4. **Regenerating after schema changes:** After updating `sync.config.ts`, run `npx sync-engine validate` and `npx sync-engine generate endpoint --framework vinext --out app/api/sync/route.ts --force` (and `generate sw` - `lib/sync.ts` imports `sync.config.ts` directly so it picks up schema edits automatically unless you move it with `npx sync-engine generate client --out <path>`). For existing production D1 databases, write explicit `ALTER TABLE` SQL migrations rather than re-running `initial.sql`.

## Further reading

- [Linear code walkthrough](./linear-walkthrough.md) - full architecture from `defineSchema` to CLI
- [Synchronization model](../2-architecture/2-sync-model.md) - formal guarantees, Kleene $K_3$, rebase, and compaction
- [ADR010 - Service Worker](../3-decisions/010-service-worker.md) and [ADR011 - Live queries & React hooks](../3-decisions/011-live-queries-and-react.md)
