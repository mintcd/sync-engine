import type { PrepareSyncOptions, AcceptedDecision as TypedAcceptedDecision, Decision as TypedDecision, RejectedDecision as TypedRejectedDecision } from "@mintcd/sync-engine";
import { decodeSyncResponse, encodeSyncResponse } from "@mintcd/sync-engine";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { createSyncEngine } from "@mintcd/sync-engine/client";
import type { CrudModelDefinition, CrudOperation, CrudRow, CrudSchema, RecordWrite } from "@mintcd/sync-engine/records";
import { createCrudPolicy, crudCollections, defineCrudModel, loadDeclaredRecordView, openRecordReplica } from "@mintcd/sync-engine/records";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import assert from "node:assert/strict";
import test from "node:test";
type Definition = ReturnType<typeof definition>;
type Note = CrudRow<Definition["collections"]["notes"]>;
interface InvalidDefinition {
  contractVersion: string; schemaVersion?: string; extra?: unknown;
  collections: Record<string, { fields: Record<string, { type: string; enum?: unknown; optional?: unknown; extra?: unknown }>; primaryKey: string[]; indexes: Record<string, string[]> }>;
}

function definition() {
  return { contractVersion: "crud/1", schemaVersion: "crud-schema/1", collections: {
    notes: { fields: {
      id: { type: "string" as const }, title: { type: "string" as const }, folder: { type: "string" as const, enum: ["inbox", "archive"] },
      rank: { type: "number" as const }, done: { type: "boolean" as const }, description: { type: "string" as const, optional: true as const }, label: { type: "string" as const, nullable: true as const },
    }, primaryKey: ["id"] as ["id"], indexes: { byFolder: ["folder", "rank"], byDescription: ["description"], byLabel: ["label"] } },
    children: { fields: { parentId: { type: "string" as const }, order: { type: "number" as const }, value: { type: "string" as const } }, primaryKey: ["parentId", "order"] as ["parentId", "order"] },
  } };
}
const note = (id = "n1", changes: Partial<Note> = {}): Note => ({ id, title: "Original", folder: "inbox", rank: 1, done: false, label: null, ...changes });
const invalid = (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid-input";
async function setup(initialRows: RecordWrite<CrudSchema<Definition>>[] = [{ type: "put", collection: "notes", row: note() }]) {
  const model = defineCrudModel(definition());
  const database = createMemoryRecordDatabase({ streamId: "crud", schema: model.schema, initialRows });
  const authority = createRecordSyncAuthority({ database, model, policy: createCrudPolicy(model) });
  const client = async (clientId: string) => {
    const replica = await openRecordReplica({ database: createMemoryRecordDatabase({ streamId: "crud", schema: model.schema, initialRows }), clientId, model });
    const sync = async (options?: PrepareSyncOptions) => {
      const request = await replica.prepareSyncRequest(options);
      const response = await authority.synchronize(request, undefined);
      return { response, summary: await replica.reconcile(response) };
    };
    return { replica, sync };
  };
  return { model, database, authority, client };
}

test("CRUD declarations create isolated frozen record schemas and sparse index metadata", () => {
  const input = definition();
  const model = defineCrudModel(input);
  (input.collections.notes.fields.title as { type: string }).type = "number";
  (input.collections.notes.primaryKey as string[])[0] = "rank";
  input.collections.notes.indexes.byFolder.push("id");
  assert.equal(model.contractVersion, "crud/1");
  assert.equal(model.schema.version, "crud-schema/1");
  assert.deepEqual(model.schema.collections.notes.key(note()), ["n1"]);
  assert.deepEqual(model.schema.collections.notes.indexes.byFolder.key(note()), ["inbox", 1]);
  assert.equal(model.schema.collections.notes.indexes.byDescription.key(note()), undefined);
  assert.equal(model.schema.collections.notes.indexes.byLabel.key(note()), undefined);
  assert.deepEqual(model.schema.collections.notes.indexes.byLabel.key(note("n1", { label: "urgent" })), ["urgent"]);
  assert.deepEqual(crudCollections(model).notes.sparseIndexes, { byDescription: ["description"], byLabel: ["label"] });
  assert.throws(() => { (model.definition.collections.notes.fields.title as { type: string }).type = "number"; }, TypeError);
  assert.throws(() => (model.definition.collections.notes.primaryKey as string[]).push("title"), TypeError);
  assert.equal(model.definition.collections.notes.fields.title.type, "string");
  const fallback = definition();
  delete (fallback as Partial<Definition>).schemaVersion;
  assert.equal(defineCrudModel(fallback).schema.version, fallback.contractVersion);
});

test("CRUD row, intent and operation codecs enforce field types, enum values and immutable keys", () => {
  const model = defineCrudModel(definition());
  const codec = model.schema.collections.notes.codec;
  assert.deepEqual(codec.decode(note()), note());
  assert.deepEqual(codec.decode(note("n1", { description: "Optional", label: "work" })), note("n1", { description: "Optional", label: "work" }));
  const cases = [
    { ...note(), unexpected: true }, { ...note(), title: 1 }, { ...note(), rank: Infinity }, { ...note(), rank: NaN },
    { ...note(), rank: 1n }, { ...note(), done: "false" }, { ...note(), folder: "missing" },
    { ...note(), description: undefined }, { ...note(), description: null }, { ...note(), label: undefined },
  ];
  for (const value of cases) assert.throws(() => codec.decode(value), invalid);
  const missing: Partial<Note> = note(); delete missing.title;
  assert.throws(() => codec.decode(missing), invalid);
  assert.throws(() => codec.decode(new Date()), invalid);
  assert.throws(() => codec.decode({ ...note(), [Symbol("hidden")]: "bad" }), invalid);
  assert.throws(() => codec.decode(Object.defineProperty(note(), "title", { get: () => "hidden", enumerable: true })), invalid);
  for (const changes of [{ id: "changed" }, { unknown: 1 }, {}, { title: undefined }]) {
    assert.throws(() => model.intent.decode({ type: "update", collection: "notes", key: ["n1"], changes }), invalid);
  }
  for (const key of [[1], [], ["n1", "extra"], [null]]) {
    assert.throws(() => model.intent.decode({ type: "delete", collection: "notes", key }), invalid);
  }
  assert.throws(() => model.intent.decode({ type: "put", collection: "notes", row: note() }), invalid);
  assert.throws(() => model.operation.decode({ type: "update", collection: "notes", key: ["n1"], changes: { title: "New" } }), invalid);
  assert.throws(() => model.intent.decode({ type: "delete", collection: "missing", key: ["n1"] }), invalid);
  assert.throws(() => model.intent.decode({ type: "delete", collection: "notes", key: ["n1"], extra: true }), invalid);
  assert.deepEqual(model.rejection.decode({ code: "invalid-title", message: "A title is required." }), { code: "invalid-title", message: "A title is required." });
  assert.deepEqual(model.rejection.decode({ code: "a".repeat(128), message: "a".repeat(1024) }), { code: "a".repeat(128), message: "a".repeat(1024) });
  for (const code of ["", "Forbidden", "invalid_title", "invalid title", "-invalid", "invalid-", "invalid--title", "a".repeat(129), 1, null]) {
    assert.throws(() => model.rejection.decode({ code, message: "Public message" }), invalid);
  }
  for (const message of ["", "   ", "a".repeat(1025), 1, null]) {
    assert.throws(() => model.rejection.decode({ code: "forbidden", message }), invalid);
  }
});

test("invalid CRUD declarations fail before storage is opened", () => {
  const cases: ((value: InvalidDefinition) => void)[] = [
    value => { value.collections = {}; },
    value => { value.collections.notes.primaryKey = []; },
    value => { value.collections.notes.primaryKey = ["id", "id"]; },
    value => { value.collections.notes.primaryKey = ["missing"]; },
    value => { value.collections.notes.primaryKey = ["done"]; },
    value => { value.collections.notes.primaryKey = ["description"]; },
    value => { value.collections.notes.primaryKey = ["label"]; },
    value => { value.collections.notes.indexes.byDone = ["done"]; },
    value => { value.collections.notes.indexes.byMissing = ["missing"]; },
    value => { value.collections.notes.fields.title.enum = ["same", "same"]; },
    value => { value.collections.notes.fields.title.enum = []; },
    value => { value.collections.notes.fields.title.enum = [1]; },
    value => { value.collections.notes.fields.title.type = "date"; },
    value => { value.collections.notes.fields.title.optional = "yes"; },
    value => { value.collections.notes.fields.title.optional = undefined; },
    value => {
      value.collections.notes.fields = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`field${index}`, { type: "string" as const }]));
      value.collections.notes.primaryKey = Object.keys(value.collections.notes.fields);
    },
    value => { value.collections.notes.fields.title.extra = true; },
    value => { value.extra = "unexpected"; },
  ];
  for (const change of cases) {
    const value = definition() as unknown as InvalidDefinition; change(value);
    assert.throws(() => defineCrudModel(value as unknown as CrudModelDefinition), invalid);
  }
});

test("CRUD fluent mutations persist optimistic rows and reconcile canonical puts and deletes", async () => {
  const { model, authority, client } = await setup([]);
  const { replica } = await client("browser");
  const engine = await createSyncEngine({ replica, transport: { exchange: request => authority.synchronize(request, undefined) }, collections: crudCollections(model) });
  await engine.from("notes").insert(note(), { operationId: "insert" });
  assert.deepEqual((await engine.from("notes").get(["n1"])).row, note());
  assert.equal((await engine.status()).replica.pendingCount, 1);
  await engine.sync();
  const inserted = (await engine.readResolutions()).decisions[0];
  assert.equal(inserted.status, "accepted");
  assert.deepEqual(inserted.operation, { type: "put", collection: "notes", row: note() });
  await engine.from("notes").update(["n1"], { title: "Next", done: true }, { operationId: "update" });
  assert.equal((await engine.from("notes").get(["n1"])).row!.title, "Next");
  await engine.sync();
  await engine.from("notes").delete(["n1"], { operationId: "delete" });
  assert.equal((await engine.from("notes").get(["n1"])).row, undefined);
  await engine.sync();
  assert.equal((await engine.status()).replica.pendingCount, 0);
  assert.equal((await engine.status()).replica.confirmedSequence, 3);
  assert.deepEqual([...(await engine.readResolutions()).decisions].map(acceptedDecision).sort((left, right) => left.sequence - right.sequence).map(item => item.operation.type), ["put", "put", "delete"]);
  await engine.close();
});

test("concurrent field patches merge against current confirmed rows and replay to the same result", async () => {
  const { model, database, client } = await setup();
  const alice = await client("alice");
  const bob = await client("bob");
  await alice.replica.enqueue({ operationId: "alice-title", intent: { type: "update", collection: "notes", key: ["n1"], changes: { title: "Alice" } } });
  await bob.replica.enqueue({ operationId: "bob-rank", intent: { type: "update", collection: "notes", key: ["n1"], changes: { rank: 2 } } });
  const first = await alice.sync();
  const second = await bob.sync();
  await alice.sync();
  const expected = note("n1", { title: "Alice", rank: 2 });
  assert.deepEqual((await alice.replica.get("notes", ["n1"])).row, expected);
  assert.deepEqual((await bob.replica.get("notes", ["n1"])).row, expected);
  assert.deepEqual(putOperation(acceptedDecision(second.response.decisions[0]).operation).row, expected, "The canonical put includes the first client's unrelated field patch");
  assert.deepEqual((await database.transaction("readonly", tx => tx.get("confirmed", "notes", ["n1"]))).value, expected);
  const replay = createMemoryRecordDatabase({ streamId: "replay", schema: model.schema, initialRows: [{ type: "put", collection: "notes", row: note() }] });
  for (const entry of [...first.response.entries, ...second.response.entries.filter(entry => entry.sequence > 1)]) {
    await replay.transaction("readwrite", async tx => {
      const loaded = await loadDeclaredRecordView(tx, "confirmed", model.operationReads(entry.operation));
      model.applyCommitted(loaded.view, entry.operation);
      await tx.apply("confirmed", loaded.writes());
    });
  }
  assert.deepEqual((await replay.transaction("readonly", tx => tx.get("confirmed", "notes", ["n1"]))).value, expected);
});

test("duplicate inserts resolve as rejections without replacing the authority's existing record", async () => {
  const { client } = await setup([]);
  const alice = await client("alice");
  const bob = await client("bob");
  await alice.replica.enqueue({ operationId: "alice", intent: { type: "insert", collection: "notes", row: note("same", { title: "Alice" }) } });
  await bob.replica.enqueue({ operationId: "bob", intent: { type: "insert", collection: "notes", row: note("same", { title: "Bob" }) } });
  await alice.sync();
  const { response } = await bob.sync();
  assert.equal(response.decisions[0].status, "rejected");
  assert.equal(response.decisions[0].reason.code, "already-exists");
  assert.equal((await bob.replica.get("notes", ["same"])).row!.title, "Alice");
  assert.equal((await bob.replica.status()).pendingCount, 0);
});

test("pending updates become unavailable after a remote delete and receive a durable rejection", async () => {
  const { client } = await setup();
  const alice = await client("alice");
  const bob = await client("bob");
  await alice.replica.enqueue({ operationId: "alice-update", intent: { type: "update", collection: "notes", key: ["n1"], changes: { title: "Alice" } } });
  await bob.replica.enqueue({ operationId: "bob-delete", intent: { type: "delete", collection: "notes", key: ["n1"] } });
  await bob.sync();
  const rebase = await alice.sync({ maximumProposals: 0 });
  assert.equal(rebase.summary.previews[0].status, "unavailable");
  assert.equal((await alice.replica.get("notes", ["n1"])).row, undefined);
  assert.equal((await alice.replica.status()).pendingCount, 1);
  const rejected = await alice.sync();
  assert.equal(rejectedDecision(rejected.response.decisions[0]).reason.code, "not-found");
  assert.equal((await alice.replica.readResolutions()).decisions[0].status, "rejected");
  assert.equal((await alice.replica.status()).pendingCount, 0);
});

test("delete is idempotent and compound-key CRUD targets only the declared record", async () => {
  const { client } = await setup([]);
  const { replica, sync } = await client("browser");
  await replica.enqueue({ operationId: "insert-child", intent: { type: "insert", collection: "children", row: { parentId: "p", order: 2, value: "Child" } } });
  await sync();
  await replica.enqueue({ operationId: "update-child", intent: { type: "update", collection: "children", key: ["p", 2], changes: { value: "Changed" } } });
  await sync();
  assert.equal((await replica.get("children", ["p", 2])).row!.value, "Changed");
  await replica.enqueue({ operationId: "delete-missing", intent: { type: "delete", collection: "children", key: ["p", 3] } });
  assert.equal((await sync()).response.decisions[0].status, "accepted");
  assert.equal((await replica.get("children", ["p", 2])).row!.value, "Changed");
});

test("CRUD intent builders snapshot and validate values before enqueue", () => {
  const model = defineCrudModel(definition());
  const collections = crudCollections(model);
  const original = note();
  const inserted = collections.notes.mutations.insert(original);
  original.title = "Mutated after creation";
  assert.equal(inserted.row.title, "Original");
  const key: [string] = ["n1"], changes = { title: "Next" };
  const updated = collections.notes.mutations.update(key, changes);
  key[0] = "different"; changes.title = "Mutated";
  assert.deepEqual(updated.key, ["n1"]);
  assert.equal(updated.changes.title, "Next");
  assert.throws(() => collections.notes.mutations.update(["n1"], { id: "different" } as unknown as { title: string }), invalid);
  assert.throws(() => collections.notes.mutations.insert({ id: "missing-fields" } as Note), invalid);
});

test("application authority rejections survive wire encoding and durable replica recovery", async () => {
  const model = defineCrudModel(definition());
  const initialRows: RecordWrite<CrudSchema<Definition>>[] = [{ type: "put", collection: "notes", row: note() }];
  const database = createMemoryRecordDatabase({ streamId: "custom-rejections", schema: model.schema, initialRows });
  const policy = createCrudPolicy(model);
  const authority = createRecordSyncAuthority({
    database: createMemoryRecordDatabase({ streamId: "custom-rejections", schema: model.schema, initialRows }), model,
    policy(view, proposal, context: { canWrite: boolean }) {
      if (!context.canWrite) return { status: "rejected", reason: { code: "forbidden", message: "Writing is not permitted." } };
      if (proposal.intent.type === "update" && proposal.intent.collection === "notes" && proposal.intent.changes.title?.trim() === "") return { status: "rejected", reason: { code: "invalid-title", message: "A title is required." } };
      return policy(view, proposal, undefined);
    },
  });
  const replica = await openRecordReplica({ database, clientId: "browser", model });
  for (const [operationId, canWrite] of [["forbidden", false], ["invalid", true]] as const) {
    await replica.enqueue({ operationId, intent: { type: "update", collection: "notes", key: ["n1"], changes: { title: "  " } } });
    const response = await authority.synchronize(await replica.prepareSyncRequest(), { canWrite });
    const decoded = decodeSyncResponse(encodeSyncResponse(response, model), model);
    await replica.reconcile(decoded);
    assert.equal((await replica.get("notes", ["n1"])).row!.title, "Original", "A rejected preview must roll back");
  }
  await replica.close();
  const recovered = await openRecordReplica({ database, clientId: "browser", model, requireExisting: true });
  assert.deepEqual((await recovered.readResolutions()).decisions.map(decision => rejectedDecision(decision).reason).sort((left, right) => left.code.localeCompare(right.code)), [
    { code: "forbidden", message: "Writing is not permitted." },
    { code: "invalid-title", message: "A title is required." },
  ]);
  assert.equal((await recovered.status()).pendingCount, 0);
  await recovered.close();
});

function rejectedDecision<Operation, Rejection>(decision: TypedDecision<Operation, Rejection>): TypedRejectedDecision<Rejection> {
  assert.ok(decision.status === "rejected");
  return decision;
}

function acceptedDecision<Operation, Rejection>(decision: TypedDecision<Operation, Rejection>): TypedAcceptedDecision<Operation> {
  assert.ok(decision.status === "accepted");
  return decision;
}

function putOperation(operation: CrudOperation<Definition>) {
  assert.ok(operation.type === "put");
  return operation;
}
