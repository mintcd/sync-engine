import type { AcceptedDecision, Codec, CommittedOperation, Decision, JsonValue, OperationIdentity, Proposal, RejectedDecision, SyncResponse } from "@mintcd/sync-engine";
import type { CreateMemoryRecordReplicaOptions } from "@mintcd/sync-engine/adapters/memory";
import { createMemoryRecordDatabase, createMemoryRecordReplica } from "@mintcd/sync-engine/adapters/memory";
import type { InternalScan, RecordAddress, RecordDatabase, RecordDomainModel, RecordInternalTable, RecordRead, RecordReplica, RecordTransaction, RecordWrite, RecordWriteView } from "@mintcd/sync-engine/records";
import { defineRecordSchema, openRecordReplica } from "@mintcd/sync-engine/records";
import assert from "node:assert/strict";
import test from "node:test";
interface Row { id: string; value: string }
interface WriteOperation { writes: RecordWrite<typeof schema>[]; requires?: RecordAddress<typeof schema>; fail?: boolean }

const jsonCodec: Codec<WriteOperation> = { encode: value => structuredClone(value) as unknown as JsonValue, decode: value => structuredClone(value) as WriteOperation };
const rejectionCodec: Codec<string> = { encode: value => value, decode: value => { assert.ok(typeof value === "string"); return value; } };
const rowCodec: Codec<Row> = {
  encode: value => ({ ...value }),
  decode(value) {
    assert.ok(value && typeof value === "object" && "id" in value && "value" in value);
    assert.equal(typeof value.id, "string");
    assert.equal(typeof value.value, "string");
    return structuredClone(value) as Row;
  },
};
const schema = defineRecordSchema({ version: "rows-v1", collections: {
  documents: { codec: rowCodec, key: (row: Row) => [row.id], indexes: { byValue: { key: (row: Row) => [row.value] } } },
  flags: { codec: rowCodec, key: (row: Row) => [row.id] },
} });
const reads = (operation: WriteOperation): readonly RecordRead<typeof schema>[] => [
  ...operation.writes.map(write => ({ type: "get" as const, collection: write.collection, key: write.type === "put" ? [write.row.id] : write.key })),
  ...(operation.requires ? [{ type: "get" as const, ...operation.requires }] : []),
];
function apply(view: RecordWriteView<typeof schema>, operation: WriteOperation) {
  for (const [index, write] of operation.writes.entries()) {
    if (write.type === "put") view.put(write.collection, write.row);
    else view.delete(write.collection, write.key);
    if (operation.fail && index === 0) throw new Error("Second write failed.");
  }
}
const model: RecordDomainModel<typeof schema, WriteOperation, WriteOperation, string> = {
  schema, contractVersion: "record-tests-v1", intent: jsonCodec, operation: jsonCodec, rejection: rejectionCodec,
  intentReads: reads, operationReads: reads,
  applyCommitted: apply,
  previewIntent(view, intent) { return this.previewOperation(view, intent); },
  previewOperation(view, operation) {
    if (operation.requires && !view.get(operation.requires.collection, operation.requires.key)) return { status: "unavailable", reason: "Missing prerequisite." };
    apply(view, operation);
    return { status: "applied" };
  },
};
const put = (id: string, value: string, collection: "documents" | "flags" = "documents"): Extract<RecordWrite<typeof schema>, { type: "put" }> => ({ type: "put", collection, row: { id, value } });
const del = (id: string, collection: "documents" | "flags" = "documents"): Extract<RecordWrite<typeof schema>, { type: "delete" }> => ({ type: "delete", collection, key: [id] });
const operation = (...writes: RecordWrite<typeof schema>[]): WriteOperation => ({ writes });
const hash = "sha256:" + "a".repeat(64);
const binding = (operationId: string, clientSequence = 1, clientId = "remote") => ({ operationId, clientId, clientSequence, intentHash: hash });
const entry = (operationId: string, sequence: number, body: WriteOperation, clientSequence = sequence) => ({ ...binding(operationId, clientSequence), sequence, operation: body });
const accepted = (committed: CommittedOperation<WriteOperation>): AcceptedDecision<WriteOperation> => ({ ...committed, status: "accepted" });
const rejected = (proposal: OperationIdentity, reason = "Conflict."): RejectedDecision<string> => ({ operationId: proposal.operationId, clientId: proposal.clientId,
  clientSequence: proposal.clientSequence, intentHash: proposal.intentHash, status: "rejected", reason });
const response = (entries: readonly CommittedOperation<WriteOperation>[] = [], decisions: readonly Decision<WriteOperation, string>[] = [], base = 0, head = base + entries.length): SyncResponse<WriteOperation, string> => ({
  protocolVersion: 1, contractVersion: model.contractVersion, streamId: "stream",
  requestedBaseSequence: base, throughSequence: base + entries.length, headSequence: head, entries, decisions,
});
const hasCode = (code: string) => (error: unknown) => error instanceof Error && "code" in error && error.code === code;
const create = (extra: Partial<CreateMemoryRecordReplicaOptions<typeof schema, WriteOperation, WriteOperation, string>> = {}) => createMemoryRecordReplica({ streamId: "stream", clientId: "local", model, ...extra });
async function getRow(replica: RecordReplica<typeof schema, WriteOperation, WriteOperation, string>, id: string, collection: "documents" | "flags" = "documents") { return (await replica.get(collection, [id])).row; }
async function proposal(replica: RecordReplica<typeof schema, WriteOperation, WriteOperation, string>, id: string): Promise<Proposal<WriteOperation>> { const found = (await replica.prepareSyncRequest()).proposals.find(item => item.operationId === id); assert.ok(found); return found; }
function localEntry(proposal: Proposal<WriteOperation>, sequence: number, body = proposal.intent) {
  const { intent, ...identity } = proposal;
  return { ...identity, sequence, operation: body };
}

test("record replica writes individual optimistic records and returns consistent narrow reads", async () => {
  const replica = await create();
  const input = { operationId: "edit", intent: operation(put("a", "alpha"), put("b", "beta")) };
  const identity = await replica.enqueue(input);
  putWrite(input.intent.writes[0]).row.value = "external";
  assert.equal(identity.clientSequence, 1);
  assert.equal((await getRow(replica, "a"))!.value, "alpha");
  const page = await replica.query({ collection: "documents", index: "byValue", limit: 1 });
  assert.equal(page.rows[0].value, "alpha");
  assert.equal(page.revision, page.status.revision);
  assert.equal(page.status.pendingCount, 1);
  const request = await replica.prepareSyncRequest();
  putWrite(request.proposals[0].intent.writes[0]).row.value = "mutated request";
  assert.equal(putWrite((await proposal(replica, "edit")).intent.writes[0]).row.value, "alpha");
  assert.equal((await replica.prepareSyncRequest({ maximumProposals: 0 })).proposals.length, 0);
  await assert.rejects(replica.prepareSyncRequest({ maximumEntries: 0 }), hasCode("invalid-input"));
  await assert.rejects(replica.prepareSyncRequest({ maximumProposals: 65 }), hasCode("limit-exceeded"));
});

test("record rebase removes rejected optimistic inserts and restores rejected deletions", async () => {
  const replica = await create({ initialRows: [put("existing", "base")] });
  await replica.enqueue({ operationId: "insert", intent: operation(put("ghost", "optimistic")) });
  await replica.enqueue({ operationId: "delete", intent: operation(del("existing")) });
  assert.equal(await getRow(replica, "existing"), undefined);
  const pending = (await replica.prepareSyncRequest()).proposals;
  const summary = await replica.reconcile(response([], pending.map(item => rejected(item))));
  assert.equal(await getRow(replica, "ghost"), undefined);
  assert.deepEqual(await getRow(replica, "existing"), { id: "existing", value: "base" });
  assert.equal(summary.status.pendingCount, 0);
  assert.equal(summary.status.resolutionCount, 2);
  assert.deepEqual(summary.previews, []);
  assert.deepEqual((await replica.query({ collection: "documents", index: "byValue", limit: 20 })).rows, [{ id: "existing", value: "base" }]);
});

test("transformed future acceptance clears original keys and remains visible through later pages", async () => {
  const replica = await create();
  await replica.enqueue({ operationId: "local", intent: operation(put("original", "draft")) });
  const local = localEntry(await proposal(replica, "local"), 3, operation(put("merged", "canonical")));
  const first = entry("remote-1", 1, operation(put("remote-1", "one")));
  const summary = await replica.reconcile(response([first], [accepted(local)], 0, 3));
  assert.equal(await getRow(replica, "original"), undefined);
  assert.equal((await getRow(replica, "merged"))!.value, "canonical");
  assert.equal(summary.status.acceptedAwaitingCount, 1);
  assert.deepEqual((await replica.prepareSyncRequest()).proposals, []);
  await replica.acknowledgeResolutions(["local"]);
  const second = entry("remote-2", 2, operation(put("remote-2", "two")));
  await replica.reconcile(response([second, local], [], 1, 3));
  const final = await replica.status();
  assert.equal(final.confirmedSequence, 3);
  assert.equal(final.acceptedAwaitingCount, 0);
  assert.equal(final.resolutionCount, 0);
  assert.equal((await getRow(replica, "merged"))!.value, "canonical");
  await replica.reconcile(response([first], [accepted(local)], 0, 3));
  assert.equal((await replica.status()).confirmedSequence, 3);
  assert.equal((await replica.status()).resolutionCount, 0);
});

test("rejection replays dependent previews across collections and retains unavailable intent", async () => {
  const replica = await create();
  await replica.enqueue({ operationId: "prerequisite", intent: operation(put("ready", "yes", "flags")) });
  await replica.enqueue({ operationId: "dependent", intent: { ...operation(put("dependent", "shown")), requires: { collection: "flags", key: ["ready"] } } });
  assert.equal((await getRow(replica, "dependent"))!.value, "shown");
  const summary = await replica.reconcile(response([], [rejected(await proposal(replica, "prerequisite"))]));
  assert.equal(await getRow(replica, "ready", "flags"), undefined);
  assert.equal(await getRow(replica, "dependent"), undefined);
  assert.deepEqual(summary.previews, [{ operationId: "dependent", status: "unavailable", reason: "Missing prerequisite." }]);
  assert.equal(summary.status.pendingCount, 1);
  assert.equal((await replica.prepareSyncRequest()).proposals[0].operationId, "dependent");
});

test("failed multi-record previews discard the entire staged write set without blocking canonical progress", async () => {
  const replica = await create();
  await replica.enqueue({ operationId: "broken", intent: { ...operation(put("partial", "bad"), put("second", "bad")), fail: true } });
  assert.equal(await getRow(replica, "partial"), undefined);
  const summary = await replica.reconcile(response([entry("remote", 1, operation(put("canonical", "good")))]));
  assert.equal((await getRow(replica, "canonical"))!.value, "good");
  assert.equal(await getRow(replica, "partial"), undefined);
  assert.equal(await getRow(replica, "second"), undefined);
  assert.deepEqual(summary.previews, [{ operationId: "broken", status: "unavailable", reason: "Second write failed." }]);
  assert.equal(summary.status.pendingCount, 1);
});

test("accidentally async preview callbacks are unavailable without writing staged rows", async () => {
  const replica = await create({ model: { ...model, async previewIntent(view: RecordWriteView<typeof schema>, intent: WriteOperation) {
    apply(view, intent);
    throw new Error("Async preview rejected.");
  } } as unknown as typeof model });
  await replica.enqueue({ operationId: "async", intent: operation(put("a", "bad")) });
  assert.equal(await getRow(replica, "a"), undefined);
  const summary = await replica.reconcile(response());
  assert.equal(summary.previews[0].status, "unavailable");
  assert.match(summary.previews[0].reason, /must be synchronous/);
});

test("canonical application failures abort rows, receipts, notices, and cursors together", async () => {
  const database = createMemoryRecordDatabase({ streamId: "stream", schema });
  const replica = await openRecordReplica({ database, clientId: "local", model });
  await replica.enqueue({ operationId: "local", intent: operation(put("optimistic", "draft")) });
  const pending = await proposal(replica, "local");
  const before = await replica.status();
  const bad = entry("bad", 1, { ...operation(put("partial", "bad")), fail: true });
  await assert.rejects(replica.reconcile(response([bad], [rejected(pending)])), /Second write failed/);
  assert.deepEqual(await replica.status(), before);
  assert.equal((await getRow(replica, "optimistic"))!.value, "draft");
  assert.equal(await getRow(replica, "partial"), undefined);
  assert.deepEqual((await replica.readResolutions()).decisions, []);
  const good = entry("good", 1, operation(put("committed", "good")));
  await replica.reconcile(response([good]));
  assert.equal((await replica.status()).confirmedSequence, 1);
});

test("UI acknowledgement preserves permanent decisions and identity bindings", async () => {
  const replica = await create();
  await replica.enqueue({ operationId: "rejected", intent: operation(put("draft", "draft")) });
  const pending = await proposal(replica, "rejected");
  await replica.reconcile(response([], [rejected(pending, "original")]));
  await replica.acknowledgeResolutions(["rejected"]);
  await assert.rejects(replica.enqueue({ operationId: "rejected", intent: operation(put("draft", "again")) }), hasCode("identity-conflict"));
  await assert.rejects(replica.reconcile(response([], [rejected(pending, "changed")])), hasCode("divergence"));
  const conflicting = localEntry(pending, 1);
  await assert.rejects(replica.reconcile(response([conflicting])), hasCode("divergence"));
  assert.equal((await replica.status()).confirmedSequence, 0);
  assert.equal((await replica.status()).resolutionCount, 0);
});

test("canonical entries infer lost decisions and resolution pages do not repeat acknowledged notices", async () => {
  const replica = await create();
  await replica.enqueue({ operationId: "a", intent: operation(put("a", "a")) });
  await replica.enqueue({ operationId: "z", intent: operation(put("z", "z")) });
  const proposals = (await replica.prepareSyncRequest()).proposals;
  const committed = proposals.map((item, index) => localEntry(item, index + 1));
  await replica.reconcile(response(committed));
  const first = await replica.readResolutions({ limit: 1 });
  assert.equal(first.decisions[0].operationId, "a");
  assert.equal(first.nextAfter, "a");
  const last = await replica.readResolutions({ after: first.nextAfter, limit: 1 });
  assert.equal(last.decisions[0].operationId, "z");
  assert.equal(last.nextAfter, undefined);
  await replica.acknowledgeResolutions(["a", "a", "z", "unknown"]);
  await replica.reconcile(response(committed));
  assert.equal((await replica.readResolutions()).decisions.length, 0);
});

test("exact lookups detect delayed canonical divergence and future client-position reuse", async () => {
  const replica = await create();
  const first = entry("remote", 1, operation(put("a", "one")));
  await replica.reconcile(response([first]));
  await assert.rejects(replica.reconcile(response([{ ...first, operation: operation(put("a", "changed")) }])), hasCode("divergence"));
  await assert.rejects(replica.reconcile(response([{ ...first, operationId: "different" }])), hasCode("identity-conflict"));
  const future = { ...entry("foreign-local", 2, operation(put("b", "two"))), clientId: "local", clientSequence: 1 };
  await assert.rejects(replica.reconcile(response([future], [], 1, 2)), hasCode("identity-conflict"));
  assert.equal((await replica.status()).confirmedSequence, 1);
});

test("reopen binds stored identity, schema, and contract while concurrent enqueues allocate distinct positions", async () => {
  const database = createMemoryRecordDatabase({ streamId: "stream", schema });
  const one = await openRecordReplica({ database, clientId: "local", model });
  const two = await openRecordReplica({ database, clientId: "local", model });
  const identities = await Promise.all([one.enqueue({ operationId: "one", intent: operation(put("one", "one")) }),
    two.enqueue({ operationId: "two", intent: operation(put("two", "two")) })]);
  assert.deepEqual(identities.map(item => item.clientSequence).sort(), [1, 2]);
  assert.equal((await one.status()).pendingCount, 2);
  await assert.rejects(openRecordReplica({ database, clientId: "other", model }), hasCode("identity-conflict"));
  await assert.rejects(openRecordReplica({ database, clientId: "local", model: { ...model, contractVersion: "v2" } }), hasCode("contract-mismatch"));
  await one.close();
  const reopened = await openRecordReplica({ database, clientId: "local", model });
  assert.equal((await reopened.status()).pendingCount, 2);
  assert.equal((await getRow(reopened, "one"))!.value, "one");
  await assert.rejects(one.enqueue({ operationId: "closed", intent: operation() }), hasCode("closed"));
});

test("closing during intent hashing prevents a later durable enqueue", async () => {
  const replica = await create();
  const enqueuing = replica.enqueue({ operationId: "closed-during-hash", intent: operation(put("a", "a")) });
  await replica.close();
  await assert.rejects(enqueuing, hasCode("closed"));
});

test("single-proposal protocol preflight rejects unsendable wrapper depth without allocating identity", async () => {
  const replica = await create();
  let nested: JsonValue = "deep";
  for (let index = 0; index < 254; index++) nested = { child: nested };
  const before = await replica.status();
  await assert.rejects(replica.enqueue({ operationId: "too-deep", intent: nested as unknown as WriteOperation }), hasCode("limit-exceeded"));
  assert.deepEqual(await replica.status(), before);
  assert.deepEqual((await replica.prepareSyncRequest()).proposals, []);
});

test("normal edits, requests, and bounded reconciliation do not scan retained history", async () => {
  const database = createMemoryRecordDatabase({ streamId: "stream", schema });
  const scans: RecordInternalTable[] = [];
  const guarded: RecordDatabase<typeof schema> = { ...database, transaction(mode, run, options) {
    return database.transaction(mode, tx => run(new Proxy(tx, { get(target, property) {
      if (property === "scanInternal") return (table: RecordInternalTable, scan: InternalScan) => {
        scans.push(table);
        assert.ok(["pending", "outbox", "resolutions"].includes(table), `Unexpected history scan: ${table}`);
        return target.scanInternal(table, scan);
      };
      return Reflect.get(target, property);
    } })), options);
  } };
  const replica = await openRecordReplica({ database: guarded, clientId: "local", model, limits: { maximumEntries: 2048 } });
  const history = Array.from({ length: 1200 }, (_, index) => entry(`history-${index}`, index + 1, operation(put("shared", String(index)))));
  await replica.reconcile(response(history));
  database.resetMetrics();
  await replica.enqueue({ operationId: "new", intent: operation(put("local", "new")) });
  assert.equal(database.metrics().internalEntriesVisited, 0);
  assert.ok(database.metrics().rowReads <= 2);
  assert.equal(database.metrics().rowWrites, 1);
  await replica.prepareSyncRequest({ maximumProposals: 1 });
  assert.equal(database.metrics().internalEntriesVisited, 1);
  await replica.reconcile(response([history.at(-1)!], [], 1199, 1200));
  assert.ok(database.metrics().internalReads < 40);
  assert.equal((await getRow(replica, "shared"))!.value, "1199");
  assert.ok(scans.every(table => ["pending", "outbox", "resolutions"].includes(table)));
});

test("storage apply failures abort the edit instead of being converted into unavailable previews", async () => {
  const database = createMemoryRecordDatabase({ streamId: "stream", schema });
  let fail = false;
  const failing: RecordDatabase<typeof schema> = { ...database, transaction(mode, run, options) {
    return database.transaction(mode, tx => run(new Proxy(tx, { get(target, property) {
      if (property === "apply") return async (...args: Parameters<RecordTransaction<typeof schema>["apply"]>) => {
        if (fail) throw new Error("Storage write failed.");
        return target.apply(...args);
      };
      return Reflect.get(target, property);
    } })), options);
  } };
  const replica = await openRecordReplica({ database: failing, clientId: "local", model });
  const before = await replica.status();
  fail = true;
  await assert.rejects(replica.enqueue({ operationId: "failed", intent: operation(put("a", "a")) }), /Storage write failed/);
  assert.deepEqual(await replica.status(), before);
  assert.equal(await getRow(replica, "a"), undefined);
  assert.equal((await replica.prepareSyncRequest()).proposals.length, 0);
});

test("storage read failures abort previews and leave durable identity allocation untouched", async () => {
  const database = createMemoryRecordDatabase({ streamId: "stream", schema });
  let fail = false;
  const failing: RecordDatabase<typeof schema> = { ...database, transaction(mode, run, options) {
    return database.transaction(mode, tx => run(new Proxy(tx, { get(target, property) {
      if (property === "get") return async (...args: Parameters<RecordTransaction<typeof schema>["get"]>) => {
        if (fail) throw new Error("Storage read failed.");
        return target.get(...args);
      };
      return Reflect.get(target, property);
    } })), options);
  } };
  const replica = await openRecordReplica({ database: failing, clientId: "local", model });
  const before = await replica.status();
  fail = true;
  await assert.rejects(replica.enqueue({ operationId: "failed-read", intent: operation(put("a", "a")) }), /Storage read failed/);
  assert.deepEqual(await replica.status(), before);
  assert.equal((await replica.prepareSyncRequest()).proposals.length, 0);
});

function putWrite(write: RecordWrite<typeof schema>) {
  assert.ok(write.type === "put");
  return write;
}
