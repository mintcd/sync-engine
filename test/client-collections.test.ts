import type { SyncRequest } from "@mintcd/sync-engine";
import type { CollectionPredicateOperator } from "@mintcd/sync-engine/client";
import type { CreatePwaSyncEngineOptions, PwaWorkerRegistration } from "@mintcd/sync-engine/pwa/client";
import type { CrudIntent, CrudOperation, CrudRejection, CrudChanges, RecordWrite } from "@mintcd/sync-engine/records";
import test from "node:test";
import assert from "node:assert/strict";
import { createSyncEngine } from "@mintcd/sync-engine/client";
import { createPwaSyncEngine } from "@mintcd/sync-engine/pwa/client";
import { createSyncWorkerHost } from "@mintcd/sync-engine/pwa/worker";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { defineCrudModel, crudCollections, createCrudPolicy, openRecordReplica } from "@mintcd/sync-engine/records";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";

const model = defineCrudModel({ contractVersion: "fluent/1", collections: { notes: {
  fields: { id: { type: "string" }, title: { type: "string" }, folder: { type: "string" }, rank: { type: "number" }, optionalRank: { type: "number", optional: true } },
  primaryKey: ["id"], indexes: { byFolder: ["folder", "rank"], byRank: ["rank"], bySparse: ["folder", "optionalRank"] },
} } });
type Definition = typeof model.definition;
type Schema = typeof model.schema;
type EngineOptions = CreatePwaSyncEngineOptions<Schema, CrudIntent<Definition>, CrudOperation<Definition>, CrudRejection, ReturnType<typeof crudCollections<Definition>>>;
const initialRows: RecordWrite<Schema>[] = Array.from({ length: 100 }, (_, rank) => ({ type: "put", collection: "notes", row: { id: `note-${String(rank).padStart(3, "0")}`, title: `Title ${rank}`, folder: rank < 20 ? "inbox" : "archive", rank, ...(rank % 2 ? { optionalRank: rank } : {}) } }));
async function until(predicate: () => boolean | Promise<boolean>) { for (let count = 0; count < 500; count++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 2)); } throw new Error("Condition did not become true."); }
async function fixture(overrides: Partial<EngineOptions> = {}, pwa = false) {
  const database = createMemoryRecordDatabase({ streamId: "fluent", schema: model.schema, initialRows });
  const replica = await openRecordReplica({ database, clientId: "client", model });
  const authority = createRecordSyncAuthority({ database: createMemoryRecordDatabase({ streamId: "fluent", schema: model.schema, initialRows }), model, policy: createCrudPolicy(model) });
  const sent: SyncRequest<CrudIntent<Definition>>[] = [];
  const options: Omit<EngineOptions, "worker"> = { replica, transport: { exchange(request) { sent.push(request); return authority.synchronize(request, undefined); } }, collections: crudCollections(model), ...overrides };
  const engine = pwa ? await createPwaSyncEngine({ ...options, autoSync: false, worker: { replicaKey: "fluent", contractVersion: model.contractVersion, getRegistration: () => undefined } }) : await createSyncEngine(options);
  return { engine, replica, database, authority, sent };
}

test("fluent queries project fields, seek indexes and retain immutable reusable builders", async () => {
  const { engine, database } = await fixture();
  const inbox = engine.from("notes").where("folder", "eq", "inbox");
  database.resetMetrics();
  const first = await inbox.select("id", "title").limit(3).execute();
  assert.deepEqual(first.rows, [0, 1, 2].map(rank => ({ id: `note-00${rank}`, title: `Title ${rank}` })));
  assert.equal(first.status.revision, first.revision);
  assert.ok(first.nextCursor);
  assert.ok(database.metrics().indexEntriesVisited < 10, "a bounded index seek must not scan all records");
  const next = await inbox.select("id").limit(3).cursor(first.nextCursor).execute();
  assert.deepEqual(next.rows, [3, 4, 5].map(rank => ({ id: `note-00${rank}` })));
  const all = await inbox.execute();
  assert.equal(all.rows.length, 20); assert.equal(all.rows[0].rank, 0);
  const reverse = await inbox.order("desc").limit(2).execute();
  assert.deepEqual(reverse.rows.map(row => row.rank), [19, 18]);
  await engine.close();
});

test("fluent predicates compile equality prefixes and inclusive/exclusive final-component ranges", async () => {
  const { engine } = await fixture();
  const range = engine.from("notes").where("rank", "gt", 4).where("rank", "lte", 8);
  assert.deepEqual((await range.execute()).rows.map(row => row.rank), [5, 6, 7, 8]);
  const compound = engine.from("notes").index("byFolder").where("rank", "gte", 17).where("folder", "eq", "inbox").where("rank", "lt", 19);
  assert.deepEqual((await compound.execute()).rows.map(row => row.rank), [17, 18]);
  assert.equal((await engine.from("notes").where("id", "eq", "note-002").execute()).rows[0].rank, 2);
  assert.deepEqual((await engine.from("notes").index("byFolder").prefix(["inbox"]).lower(["inbox", 18]).execute()).rows.map(row => row.rank), [18, 19]);
  await engine.close();
});

test("fluent queries reject unsupported predicates instead of filtering incomplete or unbounded pages", async () => {
  const { engine, database } = await fixture();
  for (const query of [
    engine.from("notes").where("title", "eq", "Title 1"),
    engine.from("notes").where("folder", "gt", "archive"),
    engine.from("notes").where("rank", "eq", 1).where("title", "eq", "Title 1"),
    engine.from("notes").index("byFolder").where("rank", "gt", 1),
    engine.from("notes").index("bySparse").where("folder", "eq", "inbox"),
    engine.from("notes").where("rank", "eq", 1).where("rank", "lt", 3),
  ]) {
    database.resetMetrics();
    await assert.rejects(query.execute(), error => error instanceof Error && "code" in error && error.code === "invalid-input" && /declared index/.test(error.message));
    assert.equal(database.metrics().rowReads, 0);
  }
  await assert.rejects(engine.from("notes").where("rank", "eq", 1).prefix([1]).execute(), /cannot be combined/);
  assert.throws(() => engine.from("notes").where("rank", "eq", NaN), /finite number/);
  assert.throws(() => engine.from("notes").where("rank", "unknown" as CollectionPredicateOperator, 1), /supported comparison/);
  assert.throws(() => engine.from("notes").limit(0), /scan limit/);
  assert.throws(() => engine.from("notes").select(...([] as unknown as ["id"])), /at least one field/);
  await engine.close();
});

test("sparse predicates prove every nullable/optional indexed field before using the index", async () => {
  const { engine } = await fixture();
  const page = await engine.from("notes").index("bySparse").where("folder", "eq", "inbox").where("optionalRank", "gt", 10).execute();
  assert.deepEqual(page.rows.map(row => row.optionalRank), [11, 13, 15, 17, 19]);
  const raw = await engine.from("notes").index("bySparse").prefix(["inbox"]).execute();
  assert.equal(raw.rows.length, 10, "explicit raw index traversal retains sparse-index semantics");
  await engine.close();
});

test("fluent pagination preserves cursor contracts and visible optimistic changes", async () => {
  const { engine } = await fixture();
  const first = await engine.from("notes").index("byRank").limit(2).execute();
  await engine.from("notes").update(["note-000"], { title: "Local title" }, { operationId: "local-update" });
  assert.equal((await engine.from("notes").get(["note-000"])).row?.title, "Local title");
  assert.equal((await engine.from("notes").where("id", "eq", "note-000").select("title").execute()).rows[0].title, "Local title");
  assert.ok(first.nextCursor);
  const next = await engine.from("notes").index("byRank").limit(2).cursor(first.nextCursor).execute();
  assert.deepEqual(next.rows.map(row => row.rank), [2, 3]);
  assert.ok(next.revision > first.revision, "keyset pages expose their actual read revision");
  await assert.rejects(engine.from("notes").index("byRank").limit(2).cursor({ ...first.nextCursor, revision: next.revision + 100 }).execute(), error => error instanceof Error && "code" in error && error.code === "invalid-cursor");
  await assert.rejects(engine.from("notes").index("byFolder").limit(2).cursor(first.nextCursor).execute(), error => error instanceof Error && "code" in error && error.code === "invalid-cursor");
  await engine.sync();
  assert.equal((await engine.status()).replica.pendingCount, 0);
  await engine.close();
});

test("collection CRUD uses the public mutate hook and persists validated intents before synchronization", async () => {
  const { engine, sent } = await fixture();
  let publicCalls = 0;
  const mutate = engine.mutate;
  engine.mutate = (...args) => { publicCalls++; return mutate(...args); };
  const notes = engine.from("notes");
  const row = { id: "added", title: "Added", folder: "inbox", rank: 101 };
  const insert = await notes.insert(row, { operationId: "insert" }); row.title = "Caller mutation";
  assert.equal(insert.operationId, "insert"); assert.equal(sent.length, 0);
  assert.equal((await notes.get(["added"])).row?.title, "Added");
  await notes.update(["added"], { title: "Updated" }, { operationId: "update" });
  assert.equal((await notes.get(["added"])).row?.title, "Updated");
  await notes.delete(["added"], { operationId: "delete" });
  assert.equal((await notes.get(["added"])).row, undefined); assert.equal(publicCalls, 3);
  await engine.sync();
  assert.equal((await engine.readResolutions()).decisions.length, 3);
  await assert.rejects(notes.update(["note-000"], { id: "changed" } as unknown as CrudChanges<Definition["collections"]["notes"]>), /primary key/);
  assert.equal(publicCalls, 3, "invalid CRUD inputs are rejected before enqueueing");
  await engine.close();
  await assert.rejects(notes.insert({ id: "late", title: "Late", folder: "inbox", rank: 200 }), error => error instanceof Error && "code" in error && error.code === "closed");
});

test("a PWA collection repository retains lifecycle checks rather than bypassing the public facade", async () => {
  let enabled = true;
  const { engine, replica, sent } = await fixture({ lifecycle: { assertEnabled() { if (!enabled) throw new Error("account disabled"); } } }, true);
  const notes = engine.from("notes");
  enabled = false;
  await assert.rejects(notes.update(["note-000"], { title: "Forbidden" }), /account disabled/);
  assert.equal((await replica.status()).pendingCount, 0); assert.equal(sent.length, 0);
  enabled = true;
  await notes.update(["note-000"], { title: "Allowed" });
  await engine.sync();
  assert.equal((await notes.get(["note-000"])).row?.title, "Allowed");
  assert.equal((await engine.status()).replica.pendingCount, 0);
  await engine.close();
  await assert.rejects(notes.delete(["note-000"]), error => error instanceof Error && "code" in error && error.code === "closed");
});

test("manual models retain explicit indexed reads without supplying collection metadata", async () => {
  const base = await fixture();
  const engine = await createSyncEngine({ replica: base.replica, transport: { exchange: request => base.authority.synchronize(request, undefined) } });
  assert.equal("insert" in engine.from("notes"), false);
  assert.equal((await engine.from("notes").index("byRank").lower([95]).execute()).rows.length, 5);
  await assert.rejects(engine.from("notes").where("rank", "eq", 95).execute(), /Declare field metadata/);
  await engine.close();
});

test("PWA fluent CRUD wakes the service worker after a durable local commit", async () => {
  const base = await fixture(); await base.engine.close();
  let workerExchanges = 0;
  const events: Promise<unknown>[] = [];
  const host = createSyncWorkerHost({ contractVersion: model.contractVersion, replicaKeys: ["fluent"], async openSession() {
    const replica = await openRecordReplica({ database: base.database, clientId: "client", model });
    return { engine: await createSyncEngine({ replica, transport: { exchange(request) { workerExchanges++; return base.authority.synchronize(request, undefined); } } }) };
  } });
  const registration: PwaWorkerRegistration = { active: { postMessage(data, ports) { host.handleMessage({ data, ports: ports as MessagePort[], waitUntil(work) { events.push(work); } }); } } };
  const engine = await createPwaSyncEngine({ replica: await openRecordReplica({ database: base.database, clientId: "client", model }), collections: crudCollections(model),
    transport: { exchange() { throw new Error("Foreground transport should not be used."); } },
    worker: { replicaKey: "fluent", contractVersion: model.contractVersion, getRegistration: () => registration },
  });
  await until(() => workerExchanges === 1 && engine.getWorkerSnapshot().phase === "idle");
  const receipt = await engine.from("notes").update(["note-000"], { title: "Worker update" }, { operationId: "worker-update" });
  assert.equal(receipt.clientSequence, 1);
  await until(() => engine.getSnapshot().replica.pendingCount === 0 && engine.getSnapshot().replica.confirmedSequence === 1);
  assert.equal(workerExchanges, 2);
  assert.equal((await engine.from("notes").get(["note-000"])).row?.title, "Worker update");
  assert.equal(engine.getWorkerSnapshot().mode, "worker");
  await engine.close(); await Promise.all(events); await host.close();
});
