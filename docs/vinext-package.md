# Vinext package setup and API

`@mintcd/sync-engine-vinext` composes the portable engine for a Vinext application
using IndexedDB locally and a D1-backed authority on the server. A logical schema
and Wrangler configuration generate the model, typed client factory, endpoint,
D1 mapping and optional PWA wiring.

API versions: core 2.2.0 and Vinext package 1.0.0. See
[requirements](requirements/vinext-package.md)
and [ADR-0008](adr/0008-vinext-package-and-schema-driven-client.md).

## Install and platform setup

Install the dedicated integration; its dependency includes the core engine:

```sh
npm install @mintcd/sync-engine-vinext
npm install --save-dev wrangler
```

The application needs its normal working Vinext/Cloudflare Vite setup. This
package reads `wrangler.jsonc`; it does not initialize or replace that platform
setup. Current Vinext also offers `cloudflare.config.ts`; this package's binding
validation targets Wrangler JSON/JSONC explicitly. Generated server modules use
`env` from `cloudflare:workers`, so run the server environment in workerd through
the application's Cloudflare integration. The tested PWA build range is Vite
`>=8.3.4 <9` with Vinext 1.2.1. Vinext tooling requires Node
`^20.19.0 || >=22.12.0`; the portable core keeps its Node 20+ baseline.

Wrangler remains application-owned. Its D1 configuration might include:

```jsonc
{
  // Preserve the application's existing worker, assets and compatibility options.
  "d1_databases": [{
    "binding": "DB",
    "database_name": "notes",
    "database_id": "YOUR_EXISTING_DATABASE_ID",
    "migrations_dir": "migrations"
  }]
}
```

For a named environment, declare its own `d1_databases` and set the matching
`wrangler.environment` in the sync configuration. A missing staging binding
fails; it cannot silently select the top-level database. Generation validates
configuration without connecting to a remote database.

## Declare the logical model

Create `sync-engine.config.ts` in the application root for configuration
completion and literal schema inference:

```ts
import { defineSyncConfig } from "@mintcd/sync-engine-vinext/config";

export default defineSyncConfig({
  version: 1,
  appId: "notes",
  contractVersion: "notes/1",
  wrangler: { config: "wrangler.jsonc", binding: "DB" },
  replicaKeys: ["main"],
  collections: {
    notes: {
      fields: {
        id: { type: "string" },
        title: { type: "string" },
        folderId: { type: "string" },
        archived: { type: "boolean" },
        priority: { type: "number", optional: true },
        color: { type: "string", nullable: true, enum: ["red", "blue"] }
      },
      primaryKey: ["id"],
      indexes: { byFolder: ["folderId"] }
    }
  }
});
```

`defineSyncConfig` validates the object and preserves literal collection, field
and index names, including IDE suggestions for keys and index field tuples.
The generated model and client retain those types without handwritten generic
arguments. Trusted local helper modules may be imported from the TS config.

The same object is supported in `sync-engine.config.json` as JSON/JSONC, without
import/export statements. JSON is parsed as data and never evaluated. The CLI
and plugin discover one default TS or JSON configuration automatically. If both
files exist, select one explicitly with `--config sync-engine.config.ts` or the
plugin's `config` option. Loading a TS configuration uses the application's Vite
installation and executes the module and its imports as trusted build-time code;
configuration modules are never loaded by browser or service-worker code.
JSON-only generation does not load Vite.

Supported field types are `string`, `number` and `boolean`; numeric values must
be finite. `optional` permits an absent field, `nullable` permits `null`, and
`enum` restricts scalar values. Primary keys are tuples of required nonnullable
string/number fields. Secondary indexes declare ordered string/number field
tuples; optional/null indexed values omit that row from the index. Boolean keys,
joins, relations and nested JSON fields are not part of this first CRUD schema.

Optional top-level settings include `schemaVersion`, `appDirectory` (`app` or
`src/app`), `endpoint` (default `/api/sync`) and `serverModule` (default
`sync/server.ts`). `appId` selects storage/table namespaces; keep it stable for
an existing installation. Contract/schema changes require an explicit migration
plan rather than an automatic reset.

## Generate and type-check

Add the plugin before `vinext()` in the existing Vite configuration:

```ts
import { syncEngineVinext } from "@mintcd/sync-engine-vinext/vite";

// Keep the platform plugins and options already configured by the application.
plugins: [syncEngineVinext(), vinext(), /* existing platform plugins */]
```

Generation runs before route discovery. During development, changing the sync
or Wrangler configuration, or a tracked local TS-config dependency, restarts
Vite and regenerates sources. The CLI uses
the same generation path:

```sh
npx sync-engine-vinext generate
npx sync-engine-vinext generate --dry-run
npx sync-engine-vinext generate --check
npx sync-engine-vinext types --wrangler wrangler.jsonc
```

`--root` selects the application root; `--config` selects its relative sync
configuration file. TypeScript may default-export the configured object or a
config function returning it; call `defineSyncConfig` on the returned object.
The plugin supplies Vite's actual command/mode; the standalone CLI defaults to
`build`/`production`. Dry-run reports proposed changes, and check exits nonzero on
drift or conflicts. The `types` command delegates to the project's installed
Wrangler; add `--env staging` when needed. Include Wrangler's generated runtime
declarations in the application's TypeScript configuration. They type `Env` and
`env.DB`; the generated literal model types tables and rows.

Generation creates the initial migration under the binding's `migrations_dir`.
Apply that migration through the application's normal local/remote deployment
workflow. Neither generation nor the Vite plugin applies migrations. A later
configuration that would change the initial migration is rejected; review a
separate schema-evolution migration instead of rewriting applied SQL.

## Generated modules and ownership

| File | Imports and responsibility |
| --- | --- |
| `sync/model.generated.ts` | Core `defineCrudModel`; literal definition and shared model |
| `sync/runtime.generated.ts` | Public app ID, endpoint, contract and replica keys |
| `sync/endpoint.generated.ts` | Public endpoint compatibility configuration |
| `sync/client.generated.ts` | Package `/client`, model and runtime; exports typed `createSyncEngine`, `logoutSync` and `Engine` |
| `sync/d1.generated.ts` | Server-only collection mappings and table prefix |
| `sync/server.generated.ts` | `cloudflare:workers`, package `/server`, mappings/model and application hooks |
| `app/api/sync/route.ts` | Delegates POST to the generated handler; path follows app/endpoint configuration |
| `sync/server.ts` | Application-owned identity/authorization and policy hooks, created once |
| `migrations/0001_sync_notes.sql` | Application-owned initial SQL migration; actual name follows app ID |
| `sync/worker-options.generated.ts` | PWA only: package `/worker`, model and runtime |
| `sync/worker.generated.ts` | PWA only: core worker host/cache and generated worker options |
| `sync/register.generated.ts` | PWA only: registration called by the production Vite integration |

Generated sources use the existing ownership marker and manifest. Modified
generated files cause a conflict before any partial update. Server hooks and
migrations become application-owned immediately and are never overwritten or
deleted by regeneration. The same executor supplies lock, journal, rollback and
safe-path protections as the [core generator](vinext-generation.md).

The page and worker import one model. Their common package session helper opens
the same IndexedDB replica and transport, acquires the durable registry lease,
and drains native writes before releasing it. Server hooks and D1 mappings are
absent from the browser and service-worker import graph.

## Authenticate and customize authority decisions

The initial `sync/server.ts` deliberately returns an error until configured.
Implement identity, stream authorization and Origin/CSRF handling with the
application's existing session system. For the schema above, an example is:

```ts
import { SyncHttpError } from "@mintcd/sync-engine/transport/http-server";
import type { ResolvedSyncContext, SyncRequestScope } from "@mintcd/sync-engine/transport/http-server";
import { createCrudPolicy } from "@mintcd/sync-engine/records";
import { model } from "./model.generated";
import { authenticateSession } from "../auth/server"; // Application-owned.

type Context = { readonly accountId: string };

export async function resolveContext(
  request: Request,
  scope: SyncRequestScope,
): Promise<ResolvedSyncContext<Context>> {
  const session = await authenticateSession(request);
  if (!session) throw new SyncHttpError(401, "unauthenticated", "Sign in.");
  if (request.headers.get("origin") !== new URL(request.url).origin) {
    throw new SyncHttpError(403, "origin-denied", "Origin denied.");
  }
  if (scope.streamId !== `${session.accountId}/notes`) {
    throw new SyncHttpError(403, "stream-denied", "Stream denied.");
  }
  return { streamId: scope.streamId, context: { accountId: session.accountId } };
}

export const policy = createCrudPolicy(model);
```

The browser's `accountId` only selects local state. The server establishes its
own trusted identity. The generated transport sends same-origin cookies; no
bearer token is generated or stored automatically. Cookie expiration preserves
queued work and reports an access failure until a later authorized sync.

The default CRUD policy rejects duplicate inserts and updates to missing rows,
and merges field patches against the current confirmed record. Different-field
changes survive; same-field changes follow authority order. To normalize the
canonical title in this example, replace its policy export with:

```ts
const decide = createCrudPolicy(model);
export const policy: typeof decide = (view, proposal, context) => {
  const result = decide(view, proposal, context);
  if (result.status !== "accepted" || result.operation.type !== "put") return result;
  const title = result.operation.row.title.trim();
  if (!title) {
    return { status: "rejected", reason: { code: "invalid-title", message: "A title is required." } };
  }
  return {
    ...result,
    operation: {
      ...result.operation,
      row: { ...result.operation.row, title },
    },
  };
};
```

The authority validates and commits that result to D1. The client reconciles its
optimistic title with the canonical value, or exposes the application's rejection
through resolution notices. Policies can return application-defined bounded
rejection codes/messages. Custom domain workflows can use the portable core's
explicit model/policy APIs; the CRUD helper does not infer business rules or
authorization.

## Use the typed client

Create the engine in browser code after authentication:

```ts
import { createSyncEngine } from "./sync/client.generated";

const engine = await createSyncEngine({
  accountId: "alice",
  streamId: "alice/notes",
  initialize: true,
});

await engine.from("notes").insert({
  id: "note-1", title: "Draft", folderId: "inbox", archived: false, color: null,
});
await engine.from("notes").update(["note-1"], { title: "Revised draft" });

const query = engine.from("notes")
  .select("id", "title")
  .where("folderId", "eq", "inbox")
  .limit(50);

const page = await query.execute();
if (page.nextCursor) {
  const nextPage = await query.cursor(page.nextCursor).execute();
}

await engine.sync();
const status = await engine.status();
const unsubscribe = engine.subscribe(snapshot => renderSyncState(snapshot));
// Later:
unsubscribe();
await engine.close();
```

`renderSyncState` is application UI code. Table names, fields, predicate values,
CRUD inputs and selected result fields retain IDE inference. Primary-key tuples
are inferred for CRUD mutations; primary keys cannot be patched. Builders are
immutable. `.get(key)` reads a local row and `.delete(key)` enqueues deletion.

Queries require `.execute()`. `.where()` accepts `eq`, `gt`, `gte`, `lt` and `lte`
with string/number values only when the predicates describe a supported primary
or declared secondary-index interval. `.index(name)` selects an index explicitly;
raw `.prefix()`, `.lower()` and `.upper()` use portable key tuples. Unsupported
filters fail rather than scanning unbounded data. `.select()` projects decoded
rows; it does not reduce physical storage reads. See the [client API](client-api.md).

Reads include pending optimistic changes. Mutation completion means the intent
was saved durably; inspect sync status and resolution notices for canonical
acceptance/rejection. Automatic startup, mutation and reconnect scheduling
defaults to enabled. Set `autoSync: false` to control explicit runs; pass
`syncOptions` to bound run/retry behavior.

## Bootstrap, recovery and logout

Use `initialize: true` after a trusted application sign-in/bootstrap. Ordinary
page and offline recovery should omit it. Existing replicas retain their client
identity; missing storage fails explicitly rather than resetting sequence state.

```ts
import { createSyncEngine, logoutSync } from "./sync/client.generated";

await logoutSync(); // Disable, drain active sessions and retain local data.

// After signing back into the same account/stream:
const resumed = await createSyncEngine({
  accountId: "alice", streamId: "alice/notes", initialize: true,
});
// The retained identity, pending edits and resolutions are reused.
```

To intentionally remove local data:

```ts
await logoutSync({ deleteData: true });
// After authenticating again, explicitly acknowledge the new replica:
const fresh = await createSyncEngine({
  accountId: "alice", streamId: "alice/notes", initialize: true, freshStart: true,
});
```

`freshStart` selects a new identity and store; use it only after deciding to
discard or replace retained state. It does not recover pending edits from the
old store. Account/stream switching first requires logout. Each configured
replica key represents one active account/stream slot; this is not an account
catalog. Generated sessions require IndexedDB and Web Locks even without PWA
configuration. Applications needing another lifecycle can compose the portable
core directly.

## Enable the PWA

Add this `pwa` property to the sync configuration:

```json
{
  "pwa": {
    "offlineEntry": "offline/entry.tsx",
    "scope": "/",
    "navigationPaths": ["/notes"],
    "manifest": {
      "id": "/notes",
      "name": "Notes",
      "shortName": "Notes",
      "startUrl": "/notes",
      "scope": "/",
      "display": "standalone",
      "icons": [
        { "src": "/icons/notes-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
        { "src": "/icons/notes-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" }
      ]
    }
  }
}
```

Create real icons under `public/icons` and a browser-only `offline/entry.tsx`
that mounts the application's local UI. It can reuse Client Components and
the generated engine; it must not require SSR/RSC responses or server actions
for an offline cold launch. The application supplies its account-selection UI
and durable account/bootstrap information. PWA entries do not need a separate
handwritten worker model or replica/session factory.

The plugin bundles the generated worker, public offline shell, reachable lazy
chunks/CSS and declared assets. It injects registration into the production
Vinext browser entry. No import registers a worker and development does not
install one automatically. Pages query/write IndexedDB, wake the worker after
commits, and fall back to foreground sync when needed. The worker opens the
same enabled replica and performs prepare, HTTP exchange and reconciliation
under `waitUntil()`.

Only public shell/build assets are cached. Domain records stay in IndexedDB;
API/auth/session/private SSR/RSC responses do not enter the shell cache.
Offline readiness requires a completed shell cache, compatible controlling
worker and initialized local replica. Background execution remains best effort,
and browser storage can be evicted. See the [PWA setup/API](pwa-api.md) for scope,
update, existing-worker and capability boundaries.

## Discover an existing D1 schema explicitly

To reduce initial declaration work, inspect only named application tables:

```sh
npx sync-engine-vinext discover --wrangler wrangler.jsonc --binding DB --table notes --local --out sync-schema.draft.json
```

Repeat `--table` to allowlist additional tables. Add `--env staging` to select
that environment. Inspect a remote database only by replacing `--local` with
an explicit `--remote`; there is no implicit location selection. The command
uses Wrangler already installed in the application and its existing local
authentication. Credentials stay in Wrangler's normal local configuration.
No remote discovery is claimed as executed by this implementation's local
checks.

The output includes `sourceTables`, draft `collections`, `warnings`,
`unresolved` entries and metadata declaring `reviewRequired: true`,
`rowsRead: false` and `writesPerformed: false`. It is a draft, not a complete
sync configuration. Review the metadata, resolve unsupported fields and merge
the logical declarations into the authored configuration. Normal generate,
dev and build commands never perform discovery.

Discovery reads metadata PRAGMAs, not application rows. It excludes system and
sync-storage tables, preserves column/key order, and imports only supported
ordinary nonunique ascending BINARY indexes. It reports ambiguous declared
types, numeric precision, generated columns, defaults, nullable keys, unique or
partial/expression/collated indexes and foreign keys for review. SQL defaults
and constraints do not automatically become offline behavior. SQLite TEXT can
still represent dates, UUIDs or JSON, and INTEGER can encode a boolean; logical
overrides remain necessary even when the affinity has a basic scalar mapping.

Programmatic discovery has two levels:

```ts
import { discoverD1Schema } from "@mintcd/sync-engine-vinext/discovery";
import { discoverConfiguredD1 } from "@mintcd/sync-engine-vinext/node";

const draft = await discoverD1Schema({
  tables: ["notes"],
  query: sql => applicationMetadataConnection.query(sql),
});

const configuredDraft = await discoverConfiguredD1({
  root: process.cwd(), wrangler: "wrangler.jsonc", binding: "DB",
  location: "local", tables: ["notes"],
});
```

The first query port is application-owned and returns metadata row objects.
The second validates the configured binding/environment and invokes the local
Wrangler binary. Discovery does not infer authentication, stream/tenant
boundaries or merge policy.

Adopting existing data is separate and remains proposed. The current D1 adapter
uses sync-managed collection tables with `__sync_*` columns and history/decision
metadata. Discovery does not attach arbitrary existing SQL tables or copy their
rows. A future adoption flow needs explicit mappings plus canonical import or a
supported snapshot/bootstrap protocol so fresh clients receive existing data.
Authority-only sequence-zero rows are not a substitute for that delivery path.

## Package boundaries

| Export | Intended environment |
| --- | --- |
| `@mintcd/sync-engine-vinext` and `/client` | Browser engine factory and local lifecycle |
| `/worker` | Service-worker session/options composition |
| `/server` | D1 authority and HTTP composition |
| `/discovery` | Explicit metadata discovery through a caller-owned query port |
| `/config` | Typed `defineSyncConfig` helper; no file loading or database access |
| `/node` | File generation, configured discovery and Wrangler type generation |
| `/vite` | Vinext generation and optional PWA build integration |

Prefer importing the generated client factory in applications: its literal
model is what supplies complete IDE inference without handwritten generic
arguments.

## Local verification evidence

Checks of this implementation include generated-client positive/negative type
tests, safe generation and environment selection, native workerd/D1 execution
of the generated route and server composition, authority transformations,
concurrent field merges, rejection recovery and fresh-client canonical pull.

`npm run check` passes 574 tests and strict browser, WebWorker and Workers type
consumers. Native checks pass 9 IndexedDB cases, 15 existing Vinext cases,
16 PWA cases and 7 dedicated-package cases in Chromium 155.0.8059.80. The
dedicated cases load the typed TS config and cover generated worker-owned CRUD, indexed projection, cold
offline launches, retained edits, reconnection and account isolation. Run
`npm run test:vinext-package` for that production fixture. Clean tarball consumers
also verify all public imports, declaration/source maps and browser dependency
boundaries. These counts describe local evidence, not cross-browser guarantees.

An isolated local project also exercised the actual installed Wrangler CLI
(4.151.1): discovery produced a metadata draft without changing the source row,
`types` emitted official Worker binding declarations, and the generated route
and client compiled against those declarations. No remote D1 database was
contacted for these checks. These checks verify the local package artifacts;
a deployed Cloudflare application requires separate validation.
