import type { Codec, JsonValue, SyncResponse, AcceptedDecision as TypedAcceptedDecision, Decision as TypedDecision } from "@mintcd/sync-engine";
import { createIntentHash } from "@mintcd/sync-engine";
import type { OpenIndexedDbRecordDatabaseOptions } from "@mintcd/sync-engine/adapters/indexeddb";
import { openIndexedDbRecordDatabase } from "@mintcd/sync-engine/adapters/indexeddb";
import { createMemoryRecordDatabase, createMemoryRecordReplica } from "@mintcd/sync-engine/adapters/memory";
import type { RecordDatabase, RecordDomainModel, RecordRead, RecordReplica, RecordSchema, RecordWrite, RecordWriteView } from "@mintcd/sync-engine/records";
import { defineRecordSchema, openRecordReplica } from "@mintcd/sync-engine/records";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import test from "node:test";
import type { NoteRejection, RenameIntent, SetTitleOperation } from "./fixtures/record-notes.js";
import { createRecordIntent, createRecordOperation, initialRows, recordModel, recordPolicy, schema } from "./fixtures/record-notes.js";

const hasCode = (code: string) => (error: unknown) => error instanceof Error && "code" in error && error.code === code;
const title = async (replica: RecordReplica<typeof schema, RenameIntent, SetTitleOperation, NoteRejection>) => (await replica.get("notes", ["note-1"])).row!.title;
const confirmedTitle = async (db: RecordDatabase<typeof schema>) => (await db.transaction("readonly", tx => tx.get("confirmed", "notes", ["note-1"]))).value!.title;

async function storage<Schema extends RecordSchema = typeof schema>(t: TestContext, indexedDB: IDBFactory, options: Partial<OpenIndexedDbRecordDatabaseOptions<Schema>> = {}) {
  const selectedSchema = options.schema ?? schema as unknown as Schema;
  const selectedRows = options.initialRows ?? (options.schema === undefined ? initialRows : []) as readonly RecordWrite<Schema>[];
  const database = await openIndexedDbRecordDatabase<Schema>({ name: "replica-tests", streamId: "notes", schema: selectedSchema,
    indexedDB, keyRange: IDBKeyRange, initialRows: selectedRows, ...options });
  t.after(() => database.close());
  return database;
}
const replica = (database: RecordDatabase<typeof schema>) => openRecordReplica({ database, clientId: "local", model: recordModel });
const server = (policy = recordPolicy) => createRecordSyncAuthority({
  database: createMemoryRecordDatabase({ streamId: "notes", schema, initialRows }), model: recordModel, policy,
});

test("IndexedDB reopening recovers optimistic rows, durable proposals and the sequence allocator", async t => {
  const indexedDB = new IDBFactory();
  let database = await storage(t, indexedDB);
  let local = await replica(database);
  await local.enqueue({ operationId: "first", intent: createRecordIntent("Untitled", "Draft") });
  const request = await local.prepareSyncRequest();
  const before = await local.status();
  assert.equal(await title(local), "Draft");
  assert.equal(await confirmedTitle(database), "Untitled");
  await local.close();
  database.close();
  database = await storage(t, indexedDB);
  local = await replica(database);
  assert.deepEqual(await local.status(), before);
  assert.deepEqual(await local.prepareSyncRequest(), request);
  assert.equal(await title(local), "Draft");
  assert.deepEqual((await local.query({ collection: "notes", index: "byTitle", prefix: ["Draft"], limit: 10 })).rows.map(row => row.id), ["note-1"]);
  const second = await local.enqueue({ operationId: "second", intent: createRecordIntent("Draft", "Next") });
  assert.equal(second.clientSequence, 2);
  assert.equal(await title(local), "Next");
});

test("IndexedDB retry after a lost authority response retains exactly one canonical operation and durable notices", async t => {
  const indexedDB = new IDBFactory();
  let database = await storage(t, indexedDB);
  let local = await replica(database);
  let decisions = 0;
  const authority = server((view, proposal) => { decisions += 1; return recordPolicy(view, proposal); });
  await local.enqueue({ operationId: "rename", intent: createRecordIntent("Untitled", "  Accepted  ") });
  const originalRequest = await local.prepareSyncRequest();
  const lostResponse = await authority.synchronize(originalRequest, undefined);
  assert.equal(decisions, 1);
  await local.close();
  database.close();
  database = await storage(t, indexedDB);
  local = await replica(database);
  const retry = await local.prepareSyncRequest();
  assert.deepEqual(retry, originalRequest);
  const repeated = await authority.synchronize(retry, undefined);
  assert.deepEqual(repeated, lostResponse);
  assert.equal(decisions, 1);
  await local.reconcile(repeated);
  assert.equal(await title(local), "Accepted");
  assert.equal(await confirmedTitle(database), "Accepted");
  assert.equal((await local.status()).confirmedSequence, 1);
  assert.equal((await local.status()).pendingCount, 0);
  const notices = (await local.readResolutions()).decisions;
  assert.equal(notices.length, 1);
  await local.close();
  database.close();
  database = await storage(t, indexedDB);
  local = await replica(database);
  assert.deepEqual((await local.readResolutions()).decisions, notices);
  await local.acknowledgeResolutions(["rename"]);
  await local.reconcile(repeated);
  assert.equal((await local.readResolutions()).decisions.length, 0);
  await assert.rejects(local.enqueue({ operationId: "rename", intent: createRecordIntent("Accepted", "Again") }), hasCode("identity-conflict"));
  assert.equal((await local.status()).confirmedSequence, 1);
});

test("IndexedDB shared connections allocate unique client positions and reconcile concurrent responses without lost notices", async t => {
  const indexedDB = new IDBFactory();
  const firstDb = await storage(t, indexedDB);
  const secondDb = await storage(t, indexedDB);
  const first = await replica(firstDb);
  const second = await replica(secondDb);
  const allocated = await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? first : second).enqueue({
    operationId: `edit-${index}`, intent: createRecordIntent("Untitled", `Edit ${index}`),
  })));
  assert.deepEqual(allocated.map(identity => identity.clientSequence).sort((a, b) => a - b), Array.from({ length: 12 }, (_, index) => index + 1));
  const request = await first.prepareSyncRequest();
  assert.equal(request.proposals.length, 12);
  assert.deepEqual((await second.prepareSyncRequest()).proposals, request.proposals);
  const response = await server().synchronize(request, undefined);
  assert.equal(response.decisions.filter(decision => decision.status === "accepted").length, 1);
  await Promise.all([first.reconcile(response), second.reconcile(response)]);
  for (const local of [first, second]) {
    const status = await local.status();
    assert.equal(status.nextClientSequence, 13);
    assert.equal(status.pendingCount, 0);
    assert.equal(status.resolutionCount, 12);
    assert.equal(status.confirmedSequence, 1);
    assert.equal((await local.readResolutions()).decisions.length, 12);
  }
  const canonicalTitle = response.entries[0].operation.title;
  assert.equal(await title(first), canonicalTitle);
  assert.equal(await title(second), canonicalTitle);
  const reads = await Promise.all([first.get("notes", ["note-1"]), second.query({ collection: "notes", index: "byTitle", limit: 10 })]);
  assert.equal(reads[0].status.revision, reads[1].status.revision);
});

test("IndexedDB future acceptance survives reopen and remains visible until the contiguous log catches up", async t => {
  const indexedDB = new IDBFactory();
  let database = await storage(t, indexedDB);
  let local = await replica(database);
  const authority = server((_view, proposal) => ({ status: "accepted", operation: createRecordOperation(proposal.intent.title.trim()) }));
  const remote = await createMemoryRecordReplica({ streamId: "notes", clientId: "remote", model: recordModel, initialRows });
  await remote.enqueue({ operationId: "remote-one", intent: createRecordIntent("Untitled", "Remote one") });
  await remote.enqueue({ operationId: "remote-two", intent: createRecordIntent("Remote one", "Remote two") });
  await authority.synchronize(await remote.prepareSyncRequest(), undefined);
  await local.enqueue({ operationId: "local-edit", intent: createRecordIntent("Untitled", "  Merged  ") });
  const firstPage = await authority.synchronize(await local.prepareSyncRequest({ maximumEntries: 1 }), undefined);
  assert.equal(firstPage.headSequence, 3);
  assert.equal(acceptedDecision(firstPage.decisions[0]).sequence, 3);
  await local.reconcile(firstPage);
  assert.equal(await title(local), "Merged");
  assert.equal(await confirmedTitle(database), "Remote one");
  assert.equal((await local.status()).acceptedAwaitingCount, 1);
  await local.acknowledgeResolutions(["local-edit"]);
  await local.close();
  database.close();
  database = await storage(t, indexedDB);
  local = await replica(database);
  assert.equal(await title(local), "Merged");
  assert.equal((await local.status()).acceptedAwaitingCount, 1);
  assert.deepEqual((await local.prepareSyncRequest()).proposals, []);
  const secondPage = await authority.synchronize(await local.prepareSyncRequest({ maximumEntries: 1 }), undefined);
  await local.reconcile(secondPage);
  assert.equal(await confirmedTitle(database), "Remote two");
  assert.equal(await title(local), "Merged");
  assert.equal((await local.status()).acceptedAwaitingCount, 1);
  await local.reconcile(await authority.synchronize(await local.prepareSyncRequest({ maximumEntries: 1 }), undefined));
  assert.equal((await local.status()).confirmedSequence, 3);
  assert.equal((await local.status()).acceptedAwaitingCount, 0);
  assert.equal((await local.status()).resolutionCount, 0);
  assert.equal(await confirmedTitle(database), "Merged");
  await local.reconcile(firstPage);
  assert.equal((await local.status()).resolutionCount, 0);
});

interface Document { id: string; value: string }
interface WriteOperation { writes: RecordWrite<typeof writeSchema>[]; fail?: boolean }
const jsonCodec: Codec<WriteOperation> = { encode: value => structuredClone(value) as unknown as JsonValue, decode: value => structuredClone(value) as WriteOperation };
const documentCodec: Codec<Document> = { encode: value => ({ ...value }), decode: value => structuredClone(value) as Document };
const rejectionCodec: Codec<{ code: string }> = { encode: value => ({ ...value }), decode: value => structuredClone(value) as { code: string } };
const writeSchema = defineRecordSchema({ version: "documents/v1", collections: { documents: {
  codec: documentCodec, key: (row: Document) => [row.id], indexes: { byValue: { key: (row: Document) => [row.value] } },
} } });
const putDocument = (id: string, value: string): Extract<RecordWrite<typeof writeSchema>, { type: "put" }> => ({ type: "put", collection: "documents", row: { id, value } });
const deleteDocument = (id: string): Extract<RecordWrite<typeof writeSchema>, { type: "delete" }> => ({ type: "delete", collection: "documents", key: [id] });
const reads = (operation: WriteOperation): RecordRead<typeof writeSchema>[] => operation.writes.map(write => ({ type: "get", collection: write.collection, key: write.type === "put" ? [write.row.id] : write.key }));
const apply = (view: RecordWriteView<typeof writeSchema>, operation: WriteOperation) => {
  for (const write of operation.writes) {
    if (write.type === "put") view.put(write.collection, write.row);
    else view.delete(write.collection, write.key);
  }
  if (operation.fail) throw new Error("Atomic reducer failed.");
};
const writeModel: RecordDomainModel<typeof writeSchema, WriteOperation, WriteOperation, { code: string }> = { schema: writeSchema, contractVersion: "document-writes/v1", intent: jsonCodec, operation: jsonCodec, rejection: rejectionCodec,
  intentReads: reads, operationReads: reads, applyCommitted: apply,
  previewIntent(view, intent) { apply(view, intent); return { status: "applied" }; },
  previewOperation(view, operation) { apply(view, operation); return { status: "applied" }; },
};

test("IndexedDB rejection removes optimistic insert ghosts and restores deleted rows and indexes across reopen", async t => {
  const indexedDB = new IDBFactory();
  const options = { schema: writeSchema, initialRows: [putDocument("existing", "base")] };
  let database = await storage(t, indexedDB, options);
  let local = await openRecordReplica({ database, clientId: "local", model: writeModel });
  await local.enqueue({ operationId: "insert", intent: { writes: [putDocument("ghost", "draft")] } });
  await local.enqueue({ operationId: "delete", intent: { writes: [deleteDocument("existing")] } });
  assert.equal((await local.get("documents", ["existing"])).row, undefined);
  assert.equal((await local.get("documents", ["ghost"])).row!.value, "draft");
  const authority = createRecordSyncAuthority({ database: createMemoryRecordDatabase({ streamId: "notes", ...options }), model: writeModel,
    policy: () => ({ status: "rejected", reason: { code: "denied" } }) });
  await local.reconcile(await authority.synchronize(await local.prepareSyncRequest(), undefined));
  assert.equal((await local.get("documents", ["ghost"])).row, undefined);
  assert.deepEqual((await local.query({ collection: "documents", index: "byValue", limit: 20 })).rows, [{ id: "existing", value: "base" }]);
  const before = await local.status();
  assert.equal(before.pendingCount, 0);
  assert.equal(before.resolutionCount, 2);
  await local.close();
  database.close();
  database = await storage(t, indexedDB, options);
  local = await openRecordReplica({ database, clientId: "local", model: writeModel });
  assert.deepEqual(await local.status(), before);
  assert.deepEqual((await local.query({ collection: "documents", index: "byValue", limit: 20 })).rows, [{ id: "existing", value: "base" }]);
  assert.equal((await local.readResolutions()).decisions.length, 2);
});

test("IndexedDB failed canonical reducers abort confirmation, notices, outbox changes and all row writes", async t => {
  const indexedDB = new IDBFactory();
  const options = { schema: writeSchema, initialRows: [] };
  const database = await storage(t, indexedDB, options);
  const local = await openRecordReplica({ database, clientId: "local", model: writeModel });
  await local.enqueue({ operationId: "local", intent: { writes: [putDocument("optimistic", "draft")] } });
  const before = await local.status();
  const proposal = (await local.prepareSyncRequest()).proposals[0];
  const operation = { writes: [putDocument("partial", "bad")], fail: true };
  const entry = { operationId: "remote", clientId: "remote", clientSequence: 1,
    intentHash: await createIntentHash(writeModel.intent.encode({ writes: [putDocument("partial", "bad")] })), sequence: 1, operation };
  const rejection = { operationId: proposal.operationId, clientId: proposal.clientId, clientSequence: proposal.clientSequence,
    intentHash: proposal.intentHash, status: "rejected" as const, reason: { code: "denied" } };
  const response: SyncResponse<WriteOperation, { code: string }> = { protocolVersion: 1, contractVersion: writeModel.contractVersion, streamId: "notes", requestedBaseSequence: 0,
    throughSequence: 1, headSequence: 1, entries: [entry], decisions: [rejection] };
  await assert.rejects(local.reconcile(response), /Atomic reducer failed/);
  assert.deepEqual(await local.status(), before);
  assert.equal((await local.get("documents", ["partial"])).row, undefined);
  assert.equal((await local.get("documents", ["optimistic"])).row!.value, "draft");
  assert.deepEqual((await local.readResolutions()).decisions, []);
  assert.equal((await local.prepareSyncRequest()).proposals[0].operationId, "local");
  database.close();
  const reopened = await storage(t, indexedDB, options);
  const recovered = await openRecordReplica({ database: reopened, clientId: "local", model: writeModel });
  assert.deepEqual(await recovered.status(), before);
  assert.equal((await recovered.get("documents", ["partial"])).row, undefined);
});

function acceptedDecision<Operation, Rejection>(decision: TypedDecision<Operation, Rejection>): TypedAcceptedDecision<Operation> {
  assert.ok(decision.status === "accepted");
  return decision;
}
