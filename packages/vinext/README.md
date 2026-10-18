# @mintcd/sync-engine-vinext

Generate a typed offline-first client, Vinext endpoint and Cloudflare D1
authority from `wrangler.jsonc` and a shared logical schema. Optional PWA
configuration adds the service worker, public shell build and registration.

This guide describes Vinext package 1.0.0 with core `@mintcd/sync-engine` 2.2.0.
Install the integration; it includes the core engine as a dependency:

```sh
npm install @mintcd/sync-engine-vinext
```

Create `sync-engine.config.ts` in the application root for configuration
completion and literal schema inference:

```ts
import { defineSyncConfig } from "@mintcd/sync-engine-vinext/config";

export default defineSyncConfig({
  version: 1,
  appId: "notes",
  contractVersion: "notes/1",
  wrangler: { config: "wrangler.jsonc", binding: "DB" },
  collections: {
    notes: {
      fields: {
        id: { type: "string" },
        title: { type: "string" },
        folderId: { type: "string" },
        archived: { type: "boolean" }
      },
      primaryKey: ["id"],
      indexes: { byFolder: ["folderId"] }
    }
  }
});
```

`sync-engine.config.json` remains supported as plain JSON/JSONC data. The CLI
and Vite plugin discover a single default TS or JSON file automatically; if both
exist, select one with `--config` or the plugin's `config` option. TypeScript
configuration and its imports execute as trusted build-time code; JSON does not.

Keep your existing Vinext Cloudflare deployment plugins and add generation
before `vinext()`:

```ts
import { syncEngineVinext } from "@mintcd/sync-engine-vinext/vite";

// Within your existing Vite configuration:
plugins: [syncEngineVinext(), vinext(), /* existing platform plugins */]
```

The installed CLI also supports explicit generation and drift checks:

```sh
npx sync-engine-vinext generate
npx sync-engine-vinext generate --check
npx sync-engine-vinext types --wrangler wrangler.jsonc
```

The generated `sync/server.ts` scaffold is application-owned and rejects
requests until you implement authentication, stream authorization and your
Origin/CSRF policy. Apply the generated initial SQL migration through your
normal deployment workflow. Generation never applies it or changes Wrangler.

Client Components and the browser-only offline entry use the generated factory:

```ts
import { createSyncEngine, logoutSync } from "./sync/client.generated";

// After authenticating the account; omit initialize for ordinary recovery.
const engine = await createSyncEngine({
  accountId: "alice", streamId: "alice/notes", initialize: true,
});

await engine.from("notes").insert({
  id: "note-1", title: "Offline draft", folderId: "inbox", archived: false,
});
await engine.from("notes").update(["note-1"], { title: "Updated draft" });

const page = await engine.from("notes")
  .select("id", "title")
  .where("folderId", "eq", "inbox")
  .limit(50)
  .execute();

await engine.sync();
const status = await engine.status();
await engine.close();
await logoutSync(); // Disable the replica and retain its local work.
```

Table names, columns, predicate values, primary keys, mutations and selected
results receive TypeScript inference. Queries read local optimistic records;
writes return after durable local enqueue. Server policy makes the final
decision. Only supported declared index intervals are accepted by `.where()`.

Signing back into the same retained account/stream with `initialize: true`
resumes its identity and pending work. After intentional deletion with
`logoutSync({ deleteData: true })`, explicitly use `initialize: true,
freshStart: true`. Lost storage is otherwise reported as a recovery failure.
Generated sessions require IndexedDB and Web Locks, including when PWA support
is disabled. The portable core remains available for custom composition.

Explicit schema discovery can reduce initial schema entry:

```sh
npx sync-engine-vinext discover --wrangler wrangler.jsonc --binding DB --table notes --local --out sync-schema.draft.json
```

Install Wrangler in the application first. Add `--env staging` for a named
environment, and explicitly select `--remote` instead of `--local` to inspect
its remote database. Discovery reads only allowlisted table metadata and returns
a draft requiring review. It does not adopt existing tables/data, infer
authentication, or run during generation/build. SQLite affinities need logical
overrides for ambiguous values and constraints.

PWA setup requires an application-owned browser entry, manifest and public
icons. The Vite integration builds the worker and public assets, registers the
worker in production, and retains foreground synchronization as a fallback.
Background scheduling is best effort. Full setup and API documentation live in
the repository's `docs/vinext-package.md` and `docs/pwa-api.md`.

Runtime exports: `.`, `/client`, `/worker`, `/server` and `/discovery`.
`/config` supplies the typed configuration helper; `/node` and `/vite` provide
build tooling. Vinext tooling requires Node `^20.19.0 || >=22.12.0`; the tested
PWA build range is Vite `>=8.3.4 <9` with Vinext 1.2.1. Loading TS configuration
requires the application's Vite installation; JSON generation does not load Vite.
