import type { SyncVinextConfig } from "@mintcd/sync-engine-vinext/config";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { build } from "vite";
import { Miniflare } from "miniflare";
import { generateSyncVinext } from "@mintcd/sync-engine-vinext/node";
import { createSyncEngine } from "@mintcd/sync-engine/client";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { defineCrudModel, crudCollections, installRecordBootstrap, openRecordReplica } from "@mintcd/sync-engine/records";
import { HttpSyncTransportError, createHttpSyncTransport } from "@mintcd/sync-engine/transport/http-client";

const config = {
  version: 1, appId: "native", contractVersion: "native-notes/1", wrangler: { binding: "DB" },
  collections: { notes: {
    fields: { id: { type: "string" }, title: { type: "string" }, folderId: { type: "string" }, archived: { type: "boolean" }, score: { type: "number", optional: true } },
    primaryKey: ["id"], indexes: { byFolder: ["folderId"] },
  } },
} as const satisfies SyncVinextConfig;
const model = defineCrudModel({ contractVersion: config.contractVersion, collections: config.collections });
const origin = "https://generated.example";
const streamId = "alice/notes";

async function fixture(t: TestContext) {
  const base = path.resolve(".tmp/vinext-package-server");
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, "app-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), base);
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(root, "wrangler.jsonc"), JSON.stringify({ d1_databases: [{ binding: "DB", database_name: "native-test", database_id: "fixture-only" }] }));
  assert.equal((await generateSyncVinext({ root, config })).ok, true);
  const migration = await fs.readFile(path.join(root, "migrations/0001_sync_native.sql"), "utf8");
  // Test-only maintenance routes keep synchronous D1 calls inside workerd.
  await fs.writeFile(path.join(root, "entry.ts"), `
import { env } from "cloudflare:workers";
import { GET, POST } from "./app/api/sync/route";
export default { async fetch(request: Request) {
  const pathname = new URL(request.url).pathname;
  if (pathname === "/__fixture/migrate") {
    await env.DB.exec(${JSON.stringify(migration)});
    return Response.json({ migrated: true });
  }
  if (pathname === "/__fixture/inspect") {
    const rows = await env.DB.prepare('SELECT title, archived, score FROM se_native_notes ORDER BY __sync_key').all();
    const streams = await env.DB.prepare('SELECT COUNT(*) AS count FROM se_native_streams').all();
    const entries = await env.DB.prepare('SELECT COUNT(*) AS count FROM se_native_canonical').all();
    const decisions = await env.DB.prepare('SELECT COUNT(*) AS count FROM se_native_decisions').all();
    return Response.json({ rows: rows.results, streams: streams.results[0].count, entries: entries.results[0].count, decisions: decisions.results[0].count });
  }
  return pathname === "/api/sync" ? (request.method === "GET" ? GET(request) : POST(request)) : new Response("Missing", { status: 404 });
} };
`);
  return root;
}

async function runtime(t: TestContext, root: string) {
  await build({
    root, configFile: false, logLevel: "silent",
    build: {
      ssr: path.join(root, "entry.ts"), outDir: path.join(root, "worker-build"), emptyOutDir: true,
      target: "es2022", minify: false,
      rollupOptions: { external: ["cloudflare:workers"], output: { entryFileNames: "worker.mjs", codeSplitting: false } },
    },
    ssr: { noExternal: true, target: "webworker" },
  });
  const mf = new Miniflare({
    modules: true, scriptPath: path.join(root, "worker-build/worker.mjs"),
    d1Databases: ["DB"], compatibilityDate: "2026-08-06", cf: false, host: "127.0.0.1",
  });
  t.after(() => mf.dispose());
  // Miniflare's Undici response uses a separate declaration of the Fetch API.
  const fetch: typeof globalThis.fetch = (url, init) => mf.dispatchFetch(String(url), init as Parameters<Miniflare["dispatchFetch"]>[1]) as unknown as Promise<Response>;
  assert.equal((await fetch(`${origin}/__fixture/migrate`)).status, 200);
  return { mf, fetch, inspect: async () => (await fetch(`${origin}/__fixture/inspect`)).json() as Promise<{ rows: { title: string; archived: number; score: number | null }[]; streams: number; entries: number; decisions: number }> };
}

async function client(t: TestContext, fetch: typeof globalThis.fetch, clientId: string, { authorized = true, stream = streamId, requestOrigin = origin } = {}) {
  const database = createMemoryRecordDatabase({ streamId: stream, schema: model.schema });
  const replica = await openRecordReplica({ database, clientId, model });
  const transport = createHttpSyncTransport({
    url: `${origin}/api/sync`, streamId: stream, model, fetch,
    headers: { origin: requestOrigin, ...(authorized ? { cookie: "session=alice" } : {}) },
  });
  const engine = await createSyncEngine({ replica, transport, collections: crudCollections(model), autoSync: false,
    syncOptions: { retry: { maximumRetries: 0 } },
  });
  t.after(() => engine.close());
  return engine;
}

test("generated route and server composition run native D1 with fail-closed auth, field merges and fresh-client pull", { timeout: 60_000 }, async t => {
  const root = await fixture(t);
  const closed = await runtime(t, root);
  const unconfigured = await client(t, closed.fetch, "unconfigured");
  await assert.rejects(unconfigured.sync(), error => error instanceof HttpSyncTransportError && error.httpStatus === 503);
  assert.equal((await closed.inspect()).streams, 0, "the generated authentication scaffold must fail before opening an authority stream");
  await unconfigured.close();

  // The fixture supplies the application-owned security and policy hooks. All
  // binding, mapping, model, authority, HTTP and route wiring remains generated.
  await fs.writeFile(path.join(root, "sync/server.ts"), `
import { SyncHttpError } from "@mintcd/sync-engine/transport/http-server";
import { createCrudPolicy } from "@mintcd/sync-engine/records";
import type { SyncModel } from "../app/api/sync/route";
export function resolveContext(request, scope) {
  if (request.headers.get("cookie") !== "session=alice") throw new SyncHttpError(401, "unauthenticated", "Sign in.");
  if (scope.streamId !== "alice/notes" || request.headers.get("origin") !== ${JSON.stringify(origin)}) throw new SyncHttpError(403, "forbidden", "Stream or origin denied.");
  return { streamId: scope.streamId, context: { accountId: "alice" } };
}
export function createPolicy(model: SyncModel) {
  const decide = createCrudPolicy(model);
  return (view, proposal, context) => {
    if (context.accountId !== "alice") throw new Error("Trusted authorization context was lost.");
    const decision = decide(view, proposal, context);
    if (decision.status !== "accepted" || decision.operation.type !== "put") return decision;
    return { ...decision, operation: { ...decision.operation, row: { ...decision.operation.row, title: decision.operation.row.title.trim() } } };
  };
}
`);
  const server = await runtime(t, root);
  const unauthorized = await client(t, server.fetch, "unauthorized", { authorized: false });
  await unauthorized.from("notes").insert({ id: "private", title: "Private", folderId: "inbox", archived: false });
  await assert.rejects(unauthorized.sync(), error => error instanceof HttpSyncTransportError && error.code === "access" && error.httpStatus === 401);
  assert.equal((await unauthorized.status()).replica.pendingCount, 1);
  const forbidden = await client(t, server.fetch, "forbidden", { stream: "bob/notes" });
  await assert.rejects(forbidden.sync(), error => error instanceof HttpSyncTransportError && error.httpStatus === 403);
  const foreign = await client(t, server.fetch, "foreign", { requestOrigin: "https://foreign.example" });
  await assert.rejects(foreign.sync(), error => error instanceof HttpSyncTransportError && error.httpStatus === 403);
  assert.equal((await server.inspect()).streams, 0, "identity, stream and origin denial must precede authority initialization");

  const snapshotUrl = (stream = streamId, contract = model.contractVersion) => `${origin}/api/sync?${new URLSearchParams({ bootstrap: "1", protocolVersion: "1", contractVersion: contract, streamId: stream })}`;
  for (const [url, headers, expected] of [
    [snapshotUrl(), { origin }, 401],
    [snapshotUrl("bob/notes"), { origin, cookie: "session=alice" }, 403],
    [snapshotUrl(), { origin: "https://foreign.example", cookie: "session=alice" }, 403],
    [snapshotUrl(streamId, "other/contract"), { origin, cookie: "session=alice" }, 409],
    [snapshotUrl() + "&streamId=duplicate", { origin, cookie: "session=alice" }, 400],
  ] as const) {
    for (const method of ["GET", "POST"]) {
      const response = await server.fetch(url, { method, headers });
      assert.equal(response.status, expected); assert.equal(response.headers.get("cache-control"), "no-store");
    }
  }
  assert.equal((await server.inspect()).streams, 0, "snapshot identity, stream, origin and request validation must precede D1 authority initialization");
  const empty = await server.fetch(snapshotUrl(), { headers: { origin, cookie: "session=alice" } });
  assert.equal(empty.status, 200);
  assert.equal((await empty.json() as { watermark: number }).watermark, 0);


  const alice = await client(t, server.fetch, "alice-a");
  await alice.from("notes").insert({ id: "note-1", title: "  First title  ", folderId: "inbox", archived: false });
  assert.equal((await alice.from("notes").get(["note-1"])).row?.title, "  First title  ");
  assert.equal((await alice.sync()).reason, "settled");
  assert.equal((await alice.from("notes").get(["note-1"])).row?.title, "First title");

  const other = await client(t, server.fetch, "alice-b");
  await other.sync();
  await alice.from("notes").update(["note-1"], { title: "  Updated title  " });
  await other.from("notes").update(["note-1"], { archived: true, score: 7 });
  await alice.sync();
  await other.sync();
  await alice.sync();
  const expected = { id: "note-1", title: "Updated title", folderId: "inbox", archived: true, score: 7 };
  assert.deepEqual((await alice.from("notes").get(["note-1"])).row, expected);
  assert.deepEqual((await other.from("notes").get(["note-1"])).row, expected, "the authority merges a stale client's field patch with the current confirmed row");

  await alice.from("notes").insert({ id: "note-1", title: "Conflicting insertion", folderId: "inbox", archived: false });
  await alice.sync();
  const resolutions = await alice.readResolutions();
  const rejected = resolutions.decisions.find(decision => decision.status === "rejected");
  assert.ok(rejected);
  assert.equal(rejected.reason.code, "already-exists");
  assert.deepEqual((await alice.from("notes").get(["note-1"])).row, expected);

  const fresh = await client(t, server.fetch, "alice-fresh");
  assert.equal((await fresh.from("notes").get(["note-1"])).row, undefined);
  await fresh.sync();
  const selected = await fresh.from("notes").select("id", "title").where("folderId", "eq", "inbox").execute();
  assert.deepEqual(selected.rows, [{ id: "note-1", title: "Updated title" }]);
  assert.equal((await fresh.status()).replica.confirmedSequence, 3);
  assert.deepEqual(await server.inspect(), { rows: [{ title: "Updated title", archived: 1, score: 7 }], streams: 1, entries: 3, decisions: 4 });

  const snapshotResponse = await server.fetch(snapshotUrl(), { method: "POST", headers: { origin, cookie: "session=alice" } });
  assert.equal(snapshotResponse.status, 200); assert.equal(snapshotResponse.headers.get("cache-control"), "no-store");
  const snapshot: unknown = await snapshotResponse.json();
  const bootstrapDatabase = createMemoryRecordDatabase({ streamId, schema: model.schema });
  await installRecordBootstrap({ database: bootstrapDatabase, clientId: "deployment-client", model, snapshot });
  const bootstrapped = await openRecordReplica({ database: bootstrapDatabase, clientId: "deployment-client", model, requireExisting: true });
  assert.deepEqual((await bootstrapped.get("notes", ["note-1"])).row, expected);
  assert.equal((await bootstrapped.status()).confirmedSequence, 3);
  const incremental = await bootstrapped.prepareSyncRequest();
  assert.equal(incremental.baseSequence, 3);
  await bootstrapped.close();

});
