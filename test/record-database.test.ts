import type { Codec } from "@mintcd/sync-engine";
import { SyncError } from "@mintcd/sync-engine";
import type { RecordArea, RecordDatabase, RecordWrite, RecordPage, RecordQuery, RecordTransaction, RecordCursor, RecordKey, RecordRead } from "@mintcd/sync-engine/records";
import type { Note } from "./fixtures/record-notes.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { compareRecordKeys, encodeRecordKey } from "@mintcd/sync-engine/records";
import { addressKey, defineRecordSchema, normalizeRecord, recordAddress } from "@mintcd/sync-engine/records";
import { loadDeclaredRecordView } from "@mintcd/sync-engine/records";
import { schema } from "./fixtures/record-notes.js";

type IdRow = { id: string | number };
const idCodec: Codec<IdRow> = {
  encode: row => ({ ...row }),
  decode(value) {
    assert.ok(value !== null && typeof value === "object" && "id" in value && (typeof value.id === "string" || typeof value.id === "number"));
    return { ...value, id: value.id };
  },
};
type OptionalRankRow = { id: string; rank?: number };
const optionalRankCodec: Codec<OptionalRankRow> = {
  encode: row => ({ ...row }),
  decode(value) {
    assert.ok(value !== null && typeof value === "object" && "id" in value && typeof value.id === "string");
    assert.ok(!("rank" in value) || typeof value.rank === "number");
    return { ...value, id: value.id } as OptionalRankRow;
  },
};

const hasCode = (code: string) => (error: unknown) => error instanceof Error && "code" in error && error.code === code;
const note = (id: string, rank = 0, folder = "inbox", title = id) => ({ id, rank, folder, title });
const put = (row: Note): Extract<RecordWrite<typeof schema>, { type: "put" }> => ({ type: "put", collection: "notes", row });
const del = (id: string): Extract<RecordWrite<typeof schema>, { type: "delete" }> => ({ type: "delete", collection: "notes", key: [id] });
const create = (rows: Note[] = [], streamId = "stream") => createMemoryRecordDatabase({
  streamId, schema, initialRows: rows.map(put),
});
const query = async (db: RecordDatabase<typeof schema>, input: RecordQuery<typeof schema>, area: RecordArea = "visible") => (await db.transaction("readonly", tx => tx.query(area, input))).value;
const get = async (db: RecordDatabase<typeof schema>, id: string, area: RecordArea = "visible") => (await db.transaction("readonly", tx => tx.get(area, "notes", [id]))).value;
const write = (db: RecordDatabase<typeof schema>, writes: readonly RecordWrite<typeof schema>[], area: RecordArea = "visible") => db.transaction("readwrite", tx => tx.apply(area, writes));
const ids = (page: RecordPage<Note>) => page.rows.map(row => row.id);

test("record keys have portable typed tuple ordering and collision-free identities", () => {
  const keys = [["a", 2], ["a"], [10], [2], ["10"], ["a", "2"], ["😀"], ["\uffff"]];
  assert.deepEqual(keys.sort(compareRecordKeys), [[2], [10], ["10"], ["a"], ["a", 2], ["a", "2"], ["😀"], ["\uffff"]]);
  const distinct = [[1], ["1"], ["a,b"], ["a", "b"], ["a\u0000b"], ["a", "\u0000b"], [""], ["[1]"]];
  assert.equal(new Set(distinct.map(encodeRecordKey)).size, distinct.length);
  assert.equal(compareRecordKeys([-0], [0]), 0);
  assert.equal(encodeRecordKey([-0]), encodeRecordKey([0]));
  for (const invalid of [[], [NaN], [Infinity], [-Infinity], [true], [null], [[1]], "key"]) {
    assert.throws(() => encodeRecordKey(invalid as unknown as RecordKey), hasCode("invalid-input"));
  }
});

test("primary queries sort numeric keys numerically and use string UTF-16 order", async () => {
  const codec = idCodec;
  const typedSchema = defineRecordSchema({ version: "typed/v1", collections: { values: { codec, key: (row: IdRow) => [row.id] } } });
  const db = createMemoryRecordDatabase({ streamId: "typed", schema: typedSchema,
    initialRows: ["10", 10, 2, "2"].map(id => ({ type: "put", collection: "values", row: { id } })) });
  const page = (await db.transaction("readonly", tx => tx.query("visible", { collection: "values", limit: 10 }))).value;
  assert.deepEqual(page.rows.map(row => row.id), [2, 10, "10", "2"]);
});

test("schema normalization validates every extracted key and detaches domain rows", () => {
  const input = note("a", 1);
  const row = normalizeRecord(schema, "notes", input);
  assert.deepEqual(row, input);
  row.title = "detached";
  assert.equal(input.title, "a");
  assert.deepEqual(recordAddress(schema, put(input)), { collection: "notes", key: ["a"] });
  assert.deepEqual(recordAddress(schema, del("a")), { collection: "notes", key: ["a"] });
  assert.notEqual(addressKey({ collection: "a", key: ["b", "c"] }), addressKey({ collection: "a", key: ["b,c"] }));
  assert.notEqual(addressKey({ collection: "a", key: ["b"] }), addressKey({ collection: "ab", key: [""] }));
  const invalidIndex = defineRecordSchema({ version: "bad-index/v1", collections: { values: {
    codec: idCodec, key: (value: IdRow) => [value.id],
    indexes: { invalid: { key: () => [NaN] } },
  } } });
  assert.throws(() => normalizeRecord(invalidIndex, "values", { id: "a" }), hasCode("invalid-input"));
  assert.throws(() => normalizeRecord(schema, "missing" as "notes", input), hasCode("invalid-input"));
  assert.throws(() => defineRecordSchema({ version: "", collections: schema.collections }), hasCode("invalid-input"));
  assert.throws(() => defineRecordSchema({ version: "empty/v1", collections: {} }), hasCode("invalid-input"));
  assert.throws(() => defineRecordSchema({ version: "unique/v1", collections: { values: {
    codec: idCodec, key: (value: IdRow) => [value.id],
    indexes: { unsupported: Object.assign({ key: (value: IdRow) => [value.id] }, { unique: true }) },
  } } }), hasCode("invalid-input"));
});

test("schema normalization preserves method-style codec and extractor receivers", async () => {
  const codec = {
    prefix: "wire:",
    encode(row: { id: string; title: string }) { return { id: this.prefix + row.id, title: row.title }; },
    decode(value: unknown) {
      assert.ok(value !== null && typeof value === "object" && "id" in value && typeof value.id === "string" && "title" in value && typeof value.title === "string");
      assert.ok(value.id.startsWith(this.prefix));
      return { id: value.id.slice(this.prefix.length), title: value.title };
    },
  };
  const index = { key(row: { id: string; title: string }) { assert.equal(this, index); return [row.title]; } };
  const methodCollection = { keyField: "id" as const, codec, key(row: { id: string; title: string }) { return [row[this.keyField]]; }, indexes: { byTitle: index } };
  const methodSchema = defineRecordSchema({ version: "method-codecs/v1", collections: { values: methodCollection } });
  const db = createMemoryRecordDatabase({ streamId: "methods", schema: methodSchema,
    initialRows: [{ type: "put", collection: "values", row: { id: "a", title: "A" } }] });
  const result = (await db.transaction("readonly", tx => tx.query("visible", { collection: "values", index: "byTitle", limit: 10 }))).value;
  assert.deepEqual(result.rows, [{ id: "a", title: "A" }]);
});

test("genesis records populate both materialized areas at revision zero", async () => {
  const input = note("a", 1);
  const db = create([input]);
  input.title = "external mutation";
  const result = await db.transaction("readonly", async tx => ({
    revision: tx.revision,
    confirmed: await tx.get("confirmed", "notes", ["a"]),
    visible: await tx.get("visible", "notes", ["a"]),
  }));
  assert.equal(result.revision, 0);
  assert.equal(result.value.revision, 0);
  assert.deepEqual(result.value.confirmed, note("a", 1));
  assert.deepEqual(result.value.visible, result.value.confirmed);
});

test("secondary index ties use primary keys and updates remove obsolete index entries", async () => {
  const db = create([note("c", 10), note("b", 2), note("a", 2), note("d", -1)]);
  assert.deepEqual(ids(await query(db, { collection: "notes", index: "byRank", limit: 20 })), ["d", "a", "b", "c"]);
  assert.deepEqual(ids(await query(db, { collection: "notes", index: "byRank", direction: "desc", limit: 20 })), ["c", "b", "a", "d"]);
  await write(db, [put(note("a", 11)), del("b")]);
  assert.deepEqual(ids(await query(db, { collection: "notes", index: "byRank", limit: 20 })), ["d", "c", "a"]);
  assert.deepEqual(ids(await query(db, { collection: "notes", index: "byRank", lower: { key: [2] }, upper: { key: [2] }, limit: 20 })), []);
  assert.equal((await get(db, "a", "confirmed"))!.rank, 2);
});

test("queries merge staged inserts, replacements and deletions before commit", async () => {
  const db = create([note("a", 1), note("b", 2), note("c", 3)]);
  await db.transaction("readwrite", async tx => {
    await tx.apply("visible", [put(note("a", 5)), del("b"), put(note("d", 3))]);
    await tx.apply("visible", [put(note("a", 4))]);
    const input: RecordQuery<typeof schema> = { collection: "notes", index: "byRank", limit: 2 };
    const first = await tx.query("visible", input);
    assert.ok(first.nextCursor);
    assert.deepEqual(ids(first), ["c", "d"]);
    assert.deepEqual(ids(await tx.query("visible", { ...input, cursor: first.nextCursor })), ["a"]);
    assert.deepEqual(ids(await tx.query("visible", { ...input, direction: "desc", limit: 10 })), ["a", "d", "c"]);
    assert.deepEqual(ids(await tx.query("visible", { ...input, upper: { key: [2] } })), []);
  });
});

test("prefix and inclusive or exclusive bounds are applied to index tuples", async () => {
  const db = create([note("a", 1), note("b", 2), note("c", 3), note("d", 2, "inbox-more"), note("e", 2, "other")]);
  const base: RecordQuery<typeof schema> = { collection: "notes", index: "byFolder", prefix: ["inbox"], limit: 20 };
  assert.deepEqual(ids(await query(db, base)), ["a", "b", "c"]);
  assert.deepEqual(ids(await query(db, { ...base, lower: { key: ["inbox", 1], inclusive: false }, upper: { key: ["inbox", 3], inclusive: false } })), ["b"]);
  assert.deepEqual(ids(await query(db, { ...base, lower: { key: ["inbox", 1] }, upper: { key: ["inbox", 2] } })), ["a", "b"]);
  assert.deepEqual(ids(await query(db, { ...base, direction: "desc", lower: { key: ["inbox", 1], inclusive: false } })), ["c", "b"]);
});

test("undefined secondary keys omit records from only that index", async () => {
  const indexedSchema = defineRecordSchema({ version: "optional-index/v1", collections: {
    values: { codec: optionalRankCodec, key: (row: OptionalRankRow) => [row.id],
      indexes: { present: { key: (row: OptionalRankRow) => row.rank === undefined ? undefined : [row.rank] } } },
  } });
  const db = createMemoryRecordDatabase({ streamId: "optional", schema: indexedSchema,
    initialRows: [{ id: "a" }, { id: "b", rank: 2 }].map(row => ({ type: "put", collection: "values", row })) });
  const rows = async (index?: "present") => (await db.transaction("readonly", tx => tx.query("visible", { collection: "values", ...(index ? { index } : {}), limit: 10 }))).value.rows;
  assert.equal((await rows()).length, 2);
  assert.deepEqual(await rows("present"), [{ id: "b", rank: 2 }]);
});

test("keyset pages preserve ties and work in both directions", async () => {
  const db = create([note("d", 2), note("a", 1), note("c", 2), note("b", 2), note("e", 3)]);
  for (const direction of ["asc", "desc"] as const) {
    const seen: string[] = [];
    let cursor: RecordCursor | undefined;
    do {
      const page = await query(db, { collection: "notes", index: "byRank", direction, limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...ids(page));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(seen, direction === "asc" ? ["a", "b", "c", "d", "e"] : ["e", "d", "c", "b", "a"]);
  }
});

test("pagination cursors resume a live query after writes at a later revision", async () => {
  const db = create([note("a", 1), note("c", 3), note("e", 5)]);
  const input: RecordQuery<typeof schema> = { collection: "notes", index: "byRank", limit: 1 };
  const first = await query(db, input);
  assert.ok(first.nextCursor);
  assert.deepEqual(ids(first), ["a"]);
  await write(db, [del("a"), put(note("before", 0)), put(note("b", 2)), put(note("d", 4))]);
  const second = await query(db, { ...input, limit: 10, cursor: first.nextCursor });
  assert.deepEqual(ids(second), ["b", "c", "d", "e"]);
  assert.ok(second.revision > first.revision);
});

test("cursors are bound to stream, schema and the complete query", async () => {
  const db = create([note("a", 1), note("b", 2), note("c", 3)]);
  const input: RecordQuery<typeof schema> = { collection: "notes", index: "byRank", limit: 1 };
  const { nextCursor: cursor } = await query(db, input);
  assert.ok(cursor);
  const otherStream = create([note("a", 1), note("b", 2)], "another-stream");
  await assert.rejects(query(otherStream, { ...input, cursor }), hasCode("invalid-cursor"));
  const changedSchema = defineRecordSchema({ ...schema, version: "record-notes/v2" });
  const otherSchema = createMemoryRecordDatabase({ streamId: "stream", schema: changedSchema });
  await assert.rejects(query(otherSchema, { ...input, cursor }), hasCode("invalid-cursor"));
  await assert.rejects(query(db, { ...input, cursor }, "confirmed"), hasCode("invalid-cursor"));
  for (const change of [{ direction: "desc" }, { index: "byTitle" }, { prefix: [1] }, { lower: { key: [1] } }, { upper: { key: [3] } }] satisfies Partial<RecordQuery<typeof schema>>[]) {
    await assert.rejects(query(db, { ...input, ...change, cursor }), hasCode("invalid-cursor"));
  }
  await assert.rejects(query(db, { ...input, cursor: { ...cursor, version: 2 as 1 } }), hasCode("invalid-cursor"));
});

test("query validation rejects undeclared indexes, invalid keys and unbounded page sizes", async () => {
  const db = create([note("a")]);
  for (const input of [
    { collection: "missing", limit: 1 }, { collection: "notes", index: "missing", limit: 1 },
    { collection: "notes", limit: 1, direction: "sideways" },
    { collection: "notes", limit: 1, lower: { key: [NaN] } },
  ]) await assert.rejects(query(db, input as unknown as RecordQuery<typeof schema>), hasCode("invalid-input"));
  for (const limit of [0, 257, 1.5, Infinity]) {
    await assert.rejects(query(db, { collection: "notes", limit }), hasCode("limit-exceeded"));
  }
  await assert.rejects(db.transaction("readonly", tx => tx.get("visible", "notes", [])), hasCode("invalid-input"));
});

test("rows and internal records are detached on writes, reads and pages", async () => {
  const db = create();
  const row = note("a", 1);
  const metadata = { nested: { value: 1 } };
  await db.transaction("readwrite", async tx => {
    await tx.apply("visible", [put(row)]);
    await tx.putInternal("meta", ["key"], metadata);
    row.title = "outside";
    metadata.nested.value = 9;
    const stored = await tx.get("visible", "notes", ["a"]);
    stored!.title = "mutated read";
    const page = await tx.query("visible", { collection: "notes", limit: 10 });
    page.rows[0].title = "mutated page";
    const internal = await tx.getInternal<typeof metadata>("meta", ["key"]);
    assert.ok(internal);
    internal.nested.value = 8;
  });
  assert.equal((await get(db, "a"))!.title, "a");
  const stored = (await db.transaction("readonly", tx => tx.getInternal("meta", ["key"]))).value;
  assert.deepEqual(stored, { nested: { value: 1 } });
});

test("an aborted transaction rolls back rows, index entries and internal writes together", async () => {
  const db = create([note("a", 1)]);
  const before = (await db.transaction("readonly", tx => tx.revision)).revision;
  const failure = new Error("abort");
  await assert.rejects(db.transaction("readwrite", async tx => {
    await tx.apply("visible", [put(note("a", 9)), put(note("b", 2))]);
    await tx.putInternal("meta", ["marker"], { pending: true });
    throw failure;
  }), error => error === failure);
  assert.deepEqual(ids(await query(db, { collection: "notes", index: "byRank", limit: 10 })), ["a"]);
  assert.equal((await get(db, "a"))!.rank, 1);
  const result = await db.transaction("readonly", tx => tx.getInternal("meta", ["marker"]));
  assert.equal(result.value, undefined);
  assert.equal(result.revision, before);
});

test("a failing apply stages none of its writes even when its error is caught", async () => {
  const db = create([note("a", 1)]);
  await db.transaction("readwrite", async tx => {
    await tx.apply("visible", [put(note("kept", 2))]);
    await assert.rejects(tx.apply("visible", [put(note("a", 9)), put({ ...note("bad"), rank: Infinity })]), hasCode("invalid-input"));
    assert.equal((await tx.get("visible", "notes", ["a"]))!.rank, 1);
    assert.equal(await tx.get("visible", "notes", ["bad"]), undefined);
  });
  assert.deepEqual(ids(await query(db, { collection: "notes", limit: 10 })), ["a", "kept"]);
});

test("readonly transactions reject mutations and completed transactions cannot escape", async () => {
  const db = create([note("a")]);
  let escaped!: RecordTransaction<typeof schema>;
  await db.transaction("readonly", async tx => {
    escaped = tx;
    await assert.rejects(tx.apply("visible", [del("a")]), hasCode("invalid-input"));
    await assert.rejects(tx.putInternal("meta", ["x"], 1), hasCode("invalid-input"));
    await assert.rejects(tx.deleteInternal("meta", ["x"]), hasCode("invalid-input"));
  });
  await assert.rejects(escaped.get("visible", "notes", ["a"]));
  await assert.rejects(escaped.putInternal("meta", ["x"], 1));
  assert.ok(await get(db, "a"));
});

test("concurrent transactions serialize complete asynchronous read/write sets", async () => {
  const db = create([note("a", 0), note("b", 0)]);
  const events: string[] = [];
  const first = db.transaction("readwrite", async tx => {
    events.push("first-start");
    await tx.apply("visible", [put(note("a", 1))]);
    assert.equal((await tx.get("visible", "notes", ["b"]))!.rank, 0);
    await tx.apply("visible", [put(note("b", 1))]);
    events.push("first-end");
  });
  const second = db.transaction("readonly", async tx => {
    events.push("second-start");
    return [(await tx.get("visible", "notes", ["a"]))!.rank, (await tx.get("visible", "notes", ["b"]))!.rank];
  });
  await first;
  assert.deepEqual((await second).value, [1, 1]);
  assert.deepEqual(events, ["first-start", "first-end", "second-start"]);
});

test("expectedRevision checks happen when the queued transaction begins", async () => {
  const db = create([note("a")]);
  const revision = (await db.transaction("readonly", tx => tx.revision)).revision;
  let staleCallbackRan = false;
  const accepted = db.transaction("readwrite", tx => tx.apply("visible", [put(note("a", 1))]), { expectedRevision: revision });
  const stale = db.transaction("readwrite", () => { staleCallbackRan = true; }, { expectedRevision: revision });
  await accepted;
  await assert.rejects(stale, error => error instanceof SyncError && error.code === "commit-conflict" && error.retryable === true);
  assert.equal(staleCallbackRan, false);
  assert.equal((await get(db, "a"))!.rank, 1);
});

test("internal tables sort typed keys, bound scans and detach returned values", async () => {
  const db = create();
  await db.transaction("readwrite", async tx => {
    for (const key of [["a", 10], ["a", 2], ["a", 3], ["ab", 1], ["b", 1]]) {
      await tx.putInternal("canonical", key, { parts: [...key] });
    }
    await tx.deleteInternal("canonical", ["a", 3]);
  });
  const scan = (await db.transaction("readonly", tx => tx.scanInternal<{ parts: (string | number)[] }>("canonical", {
    prefix: ["a"], lower: { key: ["a", 2] }, upper: { key: ["a", 10] }, direction: "desc", limit: 10,
  }))).value;
  assert.deepEqual(scan.map(entry => entry.key), [["a", 10], ["a", 2]]);
  scan[0].value.parts[0] = "changed";
  assert.deepEqual((await db.transaction("readonly", tx => tx.getInternal("canonical", ["a", 10]))).value, { parts: ["a", 10] });
});

test("internal scans include staged changes exactly once in key order", async () => {
  const db = create();
  await db.transaction("readwrite", async tx => {
    for (const value of [1, 2, 3]) await tx.putInternal("canonical", [value], { value });
  });
  await db.transaction("readwrite", async tx => {
    await tx.putInternal("canonical", [1], { value: 10 });
    await tx.deleteInternal("canonical", [2]);
    await tx.putInternal("canonical", [4], { value: 4 });
    const rows = await tx.scanInternal("canonical", { limit: 10, direction: "desc" });
    assert.deepEqual(rows, [
      { key: [4], value: { value: 4 } }, { key: [3], value: { value: 3 } }, { key: [1], value: { value: 10 } },
    ]);
  });
});

test("bounded queries and point mutations do not traverse unrelated records or history", async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => note(`n${String(i).padStart(4, "0")}`, i, i < 5 ? "target" : "other"));
  const db = create(rows);
  await db.transaction("readwrite", async tx => {
    for (let i = 0; i < 1000; i += 1) await tx.putInternal("canonical", [i], { i });
  });
  db.resetMetrics();
  const page = await query(db, { collection: "notes", index: "byFolder", prefix: ["target"], limit: 2 });
  assert.deepEqual(ids(page), ["n0000", "n0001"]);
  let metrics = db.metrics();
  assert.ok(metrics.rowReads <= 3, JSON.stringify(metrics));
  assert.ok(metrics.indexEntriesVisited <= 3, JSON.stringify(metrics));
  assert.equal(metrics.internalEntriesVisited, 0);
  db.resetMetrics();
  await write(db, [put(note("n0001", 17, "target"))]);
  metrics = db.metrics();
  assert.equal(metrics.rowWrites, 1);
  assert.equal(metrics.internalEntriesVisited, 0);
  assert.ok(metrics.rowReads <= 1, JSON.stringify(metrics));
  db.resetMetrics();
  const entries = (await db.transaction("readonly", tx => tx.scanInternal("canonical", { lower: { key: [501] }, upper: { key: [505] }, limit: 2 }))).value;
  assert.deepEqual(entries.map(entry => entry.key), [[501], [502]]);
  assert.ok(db.metrics().internalEntriesVisited <= 3, JSON.stringify(db.metrics()));
});

test("reapplying an unchanged row does not rewrite its materialized data", async () => {
  const db = create([note("a", 1)]);
  db.resetMetrics();
  await write(db, [put(note("a", 1)), del("missing")]);
  assert.equal(db.metrics().rowWrites, 0);
});

test("declared views expose only prefetched keys and fixed named query snapshots", async () => {
  const db = create([note("a", 1), note("b", 2), note("outside", 3, "other")]);
  await db.transaction("readonly", async tx => {
    const { view, readView, writes } = await loadDeclaredRecordView(tx, "visible", [
      { type: "get", collection: "notes", key: ["new"] },
      { type: "query", name: "inbox", query: { collection: "notes", index: "byFolder", prefix: ["inbox"], limit: 10 } },
    ]);
    assert.equal(readView.get("notes", ["new"]), undefined);
    assert.deepEqual(ids(readView.query("inbox", "notes")), ["a", "b"]);
    view.put("notes", note("a", 8, "other"));
    view.delete("notes", ["b"]);
    view.put("notes", note("new", 4));
    assert.equal(view.get("notes", ["a"])!.rank, 8);
    assert.equal(view.get("notes", ["b"]), undefined);
    assert.equal(view.get("notes", ["new"])!.rank, 4);
    assert.deepEqual(ids(view.query("inbox", "notes")), ["a", "b"]);
    assert.equal(view.query("inbox", "notes").rows[0].rank, 1);
    assert.throws(() => view.get("notes", ["outside"]), hasCode("invalid-input"));
    assert.throws(() => view.put("notes", note("outside")), hasCode("invalid-input"));
    assert.throws(() => view.delete("notes", ["outside"]), hasCode("invalid-input"));
    assert.throws(() => view.query("undeclared", "notes"), hasCode("invalid-input"));
    const staged = writes();
    assert.equal(staged.length, 3);
    assert.deepEqual(staged.find(item => item.type === "delete"), del("b"));
  });
  assert.equal((await get(db, "a"))!.rank, 1);
  assert.equal(await get(db, "new"), undefined);
});

test("declared views isolate returned rows and staged write sets", async () => {
  const db = create([note("a", 1)]);
  await db.transaction("readonly", async tx => {
    const { view, readView, writes } = await loadDeclaredRecordView(tx, "visible", [{ type: "get", collection: "notes", key: ["a"] }]);
    const read = view.get("notes", ["a"]);
    read!.title = "external";
    assert.equal(readView.get("notes", ["a"])!.title, "a");
    const input = note("a", 2);
    view.put("notes", input);
    input.title = "changed after put";
    const staged = writes();
    assert.ok(staged[0].type === "put");
    staged[0].row.title = "changed export";
    assert.equal(view.get("notes", ["a"])!.title, "a");
    const retained = writes()[0];
    assert.ok(retained.type === "put");
    assert.equal(retained.row.title, "a");
  });
});

test("declared query access is limited to its page and names cannot be reused", async () => {
  const db = create([note("a", 1), note("b", 2)]);
  await db.transaction("readonly", async tx => {
    const read: RecordRead<typeof schema> = { type: "query", name: "first", query: { collection: "notes", limit: 1 } };
    const { view } = await loadDeclaredRecordView(tx, "visible", [read]);
    assert.equal(view.get("notes", ["a"])!.id, "a");
    assert.throws(() => view.get("notes", ["b"]), hasCode("invalid-input"));
    assert.throws(() => view.query("first", "missing" as "notes"), hasCode("invalid-input"));
    await assert.rejects(loadDeclaredRecordView(tx, "visible", [read, read]), hasCode("invalid-input"));
  });
});

test("async read declarations fail without leaving an unhandled rejected promise", async () => {
  const db = create([note("a", 1)]);
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    await db.transaction("readonly", async tx => {
      await assert.rejects(loadDeclaredRecordView(tx, "visible", Promise.resolve([]) as unknown as readonly RecordRead<typeof schema>[]), hasCode("invalid-input"));
      await assert.rejects(loadDeclaredRecordView(tx, "visible", Promise.reject(new Error("Accidental async declaration")) as unknown as readonly RecordRead<typeof schema>[]), hasCode("invalid-input"));
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("seeded index mutations and live keyset scans agree with a sorted-row oracle", async () => {
  // The oracle uses scalar row fields directly, independently of the tuple/index implementation.
  const stringOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  for (let seed = 1; seed <= 8; seed += 1) {
    let randomState = seed;
    const random = (bound: number) => {
      randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
      return randomState % bound;
    };
    const expected = new Map<string, Note>();
    const db = create();
    for (let step = 0; step < 60; step += 1) {
      const mutations: RecordWrite<typeof schema>[] = [];
      for (let count = 1 + random(3); count > 0; count -= 1) {
        const id = `n${String(random(24)).padStart(2, "0")}`;
        if (random(4) === 0) {
          mutations.push(del(id));
          expected.delete(id);
        } else {
          const row = note(id, random(10) - 3, ["inbox", "archive", "inbox-more"][random(3)]);
          mutations.push(put(row));
          expected.set(id, row);
        }
      }
      const kind = random(3);
      const direction = random(2) === 0 ? "asc" : "desc";
      const lower = random(8) - 3;
      const upper = lower + random(7);
      const lowerInclusive = random(2) === 0;
      const upperInclusive = random(2) === 0;
      const folder = ["inbox", "archive", "inbox-more"][random(3)];
      const pageSize = 1 + random(4);
      const input: RecordQuery<typeof schema> = kind === 0 ? { collection: "notes", direction, limit: pageSize }
        : kind === 1 ? { collection: "notes", index: "byRank", direction, limit: pageSize,
          lower: { key: [lower], inclusive: lowerInclusive }, upper: { key: [upper], inclusive: upperInclusive } }
        : { collection: "notes", index: "byFolder", direction, prefix: [folder], limit: pageSize,
          lower: { key: [folder, lower], inclusive: lowerInclusive }, upper: { key: [folder, upper], inclusive: upperInclusive } };
      let oracle = [...expected.values()];
      if (kind !== 0) oracle = oracle.filter(row => (kind !== 2 || row.folder === folder)
        && (lowerInclusive ? row.rank >= lower : row.rank > lower)
        && (upperInclusive ? row.rank <= upper : row.rank < upper));
      oracle.sort((a, b) => (kind === 0 ? 0 : a.rank - b.rank) || stringOrder(a.id, b.id));
      if (direction === "desc") oracle.reverse();
      const actual = (await db.transaction("readwrite", async tx => {
        await tx.apply("visible", mutations);
        const result: Note[] = [];
        let cursor: RecordCursor | undefined;
        do {
          const page = await tx.query("visible", { ...input, ...(cursor ? { cursor } : {}) });
          result.push(...page.rows);
          cursor = page.nextCursor;
          assert.ok(result.length <= expected.size, `seed=${seed}, step=${step}: pagination repeated rows`);
        } while (cursor);
        return result;
      })).value;
      assert.deepEqual(actual, oracle, `seed=${seed}, step=${step}, query=${JSON.stringify(input)}`);
    }
  }
});
