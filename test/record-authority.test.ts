import type { Codec, CommittedOperation, JsonValue, Proposal, SyncRequest, AcceptedDecision as TypedAcceptedDecision, Decision as TypedDecision, RejectedDecision as TypedRejectedDecision } from "@mintcd/sync-engine";
import { createIntentHash, SyncError } from "@mintcd/sync-engine";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import type { InternalScan, MemoryRecordDatabaseOptions, RecordDatabase, RecordDomainModel, RecordInternalTable, RecordKey, RecordRead, RecordSchema, RecordWriteView } from "@mintcd/sync-engine/records";
import { defineRecordSchema } from "@mintcd/sync-engine/records";
import type { RecordSyncAuthorityOptions } from "@mintcd/sync-engine/server";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import assert from "node:assert/strict";
import test from "node:test";
import type { NoteRejection, RenameIntent, SetTitleOperation } from "./fixtures/record-notes.js";
import { createRecordIntent, createRecordOperation, initialRows, recordModel, recordPolicy, schema } from "./fixtures/record-notes.js";
type AuthorityOptions = Partial<RecordSyncAuthorityOptions<typeof schema, RenameIntent, SetTitleOperation, NoteRejection, unknown>>;

const isCode = (code: string) => (error: unknown): error is SyncError => error instanceof SyncError && error.code === code;
const database = (options: Partial<MemoryRecordDatabaseOptions<typeof schema>> = {}) => createMemoryRecordDatabase({ streamId: "notes", schema, initialRows, ...options });
function request(proposals: readonly Proposal<RenameIntent>[] = [], options: Partial<SyncRequest<RenameIntent>> = {}): SyncRequest<RenameIntent> {
  return { protocolVersion: 1, contractVersion: recordModel.contractVersion, streamId: "notes", baseSequence: 0, maximumEntries: 100, proposals, ...options };
}
async function proposal(baseTitle: string, title: string, index = 1, clientId = "client-a", operationId = `rename-${index}`) {
  const intent = createRecordIntent(baseTitle, title);
  return { operationId, clientId, clientSequence: index, intentHash: await createIntentHash(recordModel.intent.encode(intent)), intent };
}
const authority = (db: RecordDatabase<typeof schema>, options: AuthorityOptions = {}) => createRecordSyncAuthority({ database: db, model: recordModel, policy: recordPolicy, ...options });
const row = async (db: RecordDatabase<typeof schema>) => (await db.transaction("readonly", tx => tx.get("confirmed", "notes", ["note-1"]))).value;
const revision = async <Schema extends RecordSchema>(db: RecordDatabase<Schema>) => (await db.transaction("readonly", () => undefined)).revision;
const internal = async <Value = { headSequence: number }>(db: RecordDatabase<typeof schema>, table: RecordInternalTable, key: RecordKey) => (await db.transaction("readonly", tx => tx.getInternal<Value>(table, key))).value;

test("record authority transforms and rejects against preceding accepted record changes", async () => {
  const db = database();
  const observed: string[] = [];
  const server = authority(db, { policy(view, proposed, context) {
    assert.ok(context && typeof context === "object" && "actor" in context);
    assert.equal(context.actor, "trusted");
    observed.push(view.get("notes", ["note-1"])!.title);
    return recordPolicy(view, proposed);
  } });
  const response = await server.synchronize(request(await Promise.all([
    proposal("Untitled", "  First  ", 1), proposal("First", "Second", 2), proposal("First", "Stale", 3),
  ]), { maximumEntries: 1 }), { actor: "trusted" });
  assert.deepEqual(observed, ["Untitled", "First", "Second"]);
  assert.deepEqual(response.decisions.map(value => value.status), ["accepted", "accepted", "rejected"]);
  assert.deepEqual(acceptedDecision(response.decisions[0]).operation, createRecordOperation("First"));
  assert.equal(rejectedDecision(response.decisions[2]).reason.code, "conflict");
  assert.equal(response.throughSequence, 1);
  assert.equal(response.headSequence, 2);
  assert.equal((await row(db))!.title, "Second");
  assert.equal(await revision(db), 1);
  const next = await server.synchronize(request([], { baseSequence: 1, maximumEntries: 1 }), undefined);
  assert.equal(next.entries[0].sequence, 2);
  assert.equal(await revision(db), 1);
});

test("record authority retains original outcomes and guards operation IDs and client positions", async () => {
  const db = database();
  let calls = 0;
  const server = authority(db, { policy(view, proposed) { calls += 1; return recordPolicy(view, proposed); } });
  const original = await proposal("Untitled", "First");
  const first = await server.synchronize(request([original]), undefined);
  acceptedDecision(first.decisions[0]).operation.title = "mutated response";
  original.intent.title = "mutated caller";
  const retry = await server.synchronize(request([await proposal("Untitled", "First")]), undefined);
  assert.equal(acceptedDecision(retry.decisions[0]).operation.title, "First");
  assert.equal(calls, 1);
  assert.equal(await revision(db), 1);
  for (const collision of [
    await proposal("Untitled", "Other"),
    await proposal("Untitled", "First", 2, "client-a", "rename-1"),
    await proposal("Untitled", "First", 1, "client-a", "different-operation"),
  ]) {
    await assert.rejects(server.synchronize(request([collision]), undefined), isCode("identity-conflict"));
  }
  assert.equal((await row(db))!.title, "First");
  assert.equal(await revision(db), 1);
});

test("invalid hashes, duplicate batch identities and cursors never open a write commit", async () => {
  const db = database();
  const server = authority(db);
  const one = await proposal("Untitled", "First");
  await assert.rejects(server.synchronize(request([{ ...one, intent: createRecordIntent("Untitled", "Forged") }]), undefined), isCode("identity-conflict"));
  await assert.rejects(server.synchronize(request([one, one]), undefined), isCode("invalid-input"));
  await assert.rejects(server.synchronize(request([one], { baseSequence: 1 }), undefined), isCode("invalid-cursor"));
  assert.equal(await revision(db), 0);
  assert.equal(await internal(db, "meta", ["authority"]), undefined);
});

test("rejected-only decisions advance revision once and initial binding survives empty pulls", async () => {
  const db = database();
  const server = authority(db);
  await server.synchronize(request(), undefined);
  assert.equal(await revision(db), 1);
  await server.synchronize(request(), undefined);
  assert.equal(await revision(db), 1);
  const input = request([await proposal("Untitled", "   ")]);
  const one = await server.synchronize(input, undefined);
  assert.equal(one.headSequence, 0);
  assert.equal(rejectedDecision(one.decisions[0]).reason.code, "empty-title");
  assert.equal(await revision(db), 2);
  assert.deepEqual(await server.synchronize(input, undefined), one);
  assert.equal(await revision(db), 2);
});

test("concurrent record requests decide against the committed winner", async () => {
  const db = database();
  const observed: string[] = [];
  const server = authority(db, { policy(view, proposed) {
    observed.push(view.get("notes", ["note-1"])!.title);
    return recordPolicy(view, proposed);
  } });
  const responses = await Promise.all([
    server.synchronize(request([await proposal("Untitled", "One", 1, "a", "a-1")]), undefined),
    server.synchronize(request([await proposal("Untitled", "Two", 1, "b", "b-1")]), undefined),
  ]);
  assert.deepEqual(responses.map(response => response.decisions[0].status).sort(), ["accepted", "rejected"]);
  assert.equal(observed[0], "Untitled");
  assert.ok(observed[1] === "One" || observed[1] === "Two");
  assert.equal(observed.length, 2);
  assert.equal(await revision(db), 2);
  assert.equal((await internal(db, "meta", ["authority"]))!.headSequence, 1);
});

test("concurrent identical rejections bind a single durable receipt", async () => {
  const db = database();
  const server = authority(db);
  const input = request([await proposal("Untitled", " ")]);
  const responses = await Promise.all([server.synchronize(input, undefined), server.synchronize(input, undefined)]);
  assert.deepEqual(responses[0], responses[1]);
  assert.equal(await revision(db), 1);
  assert.equal((await internal(db, "meta", ["authority"]))!.headSequence, 0);
});

test("undeclared policy reads and canonical writes abort all staged authority changes", async () => {
  for (const model of [
    { ...recordModel, intentReads() { return []; } },
    { ...recordModel, operationReads() { return []; } },
    { ...recordModel, applyCommitted(view: RecordWriteView<typeof schema>, operation: SetTitleOperation) {
      recordModel.applyCommitted(view, operation);
      view.put("notes", { id: "undeclared", title: "bad", folder: "inbox", rank: 2 });
    } },
  ]) {
    const db = database();
    const server = authority(db, { model });
    await assert.rejects(server.synchronize(request([await proposal("Untitled", "New")]), undefined), isCode("invalid-input"));
    assert.equal((await row(db))!.title, "Untitled");
    assert.equal(await revision(db), 0);
    assert.equal(await internal(db, "canonical", [1]), undefined);
    assert.equal(await internal(db, "decisions", ["rename-1"]), undefined);
  }
});

test("a later failure rolls back preceding proposals and their receipts", async () => {
  const db = database();
  const server = authority(db, { policy(view, proposed) {
    if (proposed.clientSequence === 2) throw new Error("Abort the complete batch");
    return recordPolicy(view, proposed);
  } });
  await assert.rejects(server.synchronize(request(await Promise.all([
    proposal("Untitled", "First", 1), proposal("First", "Second", 2),
  ])), undefined), /Abort the complete batch/);
  assert.equal((await row(db))!.title, "Untitled");
  assert.equal(await revision(db), 0);
  assert.equal(await internal(db, "identities", ["rename-1"]), undefined);
  assert.equal(await internal(db, "canonical", [1]), undefined);
});

test("declared indexed query results support pure record decisions", async () => {
  const db = database();
  const server = authority(db, {
    model: { ...recordModel, intentReads(intent) {
      return [{ type: "query", name: "folderNotes", query: { collection: "notes", index: "byFolder", prefix: ["inbox"], limit: 10 } }];
    } },
    policy(view, proposed) {
      const page = view.query("folderNotes", "notes");
      assert.equal(page.rows.length, 1);
      assert.equal(page.rows[0].title, "Untitled");
      return recordPolicy(view, proposed);
    },
  });
  const response = await server.synchronize(request([await proposal("Untitled", "Indexed")]), undefined);
  assert.equal(response.decisions[0].status, "accepted");
  assert.equal((await row(db))!.title, "Indexed");
});

test("a normal current-record edit visits only bounded history and affected records", async () => {
  const db = database();
  const server = authority(db);
  let previous = "Untitled";
  for (let batch = 0; batch < 4; batch += 1) {
    const proposals = [];
    for (let offset = 1; offset <= 64; offset += 1) {
      const index = batch * 64 + offset;
      const title = `Title ${index}`;
      proposals.push(await proposal(previous, title, index));
      previous = title;
    }
    await server.synchronize(request(proposals, { baseSequence: batch * 64 }), undefined);
  }
  db.resetMetrics();
  const response = await server.synchronize(request([await proposal(previous, "Latest", 257)], { baseSequence: 256 }), undefined);
  assert.equal(response.headSequence, 257);
  const metrics = db.metrics();
  assert.equal(metrics.rowWrites, 1);
  assert.ok(metrics.rowReads <= 2, JSON.stringify(metrics));
  assert.ok(metrics.internalEntriesVisited <= 2, JSON.stringify(metrics));
  assert.ok(metrics.internalReads < 20, JSON.stringify(metrics));
});

test("authority schema and persisted contract bindings are checked before changing records", async () => {
  const db = database();
  const otherSchema = defineRecordSchema({ ...schema, version: "record-notes/v2" });
  assert.throws(() => authority(db, { model: { ...recordModel, schema: otherSchema } }), isCode("contract-mismatch"));
  await authority(db).synchronize(request(), undefined);
  const incompatible = authority(db, { model: { ...recordModel, contractVersion: "new-contract" } });
  await assert.rejects(incompatible.synchronize(request([], { contractVersion: "new-contract" }), undefined), isCode("contract-mismatch"));
  const changedShape = defineRecordSchema({ ...schema, collections: { notes: { ...schema.collections.notes, indexes: {} } } });
  const changedDatabase = { ...db, schema: changedShape };
  const changedModel = { ...recordModel, schema: changedShape };
  await assert.rejects(authority(changedDatabase as unknown as RecordDatabase<typeof schema>, { model: changedModel as unknown as typeof recordModel }).synchronize(request(), undefined), isCode("contract-mismatch"));
  assert.equal(await revision(db), 1);
});

test("accidentally async policies and canonical reducers abort their storage plans", async () => {
  const options = [
    { policy: async () => ({ status: "accepted", operation: createRecordOperation("Async") }) },
    { model: { ...recordModel, async applyCommitted(view: RecordWriteView<typeof schema>, operation: SetTitleOperation) { recordModel.applyCommitted(view, operation); } } },
  ];
  for (const overrides of options) {
    const db = database();
    await assert.rejects(authority(db, overrides as unknown as AuthorityOptions).synchronize(request([await proposal("Untitled", "Async")]), undefined), isCode("invalid-input"));
    assert.equal(await revision(db), 0);
    assert.equal((await row(db))!.title, "Untitled");
    assert.equal(await internal(db, "decisions", ["rename-1"]), undefined);
  }
});

test("an invalid canonical page cannot advance authority rows or receipts", async () => {
  const db = database();
  await authority(db).synchronize(request(await Promise.all([
    proposal("Untitled", "One", 1), proposal("One", "Two", 2),
  ])), undefined);
  const broken: RecordDatabase<typeof schema> = { ...db, transaction(mode, run, options) {
    return db.transaction(mode, tx => run({ ...tx, async scanInternal<Value>(table: RecordInternalTable, scan: InternalScan) {
      return table === "canonical" ? [] : tx.scanInternal<Value>(table, scan);
    } }), options);
  } };
  await assert.rejects(authority(broken).synchronize(request([await proposal("Two", "Three", 3)]), undefined), isCode("corrupt-state"));
  assert.equal(await revision(db), 1);
  assert.equal((await row(db))!.title, "Two");
  assert.equal(await internal(db, "decisions", ["rename-3"]), undefined);
});

test("record authority retries only typed storage conflicts within its configured budget", async () => {
  const db = database();
  let attempts = 0;
  const conflicting: RecordDatabase<typeof schema> = { ...db, async transaction(mode, run, options) {
    if (mode === "readwrite") { attempts += 1; throw new SyncError("commit-conflict", "busy"); }
    return db.transaction(mode, run, options);
  } };
  const server = authority(conflicting, { maximumCommitAttempts: 2 });
  await assert.rejects(server.synchronize(request([await proposal("Untitled", "New")]), undefined), isCode("commit-conflict"));
  assert.equal(attempts, 2);
  assert.equal(await revision(db), 0);
  let calls = 0;
  const failure = authority(db, { policy() { calls += 1; throw new Error("Pure policy failed"); } });
  await assert.rejects(failure.synchronize(request([await proposal("Untitled", "New")]), undefined), /Pure policy failed/);
  assert.equal(calls, 1);
});

test("a typed conflict aborts staged records and retries using fresh current rows", async () => {
  const db = database();
  const winner = await proposal("Untitled", "Winner", 1, "other-client", "winning-operation");
  let attempts = 0;
  const observations: string[] = [];
  const wrapped: RecordDatabase<typeof schema> = { ...db, async transaction(mode, run, options) {
    if (mode !== "readwrite") return db.transaction(mode, run, options);
    attempts += 1;
    if (attempts === 1) return db.transaction(mode, async tx => {
      await run(tx);
      throw new SyncError("commit-conflict", "Injected staged-plan conflict");
    }, options);
    await authority(db).synchronize(request([winner]), undefined);
    return db.transaction(mode, run, options);
  } };
  const server = authority(wrapped, { policy(view, proposed) {
    observations.push(view.get("notes", ["note-1"])!.title);
    return recordPolicy(view, proposed);
  } });
  const response = await server.synchronize(request([await proposal("Untitled", "Losing plan")]), undefined);
  assert.equal(response.decisions[0].status, "rejected");
  assert.deepEqual(observations, ["Untitled", "Winner"]);
  assert.equal((await row(db))!.title, "Winner");
  assert.equal(await revision(db), 2);
  assert.equal((await internal<CommittedOperation<SetTitleOperation>>(db, "canonical", [1]))!.operation.title, "Winner");
  assert.equal(await internal(db, "canonical", [2]), undefined);
});

function nestedNumberCodec(depth: number): Codec<number> {
  return { encode(value) {
    if (!Number.isFinite(value)) throw new Error("Expected number");
    let result: JsonValue = value;
    for (let index = 0; index < depth; index += 1) result = { nested: result };
    return result;
  }, decode(value) {
    let result = value;
    for (let index = 0; index < depth; index += 1) {
      assert.ok(result && typeof result === "object" && "nested" in result);
      result = result.nested;
    }
    assert.ok(typeof result === "number");
    if (!Number.isFinite(result)) throw new Error("Expected nested number");
    return result;
  } };
}

test("deep canonical operations and rejections cannot poison retained authority history", async () => {
  const nested = nestedNumberCodec(254);
  for (const status of ["accepted", "rejected"] as const) {
    const db = database();
    const model = { ...recordModel, operation: nested, rejection: nested, operationReads() { return []; }, applyCommitted() {}, previewOperation() { return { status: "applied" as const }; } };
    const server = createRecordSyncAuthority({ database: db, model, policy: () => status === "accepted" ? { status, operation: 1 } : { status, reason: 1 } });
    await assert.rejects(server.synchronize(request([await proposal("Untitled", "New")]), undefined), isCode("limit-exceeded"));
    assert.equal(await revision(db), 0);
    assert.equal(await internal(db, "canonical", [1]), undefined);
    assert.equal(await internal(db, "decisions", ["rename-1"]), undefined);
    assert.equal((await row(db))!.title, "Untitled");
  }
});

test("one accepted record operation can atomically modify several collections", async () => {
  const plain: Codec<{ id: string; count: number }> = { encode: value => ({ ...value }), decode: value => value as { id: string; count: number } };
  const multiSchema = defineRecordSchema({ version: "multi/v1", collections: {
    notes: schema.collections.notes,
    totals: { codec: plain, key: (value: { id: string; count: number }) => [value.id] },
  } });
  const db = createMemoryRecordDatabase({ streamId: "notes", schema: multiSchema, initialRows: [...initialRows, { type: "put", collection: "totals", row: { id: "renames", count: 0 } }] });
  const model: RecordDomainModel<typeof multiSchema, RenameIntent, SetTitleOperation, NoteRejection> = { ...recordModel, schema: multiSchema, intentReads(intent) { return [{ type: "get", collection: "notes", key: [intent.id] }]; }, operationReads(operation) {
    return [...recordModel.operationReads(operation) as readonly RecordRead<typeof multiSchema>[], { type: "get", collection: "totals", key: ["renames"] }];
  }, applyCommitted(view, operation) {
    recordModel.applyCommitted(view, operation);
    const total = view.get("totals", ["renames"]);
    assert.ok(total);
    view.put("totals", { ...total, count: total.count + 1 });
  } };
  await createRecordSyncAuthority({ database: db, model, policy: recordPolicy }).synchronize(request([await proposal("Untitled", "Changed")]), undefined);
  const values = (await db.transaction("readonly", async tx => ({ note: await tx.get("confirmed", "notes", ["note-1"]), total: await tx.get("confirmed", "totals", ["renames"]) }))).value;
  assert.equal(values.note!.title, "Changed");
  assert.equal(values.total!.count, 1);
  assert.equal(await revision(db), 1);
});

function rejectedDecision<Operation, Rejection>(decision: TypedDecision<Operation, Rejection>): TypedRejectedDecision<Rejection> {
  assert.ok(decision.status === "rejected");
  return decision;
}

function acceptedDecision<Operation, Rejection>(decision: TypedDecision<Operation, Rejection>): TypedAcceptedDecision<Operation> {
  assert.ok(decision.status === "accepted");
  return decision;
}
