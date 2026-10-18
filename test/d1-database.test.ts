import type { AcceptedDecision, Codec, CommittedOperation, RejectedDecision } from "@mintcd/sync-engine";
import type { D1Binding, D1CollectionMappings, D1RecordDatabaseOptions } from "@mintcd/sync-engine/adapters/d1";
import { createD1RecordMigration, openD1RecordDatabase } from "@mintcd/sync-engine/adapters/d1";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import type { RecordCursor, RecordQuery, RecordTransaction, RecordWrite } from "@mintcd/sync-engine/records";
import { compareRecordKeys, defineRecordSchema, openRecordReplica } from "@mintcd/sync-engine/records";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { noteCollections } from "./fixtures/d1-notes.js";
import { createD1Fixture, deferred, interceptBinding } from "./fixtures/d1-runtime.js";
import type { Note, NoteRejection, RenameIntent, SetTitleOperation } from "./fixtures/record-notes.js";
import { initialRows, recordModel, schema } from "./fixtures/record-notes.js";
const { d1SortKey } = await import(pathToFileURL(resolve("dist/adapters/d1/keys.js")).href) as typeof import("../dist/adapters/d1/keys.js");

const hasCode = (code: string) => (error: unknown) => error instanceof Error && "code" in error && error.code === code;
const note = (id: string, rank: number, folder = "inbox") => ({ id, title: id, folder, rank });
async function setup(t: TestContext, options: Partial<D1RecordDatabaseOptions<typeof schema, RenameIntent, SetTitleOperation, NoteRejection>> = {}) {
  const fixture = await createD1Fixture(t);
  await fixture.database.exec(createD1RecordMigration({ schema, collections: noteCollections }));
  const openOptions = { database: fixture.database, streamId: "notes", model: recordModel, collections: noteCollections, initialRows, ...options };
  return { ...fixture, openOptions, store: await openD1RecordDatabase(openOptions) };
}

test("D1 sortable keys preserve portable numeric, UTF-16 and tuple order", () => {
  const parts = [-Number.MAX_VALUE, -10, -1, -Number.MIN_VALUE, -0, 0, Number.MIN_VALUE, 1, 2, 10, Number.MAX_VALUE,
    "", "\0", "a", "a\0", "aa", "\ud7ff", "\ud800", "\ud83d\ude00", "\udfff", "\ue000", "\uffff"];
  const keys = parts.flatMap(value => [[value], [value, 0], [value, ""]]);
  const portable = [...keys].sort(compareRecordKeys);
  const sql = [...keys].sort((a, b) => d1SortKey(a) < d1SortKey(b) ? -1 : d1SortKey(a) > d1SortKey(b) ? 1 : 0);
  assert.deepEqual(sql, portable);
  assert.equal(d1SortKey([-0]), d1SortKey([0]));
  const prefix = d1SortKey(["a"], true);
  for (const key of [["a"], ["a", 2], ["a", "\0"]]) assert(d1SortKey(key) >= prefix && d1SortKey(key) < prefix + "z");
  assert(d1SortKey(["aa"]) >= prefix + "z");
});

test("D1 migrations are deterministic, explicit, bound to the layout and idempotent", async t => {
  const { database, store, openOptions } = await setup(t);
  const sql = createD1RecordMigration({ schema, collections: noteCollections });
  assert.equal(sql, createD1RecordMigration({ schema, collections: noteCollections }));
  await database.exec(sql);
  const queried = await database.prepare("SELECT title, folder, rank FROM notes WHERE __sync_stream = ?").bind("notes").all();
  assert.deepEqual(queried.results, [{ title: "Untitled", folder: "inbox", rank: 1 }]);
  const before = await store.transaction("readonly", tx => tx.get("confirmed", "notes", ["note-1"]));
  const changedSchema = defineRecordSchema({ ...schema, version: "changed" });
  await assert.rejects(openD1RecordDatabase({ ...openOptions, model: { ...recordModel, schema: changedSchema } }), hasCode("contract-mismatch"));
  await assert.rejects(database.exec(createD1RecordMigration({ schema: changedSchema, collections: noteCollections })));
  const after = await store.transaction("readonly", tx => tx.get("confirmed", "notes", ["note-1"]));
  assert.deepEqual(after, before);
});

test("D1 rejects unmigrated or unsafe mappings without creating runtime tables", async t => {
  const { database } = await createD1Fixture(t);
  await assert.rejects(openD1RecordDatabase({ database, streamId: "notes", model: recordModel, collections: noteCollections }), hasCode("corrupt-state"));
  assert.deepEqual((await database.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'sync_%'").all()).results, []);
  assert.throws(() => createD1RecordMigration({ schema, collections: { notes: { table: 'notes; DROP TABLE notes' } } }), hasCode("invalid-input"));
  assert.throws(() => createD1RecordMigration({ schema, collections: { notes: { table: "sync_meta" } } }), hasCode("invalid-input"));
  assert.throws(() => createD1RecordMigration({ schema, collections: { notes: { table: "notes", columns: { __sync_data: { type: "TEXT", value: () => "" } } } } }), hasCode("invalid-input"));
});

test("D1 indexed pages and staged changes match the memory reference", async t => {
  const { store } = await setup(t);
  const memory = createMemoryRecordDatabase({ streamId: "notes", schema, initialRows });
  const rows = [note("n-10", 10), note("n-2", 2), note("n-2b", 2), note("n-neg", -2), note("n-zero", 0), note("n-other", 1, "other")];
  const writes: RecordWrite<typeof schema>[] = rows.map(row => ({ type: "put", collection: "notes", row }));
  await store.transaction("readwrite", tx => tx.apply("confirmed", writes));
  await memory.transaction("readwrite", tx => tx.apply("confirmed", writes));
  const queries: RecordQuery<typeof schema>[] = [
    { collection: "notes", limit: 3 },
    { collection: "notes", index: "byFolder", prefix: ["inbox"], limit: 2 },
    { collection: "notes", index: "byRank", lower: { key: [-2], inclusive: false }, upper: { key: [10], inclusive: false }, limit: 2 },
    { collection: "notes", index: "byRank", direction: "desc", limit: 2 },
    { collection: "notes", index: "byFolder", prefix: ["other"], upper: { key: ["inbox"] }, limit: 4 },
  ];
  for (const query of queries) {
    let cursor: RecordCursor | undefined;
    for (let page = 0; page < 10; page++) {
      const input = { ...query, ...(cursor ? { cursor } : {}) };
      const actual = await store.transaction("readonly", tx => tx.query("confirmed", input));
      const expected = await memory.transaction("readonly", tx => tx.query("confirmed", input));
      assert.deepEqual(actual, expected);
      if (!actual.value.nextCursor) break;
      cursor = actual.value.nextCursor;
    }
  }
  const staged = async (tx: RecordTransaction<typeof schema>) => {
    await tx.apply("confirmed", [
      { type: "delete", collection: "notes", key: ["n-neg"] },
      { type: "put", collection: "notes", row: note("n-10", -5) },
      { type: "put", collection: "notes", row: note("n-new", 2) },
    ]);
    return tx.query("confirmed", { collection: "notes", index: "byRank", limit: 5 });
  };
  assert.deepEqual(await store.transaction("readwrite", staged), await memory.transaction("readwrite", staged));
});

test("D1 SQL query plans seek declared indexes and omit unchanged row writes", async t => {
  const { database, store, openOptions } = await setup(t);
  const seen: string[] = [];
  const traced = interceptBinding(database, { batch(statements) { seen.push(...statements.map(statement => { assert.ok("sql" in statement); return String(statement.sql); })); return database.batch(statements); } });
  const tracked = await openD1RecordDatabase({ ...openOptions, database: traced });
  await tracked.transaction("readwrite", async tx => {
    await tx.apply("confirmed", initialRows);
    await tx.apply("confirmed", [{ type: "delete", collection: "notes", key: ["absent"] }]);
  });
  assert.deepEqual(seen, []);
  const plan = await database.prepare('EXPLAIN QUERY PLAN SELECT __sync_data FROM notes WHERE __sync_stream = ? AND __sync_index_0 >= ? AND __sync_index_0 < ? ORDER BY __sync_index_0, __sync_key LIMIT 3')
    .bind("notes", d1SortKey(["inbox"], true), d1SortKey(["inbox"], true) + "z").all<{ detail: string }>();
  assert(plan.results.some(row => /SEARCH.*USING INDEX notes_sync_i0/.test(row.detail)), JSON.stringify(plan.results));
  const row = (await store.transaction("readonly", tx => tx.get("confirmed", "notes", ["note-1"]))).value;
  row!.title = "owned copy";
  assert.equal((await store.transaction("readonly", tx => tx.get("confirmed", "notes", ["note-1"]))).value!.title, "Untitled");
});

test("D1 abort and caught write-set validation cannot leave partial rows or metadata", async t => {
  const { store } = await setup(t);
  await assert.rejects(store.transaction("readwrite", async tx => {
    await tx.apply("confirmed", [{ type: "put", collection: "notes", row: note("transient", 2) }]);
    await tx.putInternal("meta", ["custom"], { marker: true });
    throw new Error("stop plan");
  }), /stop plan/);
  const before = await store.transaction("readonly", async tx => ({ row: await tx.get("confirmed", "notes", ["transient"]), meta: await tx.getInternal("meta", ["custom"]) }));
  assert.deepEqual(before, { revision: 0, value: { row: undefined, meta: undefined } });
  await store.transaction("readwrite", async tx => {
    await tx.apply("confirmed", [{ type: "put", collection: "notes", row: note("kept", 1) }]);
    await assert.rejects(tx.apply("confirmed", [
      { type: "put", collection: "notes", row: note("discarded", 2) },
      { type: "put", collection: "notes", row: { id: "invalid" } as Note },
    ]));
  });
  const found = await store.transaction("readonly", tx => tx.query("confirmed", { collection: "notes", limit: 10 }));
  assert.deepEqual(found.value.rows.map(row => row.id), ["kept", "note-1"]);
  assert.equal(found.revision, 1);
});

test("D1 guards expected revisions and rejects a mixed read plan", async t => {
  const { store, openOptions } = await setup(t);
  const other = await openD1RecordDatabase(openOptions);
  await assert.rejects(store.transaction("readwrite", () => {}, { expectedRevision: 1 }), hasCode("commit-conflict"));
  const read = deferred();
  const resume = deferred();
  const pending = store.transaction("readonly", async tx => {
    const row = await tx.get("confirmed", "notes", ["note-1"]);
    read.resolve();
    await resume.promise; // Deterministic test-only interleaving between native reads.
    return { row, later: await tx.get("confirmed", "notes", ["note-1"]) };
  });
  await read.promise;
  await other.transaction("readwrite", tx => tx.apply("confirmed", [{ type: "put", collection: "notes", row: { ...initialRows[0].row, title: "Concurrent" } }]));
  resume.resolve();
  await assert.rejects(pending, hasCode("commit-conflict"));
});

test("D1 streams are isolated and genesis is never reapplied on reopen", async t => {
  const { store, openOptions, database } = await setup(t);
  const other = await openD1RecordDatabase({ ...openOptions, streamId: "private/other", initialRows: [{ type: "put", collection: "notes", row: note("private", 5) }] });
  assert.equal((await other.transaction("readonly", tx => tx.get("confirmed", "notes", ["note-1"]))).value, undefined);
  assert.equal((await store.transaction("readonly", tx => tx.get("confirmed", "notes", ["private"]))).value, undefined);
  await store.transaction("readwrite", tx => tx.apply("confirmed", [{ type: "put", collection: "notes", row: { ...initialRows[0].row, title: "Edited" } }]));
  const reopened = await openD1RecordDatabase(openOptions);
  assert.equal((await reopened.transaction("readonly", tx => tx.get("confirmed", "notes", ["note-1"]))).value!.title, "Edited");
  assert.equal((await database.prepare("SELECT COUNT(*) AS count FROM sync_streams").all()).results[0].count, 2);
  await assert.rejects(openRecordReplica({ database: store, clientId: "browser", model: recordModel }), hasCode("invalid-input"));
  assert.equal((await store.transaction("readonly", tx => tx.getInternal("meta", ["replica"]))).value, undefined);
});

test("D1 byte and statement budgets fail before issuing any batch mutation", async t => {
  const { database, openOptions } = await setup(t);
  let calls = 0;
  const traced = interceptBinding(database, { batch(statements) { calls++; return database.batch(statements); } });
  const store = await openD1RecordDatabase({ ...openOptions, database: traced, limits: { maximumStatements: 2 } });
  await assert.rejects(store.transaction("readwrite", tx => tx.apply("confirmed", [{ type: "put", collection: "notes", row: note("limited", 1) }])), hasCode("limit-exceeded"));
  const bytesLimited = await openD1RecordDatabase({ ...openOptions, database: traced, limits: { maximumBytes: 10 } });
  await assert.rejects(bytesLimited.transaction("readwrite", tx => tx.putInternal("meta", ["limit"], "payload")), hasCode("limit-exceeded"));
  assert.equal(calls, 0);
  assert.equal((await store.transaction("readonly", tx => tx.get("confirmed", "notes", ["limited"]))).value, undefined);
});

test("D1 rich canonical payloads and rejection reasons round-trip through declared codecs", async t => {
  const { database } = await createD1Fixture(t);
  const dateCodec: Codec<Date> = { encode: value => value.toISOString(), decode: value => { if (typeof value !== "string") throw new Error("Date required"); return new Date(value); } };
  const model = { ...recordModel, operation: dateCodec, rejection: dateCodec, operationReads: () => [], applyCommitted: () => {}, previewOperation: () => ({ status: "applied" as const }) };
  await database.exec(createD1RecordMigration({ schema, collections: noteCollections }));
  const store = await openD1RecordDatabase({ database, streamId: "dates", model, collections: noteCollections });
  const instant = new Date("2026-10-16T12:00:00.000Z");
  const accepted = { status: "accepted", operationId: "accepted", clientId: "c", clientSequence: 1, intentHash: "hash", sequence: 1, operation: instant };
  const rejected = { status: "rejected", operationId: "rejected", clientId: "c", clientSequence: 2, intentHash: "hash", reason: instant };
  await store.transaction("readwrite", async tx => {
    await tx.putInternal("canonical", [1], { ...accepted });
    await tx.putInternal("decisions", ["accepted"], accepted);
    await tx.putInternal("decisions", ["rejected"], rejected);
  });
  const reopened = await openD1RecordDatabase({ database, streamId: "dates", model, collections: noteCollections });
  const values = await reopened.transaction("readonly", async tx => ({ accepted: await tx.getInternal<AcceptedDecision<Date>>("decisions", ["accepted"]), rejected: await tx.getInternal<RejectedDecision<Date>>("decisions", ["rejected"]), canonical: await tx.getInternal<CommittedOperation<Date>>("canonical", [1]) }));
  assert.deepEqual(values.value.accepted!.operation, instant);
  assert.deepEqual(values.value.rejected!.reason, instant);
  assert.deepEqual(values.value.canonical!.operation, instant);
});

test("D1 maps binary SQL columns and excludes read-replica sessions at runtime", async t => {
  const { database } = await createD1Fixture(t);
  const collections: D1CollectionMappings<typeof schema> = { notes: { table: "notes", columns: {
    binary_title: { type: "BLOB", value: row => new TextEncoder().encode(row.title).buffer },
    integer_rank: { type: "INTEGER", value: row => row.rank, indexed: true },
  } } };
  await database.exec(createD1RecordMigration({ schema, collections }));
  const options = { database, streamId: "binary", model: recordModel, collections, initialRows };
  const store = await openD1RecordDatabase(options);
  assert.deepEqual((await database.prepare("SELECT hex(binary_title) AS bytes, integer_rank FROM notes").all()).results,
    [{ bytes: "556E7469746C6564", integer_rank: 1 }]);
  await assert.rejects(store.transaction("readwrite", tx => tx.apply("confirmed", [{ type: "put", collection: "notes", row: note("fraction", 0.5) }])), hasCode("invalid-input"));
  await assert.rejects(openD1RecordDatabase({ ...options, database: { ...database, getBookmark: () => null } as unknown as D1Binding }), hasCode("invalid-input"));
});
