import type { OpenIndexedDbRecordDatabaseOptions } from "@mintcd/sync-engine/adapters/indexeddb";
import { openIndexedDbRecordDatabase } from "@mintcd/sync-engine/adapters/indexeddb";
import { createSyncEngine } from "@mintcd/sync-engine/client";
import { openRecordReplica } from "@mintcd/sync-engine/records";
import type { HttpSyncTransportOptions } from "@mintcd/sync-engine/transport/http-client";
import { createHttpSyncTransport } from "@mintcd/sync-engine/transport/http-client";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createD1Fixture } from "./fixtures/d1-runtime.js";
import type { NoteRejection, RenameIntent, SetTitleOperation } from "./fixtures/record-notes.js";
import { createRecordIntent, initialRows, recordModel, schema } from "./fixtures/record-notes.js";
interface Inspection { rows: { title: string }[]; entries: number; decisions: number; streams: number }

const headers = { "x-fixture-authorized-stream": "notes", origin: "https://app.example" };
async function fixture(t: TestContext) {
  const { mf } = await createD1Fixture(t, {
    scriptPath: fileURLToPath(new URL("./fixtures/d1-worker.js", import.meta.url)),
  });
  const fetch: typeof globalThis.fetch = async (url, options) => {
    const response = await mf.dispatchFetch(String(url), options as Parameters<typeof mf.dispatchFetch>[1]);
    return new Response(await response.arrayBuffer(), { status: response.status, statusText: response.statusText, headers: [...response.headers] });
  };
  const migrated = await fetch("https://worker.example/__fixture/migrate", { method: "POST" });
  assert.equal(migrated.status, 200);
  const inspect = async (): Promise<Inspection> => (await fetch("https://worker.example/__fixture/inspect")).json();
  return { fetch, inspect };
}
async function local(t: TestContext, fetch: typeof globalThis.fetch, overrides: Partial<HttpSyncTransportOptions<RenameIntent, SetTitleOperation, NoteRejection>> = {}) {
  const factory = new IDBFactory();
  const options: OpenIndexedDbRecordDatabaseOptions<typeof schema> = { name: "http-round-trip", streamId: "notes", schema, indexedDB: factory, keyRange: IDBKeyRange, initialRows, broadcastChannel: false };
  const database = await openIndexedDbRecordDatabase(options);
  t.after(() => database.close());
  const replica = await openRecordReplica({ database, clientId: "browser", model: recordModel });
  const transport = createHttpSyncTransport({ url: "https://worker.example/api/sync", streamId: "notes", model: recordModel, fetch, headers, limits: { maximumProposals: 2, maximumEntries: 32 }, ...overrides });
  const engine = await createSyncEngine({ replica, transport, syncOptions: { maximumProposals: 2, maximumEntries: 32, retry: { initialDelayMs: 0, maximumDelayMs: 0, jitterRatio: 0 } } });
  t.after(() => engine.close());
  return { database, engine, options };
}

test("IndexedDB -> HTTP -> native Worker/D1 confirms transformations and rolls back rejections", async t => {
  const { fetch, inspect } = await fixture(t);
  const { engine } = await local(t, fetch);
  await engine.mutate(createRecordIntent("Untitled", "  Through D1  "), { operationId: "accept" });
  assert.equal((await engine.get("notes", ["note-1"])).row!.title, "  Through D1  ");
  assert.equal((await engine.sync()).reason, "settled");
  assert.equal((await engine.get("notes", ["note-1"])).row!.title, "Through D1");
  await engine.mutate(createRecordIntent("Through D1", "   "), { operationId: "reject" });
  await engine.sync();
  assert.equal((await engine.get("notes", ["note-1"])).row!.title, "Through D1");
  assert.deepEqual((await engine.readResolutions()).decisions.map(item => item.status), ["accepted", "rejected"]);
  assert.deepEqual(await inspect(), { rows: [{ title: "Through D1" }], entries: 1, decisions: 2, streams: 1 });
});

test("native D1 lost-response retry reuses retained outcome across IndexedDB close/reopen", async t => {
  const { fetch, inspect } = await fixture(t);
  let drop = true;
  const flaky: typeof globalThis.fetch = async (url, input) => {
    const response = await fetch(url, input);
    if (drop) { drop = false; await response.arrayBuffer(); throw new TypeError("simulated disconnect after server commit"); }
    return response;
  };
  const { engine, database, options } = await local(t, flaky);
  await engine.mutate(createRecordIntent("Untitled", "Saved once"), { operationId: "durable-retry" });
  await assert.rejects(engine.sync({ retry: { maximumRetries: 0 } }), error => error instanceof Error && "code" in error && error.code === "network");
  assert.equal((await engine.status()).replica.pendingCount, 1);
  assert.equal((await inspect()).entries, 1);
  await engine.close();
  database.close();
  const reopened = await openIndexedDbRecordDatabase(options);
  t.after(() => reopened.close());
  const replica = await openRecordReplica({ database: reopened, clientId: "browser", model: recordModel });
  const transport = createHttpSyncTransport({ url: "https://worker.example/api/sync", streamId: "notes", model: recordModel, fetch, headers, limits: { maximumProposals: 2, maximumEntries: 32 } });
  const next = await createSyncEngine({ replica, transport, syncOptions: { maximumProposals: 2, maximumEntries: 32 } });
  t.after(() => next.close());
  await next.sync();
  assert.equal((await next.status()).replica.pendingCount, 0);
  assert.equal((await next.get("notes", ["note-1"])).row!.title, "Saved once");
  assert.equal((await inspect()).entries, 1);
});

test("native Worker refuses unauthorized stream/origin before opening any D1 stream", async t => {
  const { fetch, inspect } = await fixture(t);
  const { engine } = await local(t, fetch, { headers: { ...headers, "x-fixture-authorized-stream": "other" } });
  await assert.rejects(engine.sync(), error => error instanceof Error && "code" in error && error.code === "access" && "httpStatus" in error && error.httpStatus === 403);
  assert.equal((await inspect()).streams, 0);
  const other = await local(t, fetch, { headers: { ...headers, origin: "https://foreign.example" } });
  await assert.rejects(other.engine.sync(), error => error instanceof Error && "code" in error && error.code === "access");
  assert.equal((await inspect()).streams, 0);
});

test("native Worker byte guard rolls back oversized decisions before D1 commit", async t => {
  const { fetch, inspect } = await fixture(t);
  const { engine } = await local(t, fetch, { url: "https://worker.example/limited" });
  await engine.mutate(createRecordIntent("Untitled", "x".repeat(1000)), { operationId: "too-large" });
  await assert.rejects(engine.sync(), error => error instanceof Error && "httpStatus" in error && error.httpStatus === 413);
  const status = await engine.status();
  assert.equal(status.replica.pendingCount, 1);
  assert.equal(status.replica.confirmedSequence, 0);
  assert.deepEqual(await inspect(), { rows: [{ title: "Untitled" }], entries: 0, decisions: 0, streams: 1 });
});
