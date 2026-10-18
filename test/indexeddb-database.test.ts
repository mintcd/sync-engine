import { SyncError } from "@mintcd/sync-engine";
import type { Codec } from "@mintcd/sync-engine";
import type { TestContext } from "node:test";
import type { RecordArea, RecordSchema, RecordDatabase, RecordWrite, RecordPage, RecordQuery, RecordTransaction, RecordCursor, RecordKey, RecordRead } from "@mintcd/sync-engine/records";
import type { Note } from "./fixtures/record-notes.js";
import type { OpenIndexedDbRecordDatabaseOptions, IndexedDbRecordDatabase, IndexedDbCommitChannel } from "@mintcd/sync-engine/adapters/indexeddb";
import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBIndex, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { openIndexedDbRecordDatabase } from "@mintcd/sync-engine/adapters/indexeddb";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { defineRecordSchema } from "@mintcd/sync-engine/records";
import { schema } from "./fixtures/record-notes.js";

const hasCode = (code: string) => (error: unknown) => error instanceof Error && "code" in error && error.code === code;
const note = (id: string, rank = 0, folder = "inbox", title = id) => ({ id, rank, folder, title });
const put = (row: Note): Extract<RecordWrite<typeof schema>, { type: "put" }> => ({ type: "put", collection: "notes", row });
const del = (id: string): Extract<RecordWrite<typeof schema>, { type: "delete" }> => ({ type: "delete", collection: "notes", key: [id] });
const query = async (db: RecordDatabase<typeof schema>, input: RecordQuery<typeof schema>, area: RecordArea = "visible") => (await db.transaction("readonly", tx => tx.query(area, input))).value;
const get = async (db: RecordDatabase<typeof schema>, id: string, area: RecordArea = "visible") => (await db.transaction("readonly", tx => tx.get(area, "notes", [id]))).value;
const write = (db: RecordDatabase<typeof schema>, writes: readonly RecordWrite<typeof schema>[], area: RecordArea = "visible") => db.transaction("readwrite", tx => tx.apply(area, writes));
const ids = (page: RecordPage<Note>) => page.rows.map(row => row.id);
const revision = async (db: RecordDatabase<typeof schema>) => (await db.transaction("readonly", tx => tx.revision)).revision;

function open(t: TestContext, options?: Partial<OpenIndexedDbRecordDatabaseOptions<typeof schema>>): Promise<IndexedDbRecordDatabase<typeof schema>>;
function open<Schema extends RecordSchema>(t: TestContext, options: Partial<OpenIndexedDbRecordDatabaseOptions<Schema>> & { schema: Schema }): Promise<IndexedDbRecordDatabase<Schema>>;
async function open(t: TestContext, options: Partial<OpenIndexedDbRecordDatabaseOptions<RecordSchema>> = {}): Promise<unknown> {
  const db = await openIndexedDbRecordDatabase<RecordSchema>({ name: "database-tests", streamId: "stream", schema,
    indexedDB: new IDBFactory(), keyRange: IDBKeyRange, ...options });
  t.after(() => db.close());
  return db;
}

test("IndexedDB genesis materializes both areas once and reopen preserves changes", async t => {
  const indexedDB = new IDBFactory();
  const input = note("a", 1);
  let db = await open(t, { indexedDB, initialRows: [put(input)] });
  input.title = "changed by caller";
  assert.equal(await revision(db), 0);
  assert.deepEqual(await get(db, "a", "confirmed"), note("a", 1));
  assert.deepEqual(await get(db, "a"), note("a", 1));
  await write(db, [put(note("a", 2, "elsewhere", "persisted"))]);
  const savedRevision = await revision(db);
  db.close();
  db = await open(t, { indexedDB, initialRows: [put(note("a", 9, "inbox", "must not reseed")), put(note("new"))] });
  assert.equal(await revision(db), savedRevision);
  assert.equal((await get(db, "a"))!.title, "persisted");
  assert.equal((await get(db, "a", "confirmed"))!.title, "a");
  assert.equal(await get(db, "new"), undefined);
});

test("IndexedDB secondary indexes preserve ties, direction, prefix and exclusive bounds", async t => {
  const db = await open(t, { initialRows: [note("c", 3), note("b", 2), note("a", 2), note("d", 2, "inbox-more"), note("e", 4, "other")].map(put) });
  assert.deepEqual(ids(await query(db, { collection: "notes", index: "byRank", limit: 20 })), ["a", "b", "d", "c", "e"]);
  assert.deepEqual(ids(await query(db, { collection: "notes", index: "byRank", direction: "desc", limit: 20 })), ["e", "c", "d", "b", "a"]);
  const inbox: RecordQuery<typeof schema> = { collection: "notes", index: "byFolder", prefix: ["inbox"], limit: 20 };
  assert.deepEqual(ids(await query(db, inbox)), ["a", "b", "c"]);
  assert.deepEqual(ids(await query(db, { ...inbox, lower: { key: ["inbox", 2], inclusive: false } })), ["c"]);
  assert.deepEqual(ids(await query(db, { ...inbox, upper: { key: ["inbox", 3], inclusive: false } })), ["a", "b"]);
  assert.deepEqual(ids(await query(db, { ...inbox, lower: { key: ["inbox", 2] }, upper: { key: ["inbox", 2] } })), ["a", "b"]);
  await write(db, [put(note("a", 8, "other")), del("b")]);
  assert.deepEqual(ids(await query(db, inbox)), ["c"]);
  assert.deepEqual(ids(await query(db, { collection: "notes", index: "byRank", limit: 20 })), ["d", "c", "e", "a"]);
});

test("IndexedDB queries observe the complete transaction write set before commit", async t => {
  const db = await open(t, { initialRows: [note("a", 1), note("b", 2), note("c", 3)].map(put) });
  await db.transaction("readwrite", async tx => {
    await tx.apply("visible", [put(note("a", 5)), del("b"), put(note("d", 3))]);
    await tx.apply("visible", [put(note("a", 4))]);
    const input: RecordQuery<typeof schema> = { collection: "notes", index: "byRank", limit: 2 };
    const first = await tx.query("visible", input);
    assert.deepEqual(ids(first), ["c", "d"]);
    assert.ok(first.nextCursor);
    assert.deepEqual(ids(await tx.query("visible", { ...input, cursor: first.nextCursor })), ["a"]);
    assert.equal((await tx.get("visible", "notes", ["a"]))!.rank, 4);
    assert.equal(await tx.get("visible", "notes", ["b"]), undefined);
    assert.deepEqual(ids(await tx.query("visible", { ...input, direction: "desc", limit: 10 })), ["a", "d", "c"]);
  });
});

test("IndexedDB keyset cursors page ties in either direction and resume after intervening writes", async t => {
  const db = await open(t, { initialRows: [note("d", 2), note("a", 1), note("c", 2), note("b", 2), note("e", 3)].map(put) });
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
  const input: RecordQuery<typeof schema> = { collection: "notes", index: "byRank", limit: 1 };
  const first = await query(db, input);
  assert.ok(first.nextCursor);
  await write(db, [del("a"), put(note("before", 0)), put(note("later", 4))]);
  const next = await query(db, { ...input, limit: 20, cursor: first.nextCursor });
  assert.deepEqual(ids(next), ["b", "c", "d", "e", "later"]);
  assert.ok(next.revision > first.revision);
  for (const change of [{ direction: "desc" }, { index: "byTitle" }, { prefix: [1] }, { lower: { key: [1] } }] as const) {
    await assert.rejects(query(db, { ...input, ...change, cursor: first.nextCursor }), hasCode("invalid-cursor"));
  }
  await assert.rejects(query(db, { ...input, cursor: first.nextCursor }, "confirmed"), hasCode("invalid-cursor"));
});

test("IndexedDB portable tuples retain numeric, string, UTF-16 and short-prefix order", async t => {
  interface TupleRow { key: (string | number)[]; group: (string | number)[] }
  const json: Codec<TupleRow> = { encode: row => ({ ...row }), decode: value => ({ ...value as TupleRow }) };
  const typedSchema = defineRecordSchema({ version: "typed/v1", collections: { values: {
    codec: json, key: (row: TupleRow) => row.key, indexes: { byGroup: { key: (row: TupleRow) => row.group } },
  } } });
  const keys = [["a", 2], ["a"], [10], [2], ["10"], ["a", "2"], ["😀"], ["\uffff"]];
  const db = await open(t, { schema: typedSchema, initialRows: keys.map(key => ({ type: "put", collection: "values", row: { key, group: ["g"] } })) });
  const rows = (await db.transaction("readonly", tx => tx.query("visible", { collection: "values", limit: 20 }))).value.rows;
  assert.deepEqual(rows.map(row => row.key), [[2], [10], ["10"], ["a"], ["a", 2], ["a", "2"], ["😀"], ["\uffff"]]);
  const prefixed = (await db.transaction("readonly", tx => tx.query("visible", { collection: "values", prefix: ["a"], limit: 20 }))).value.rows;
  assert.deepEqual(prefixed.map(row => row.key), [["a"], ["a", 2], ["a", "2"]]);
  const secondary = (await db.transaction("readonly", tx => tx.query("visible", { collection: "values", index: "byGroup", limit: 20 }))).value.rows;
  assert.deepEqual(secondary.map(row => row.key), rows.map(row => row.key));
});

test("IndexedDB codecs preserve structured domain values and omitted secondary indexes", async t => {
  interface EventRow { id: string; at: Date; indexed: boolean }
  const typedSchema = defineRecordSchema({ version: "dates/v1", collections: { events: {
    codec: { encode: (row: EventRow) => ({ id: row.id, at: row.at.toISOString(), indexed: row.indexed }),
      decode: (value: unknown): EventRow => {
        const encoded = value as { id: string; at: string; indexed: boolean };
        return { id: encoded.id, at: new Date(encoded.at), indexed: encoded.indexed };
      } },
    key: (row: EventRow) => [row.id], indexes: { byTime: { key: (row: EventRow) => row.indexed ? [row.at.getTime()] : undefined } },
  } } });
  const at = new Date("2026-01-02T03:04:05.000Z");
  const db = await open(t, { schema: typedSchema, initialRows: [
    { type: "put", collection: "events", row: { id: "indexed", at, indexed: true } },
    { type: "put", collection: "events", row: { id: "omitted", at, indexed: false } },
  ] });
  at.setUTCFullYear(2000);
  const indexed = (await db.transaction("readonly", tx => tx.query("visible", { collection: "events", index: "byTime", limit: 10 }))).value;
  assert.deepEqual(indexed.rows.map(row => row.id), ["indexed"]);
  assert.ok(indexed.rows[0].at instanceof Date);
  assert.equal(indexed.rows[0].at.toISOString(), "2026-01-02T03:04:05.000Z");
  indexed.rows[0].at.setUTCFullYear(2001);
  const stored = (await db.transaction("readonly", tx => tx.get("visible", "events", ["indexed"]))).value;
  assert.equal(stored!.at.getUTCFullYear(), 2026);
  assert.equal((await db.transaction("readonly", tx => tx.query("visible", { collection: "events", limit: 10 }))).value.rows.length, 2);
});

test("IndexedDB rollback restores rows, indexes, internal records and revision atomically", async t => {
  const db = await open(t, { initialRows: [put(note("a", 1))] });
  const before = await revision(db);
  const failure = new Error("abort complete change set");
  await assert.rejects(db.transaction("readwrite", async tx => {
    await tx.apply("visible", [put(note("a", 9)), put(note("b", 2))]);
    await tx.apply("confirmed", [put(note("a", 9))]);
    await tx.putInternal("meta", ["marker"], { pending: true });
    await tx.putInternal("canonical", [1], { operation: "not committed" });
    throw failure;
  }), error => error === failure);
  assert.equal(await revision(db), before);
  assert.equal((await get(db, "a"))!.rank, 1);
  assert.equal((await get(db, "a", "confirmed"))!.rank, 1);
  assert.deepEqual(ids(await query(db, { collection: "notes", index: "byRank", limit: 10 })), ["a"]);
  const internals = (await db.transaction("readonly", async tx => [
    await tx.getInternal("meta", ["marker"]), await tx.getInternal("canonical", [1]),
  ])).value;
  assert.deepEqual(internals, [undefined, undefined]);
});

test("IndexedDB caught apply validation errors leave none of that call's writes", async t => {
  const db = await open(t, { initialRows: [put(note("a", 1))] });
  await db.transaction("readwrite", async tx => {
    await tx.apply("visible", [put(note("kept", 2))]);
    await assert.rejects(tx.apply("visible", [put(note("a", 9)), put({ ...note("bad"), rank: Infinity })]), hasCode("invalid-input"));
    assert.equal((await tx.get("visible", "notes", ["a"]))!.rank, 1);
    assert.equal(await tx.get("visible", "notes", ["bad"]), undefined);
  });
  assert.deepEqual(ids(await query(db, { collection: "notes", limit: 10 })), ["a", "kept"]);
});

test("IndexedDB receipts wait for native completion and readonly or escaped handles cannot mutate", async t => {
  const indexedDB = new IDBFactory();
  const originalOpen = indexedDB.open.bind(indexedDB);
  let nativeTransaction: IDBTransaction | undefined;
  let complete = false;
  indexedDB.open = (...args) => {
    const request = originalOpen(...args);
    request.addEventListener("success", () => {
      const connection = request.result;
      const originalTransaction = connection.transaction.bind(connection);
      connection.transaction = (...transactionArgs) => {
        const transaction = originalTransaction(...transactionArgs);
        nativeTransaction = transaction;
        complete = false;
        transaction.addEventListener("complete", () => { if (nativeTransaction === transaction) complete = true; });
        return transaction;
      };
    });
    return request;
  };
  const db = await open(t, { indexedDB });
  const result = await write(db, [put(note("a", 1))]);
  assert.ok(nativeTransaction);
  assert.equal(complete, true, "the public receipt must follow the native transaction complete event");
  assert.equal(result.revision, 1);
  let escaped!: RecordTransaction<typeof schema>;
  await db.transaction("readonly", async tx => {
    escaped = tx;
    await assert.rejects(tx.apply("visible", [del("a")]), hasCode("invalid-input"));
    await assert.rejects(tx.putInternal("meta", ["x"], 1), hasCode("invalid-input"));
    await assert.rejects(tx.deleteInternal("meta", ["x"]), hasCode("invalid-input"));
  });
  await assert.rejects(escaped.get("visible", "notes", ["a"]), hasCode("closed"));
  await assert.rejects(escaped.putInternal("meta", ["x"], 1), hasCode("closed"));
});

test("IndexedDB internal scans apply tuple bounds and include staged changes once", async t => {
  const db = await open(t);
  await db.transaction("readwrite", async tx => {
    for (const key of [["a", 10], ["a", 2], ["a", 3], ["ab", 1], ["b", 1]]) {
      await tx.putInternal("canonical", key, { parts: key });
    }
    await tx.deleteInternal("canonical", ["a", 3]);
    const rows = await tx.scanInternal<{ parts: (string | number)[] }>("canonical", { prefix: ["a"], lower: { key: ["a", 2] }, upper: { key: ["a", 10] }, direction: "desc", limit: 10 });
    assert.deepEqual(rows.map(row => row.key), [["a", 10], ["a", 2]]);
    rows[0].value.parts[0] = "mutated result";
  });
  const stored = (await db.transaction("readonly", tx => tx.getInternal("canonical", ["a", 10]))).value;
  assert.deepEqual(stored, { parts: ["a", 10] });
});

test("IndexedDB independent connections serialize mutations and check expectedRevision at transaction start", async t => {
  const indexedDB = new IDBFactory();
  const a = await open(t, { indexedDB, initialRows: [put(note("counter", 0))] });
  const b = await open(t, { indexedDB });
  const increment = (db: RecordDatabase<typeof schema>) => db.transaction("readwrite", async tx => {
    const row = await tx.get("visible", "notes", ["counter"]);
    assert.ok(row);
    await tx.apply("visible", [put({ ...row, rank: row.rank + 1 })]);
    await tx.putInternal("meta", ["last"], row.rank + 1);
  });
  await Promise.all(Array.from({ length: 12 }, (_, index) => increment(index % 2 ? a : b)));
  assert.equal((await get(a, "counter"))!.rank, 12);
  assert.equal((await b.transaction("readonly", tx => tx.getInternal("meta", ["last"]))).value, 12);
  const expectedRevision = await revision(a);
  let staleCallbackRan = false;
  const winner = a.transaction("readwrite", tx => tx.putInternal("meta", ["winner"], 1), { expectedRevision });
  const stale = b.transaction("readwrite", () => { staleCallbackRan = true; }, { expectedRevision });
  await winner;
  await assert.rejects(stale, error => error instanceof SyncError && error.code === "commit-conflict" && error.retryable === true);
  assert.equal(staleCallbackRan, false);
});

test("IndexedDB streams share a database without sharing rows, internal records, revisions or cursors", async t => {
  const indexedDB = new IDBFactory();
  const a = await open(t, { indexedDB, streamId: "a", initialRows: [put(note("a", 1)), put(note("b", 2))] });
  const b = await open(t, { indexedDB, streamId: "b", initialRows: [put(note("a", 90))] });
  const page = await query(a, { collection: "notes", limit: 1 });
  assert.ok(page.nextCursor);
  await a.transaction("readwrite", async tx => {
    await tx.apply("visible", [put(note("a", 3))]);
    await tx.putInternal("canonical", [1], { a: true });
  });
  assert.equal((await get(b, "a"))!.rank, 90);
  assert.equal(await get(b, "b"), undefined);
  assert.equal(await revision(b), 0);
  assert.equal((await b.transaction("readonly", tx => tx.getInternal("canonical", [1]))).value, undefined);
  assert.deepEqual((await b.transaction("readonly", tx => tx.scanInternal("canonical", { limit: 10 }))).value, []);
  await assert.rejects(query(b, { collection: "notes", limit: 1, cursor: page.nextCursor }), hasCode("invalid-cursor"));
});

test("IndexedDB rejects schema changes without erasing existing data and closes stale versions", async t => {
  const indexedDB = new IDBFactory();
  const a = await open(t, { indexedDB, initialRows: [put(note("persisted", 1))] });
  const changedSchema = defineRecordSchema({ ...schema, version: "record-notes/v2" });
  await assert.rejects(open(t, { indexedDB, schema: changedSchema }), hasCode("contract-mismatch"));
  assert.equal((await get(a, "persisted"))!.rank, 1);
  const upgraded = await open(t, { indexedDB, version: 2 });
  await assert.rejects(a.transaction("readonly", tx => tx.revision), hasCode("closed"));
  assert.equal((await get(upgraded, "persisted"))!.rank, 1);
  upgraded.close();
  const reopened = await open(t, { indexedDB, version: 2 });
  assert.equal((await get(reopened, "persisted"))!.rank, 1);
  reopened.close();
  await assert.rejects(reopened.transaction("readonly", tx => tx.revision), hasCode("closed"));
});

test("IndexedDB revisions do not advance for unchanged materialized records or missing deletes", async t => {
  const db = await open(t, { initialRows: [put(note("a", 1))] });
  const before = await revision(db);
  await write(db, [put(note("a", 1)), del("missing")]);
  assert.equal(await revision(db), before);
  const changed = await write(db, [put(note("a", 2))]);
  assert.equal(changed.revision, before + 1);
});

test("IndexedDB commit subscriptions send revision hints after commit and isolate other streams", async t => {
  type Listener = (event: MessageEvent<unknown>) => void;
  type TestChannel = IndexedDbCommitChannel & { listeners: Set<Listener> };
  const groups = new Map<string, Set<TestChannel>>();
  const broadcastChannel = (name: string) => {
    const members = groups.get(name) ?? new Set<TestChannel>();
    groups.set(name, members);
    const listeners = new Set<Listener>();
    const channel: TestChannel = {
      postMessage(data) {
        for (const other of members) if (other !== channel) queueMicrotask(() => {
          for (const listener of other.listeners) listener(new MessageEvent("message", { data: structuredClone(data) }));
        });
      },
      addEventListener(_type, listener) { listeners.add(listener); },
      removeEventListener(_type, listener) { listeners.delete(listener); },
      close() { listeners.clear(); members.delete(channel); },
      listeners,
    };
    members.add(channel);
    return channel;
  };
  const indexedDB = new IDBFactory();
  const a = await open(t, { indexedDB, broadcastChannel });
  const b = await open(t, { indexedDB, broadcastChannel });
  const anotherStream = await open(t, { indexedDB, broadcastChannel, streamId: "other" });
  const observedA: number[] = [];
  const observedB: number[] = [];
  const observedOther: number[] = [];
  a.subscribe(value => observedA.push(value));
  const unsubscribe = b.subscribe(value => observedB.push(value));
  anotherStream.subscribe(value => observedOther.push(value));
  a.subscribe(() => { throw new Error("UI observer failed after commit."); });
  await write(a, [put(note("a", 1))]);
  await Promise.resolve();
  assert.deepEqual(observedA, [1]);
  assert.deepEqual(observedB, [1]);
  assert.deepEqual(observedOther, []);
  assert.equal((await get(b, "a"))!.rank, 1);
  await write(a, [put(note("a", 1))]);
  await assert.rejects(a.transaction("readwrite", async tx => {
    await tx.apply("visible", [put(note("a", 9))]);
    throw new Error("abort");
  }), /abort/);
  await Promise.resolve();
  assert.deepEqual(observedA, [1], "no-op and aborted changes must not broadcast successful commits");
  unsubscribe();
  await write(a, [put(note("a", 2))]);
  await Promise.resolve();
  assert.deepEqual(observedA, [1, 2]);
  assert.deepEqual(observedB, [1]);
  b.close();
  assert.throws(() => b.subscribe(() => {}), hasCode("closed"));
});

const nativeOpen = (indexedDB: IDBFactory, name: string, version: number) => new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open(name, version);
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

test("IndexedDB blocked upgrades notify the caller and finish when the blocking connection closes", async t => {
  const indexedDB = new IDBFactory();
  const initial = await open(t, { indexedDB, initialRows: [put(note("a", 1))] });
  initial.close();
  const blocking = await nativeOpen(indexedDB, "database-tests", 1);
  t.after(() => blocking.close());
  let blocked = 0;
  const upgraded = await open(t, { indexedDB, version: 2, onBlocked() { blocked += 1; blocking.close(); } });
  assert.equal(blocked, 1);
  assert.equal((await get(upgraded, "a"))!.rank, 1);
});

test("IndexedDB a thrown blocked callback rejects and cancels the eventual upgrade without erasing rows", async t => {
  const indexedDB = new IDBFactory();
  const initial = await open(t, { indexedDB, initialRows: [put(note("a", 1))] });
  initial.close();
  const blocking = await nativeOpen(indexedDB, "database-tests", 1);
  t.after(() => blocking.close());
  const failure = new Error("stop blocked upgrade");
  await assert.rejects(open(t, { indexedDB, version: 2, onBlocked() { throw failure; } }), error => error === failure);
  blocking.close();
  const probe = await nativeOpen(indexedDB, "database-tests", 1);
  assert.equal(probe.version, 1);
  probe.close();
  const recovered = await open(t, { indexedDB });
  assert.equal((await get(recovered, "a"))!.rank, 1);
});

test("IndexedDB rejected schema upgrades roll back the native version and retain the original schema", async t => {
  const indexedDB = new IDBFactory();
  const original = await open(t, { indexedDB, initialRows: [put(note("a", 1))] });
  const changedSchema = defineRecordSchema({ ...schema, version: "changed/v2" });
  await assert.rejects(open(t, { indexedDB, version: 2, schema: changedSchema }), hasCode("contract-mismatch"));
  await assert.rejects(original.transaction("readonly", tx => tx.revision), hasCode("closed"));
  const recovered = await open(t, { indexedDB, version: 1 });
  assert.equal((await get(recovered, "a"))!.rank, 1);
});

test("IndexedDB unrelated asynchronous work expires a transaction and leaves staged rows uncommitted", async t => {
  const db = await open(t, { initialRows: [put(note("a", 1))] });
  await assert.rejects(db.transaction("readwrite", async tx => {
    await tx.apply("visible", [put(note("a", 2)), put(note("staged", 3))]);
    await new Promise(resolve => setTimeout(resolve, 10));
    return "too late";
  }), hasCode("closed"));
  assert.equal((await get(db, "a"))!.rank, 1);
  assert.equal(await get(db, "staged"), undefined);
  assert.equal(await revision(db), 0);
});

test("IndexedDB bounded index queries visit only their native key range and do not hydrate history", async t => {
  const db = await open(t, { initialRows: Array.from({ length: 300 }, (_, index) => put(note(`n${String(index).padStart(3, "0")}`, index, index < 5 ? "target" : "other"))) });
  await db.transaction("readwrite", async tx => {
    for (let index = 0; index < 300; index += 1) await tx.putInternal("canonical", [index], { index });
  });
  const originalIndexCursor = IDBIndex.prototype.openCursor;
  const originalStoreCursor = IDBObjectStore.prototype.openCursor;
  const originalGetAll = IDBObjectStore.prototype.getAll;
  const originalGetAllKeys = IDBObjectStore.prototype.getAllKeys;
  let indexEntries = 0;
  let internalEntries = 0;
  IDBIndex.prototype.openCursor = function (...args) {
    const request = originalIndexCursor.apply(this, args);
    request.addEventListener("success", () => { if (request.result) indexEntries += 1; });
    return request;
  };
  IDBObjectStore.prototype.openCursor = function (...args) {
    const request = originalStoreCursor.apply(this, args);
    request.addEventListener("success", () => { if (request.result && this.name === "internal:canonical") internalEntries += 1; });
    return request;
  };
  IDBObjectStore.prototype.getAll = function () { throw new Error("A bounded operation must not hydrate an object store."); };
  IDBObjectStore.prototype.getAllKeys = function () { throw new Error("A bounded operation must not hydrate an object store's keys."); };
  t.after(() => {
    IDBIndex.prototype.openCursor = originalIndexCursor;
    IDBObjectStore.prototype.openCursor = originalStoreCursor;
    IDBObjectStore.prototype.getAll = originalGetAll;
    IDBObjectStore.prototype.getAllKeys = originalGetAllKeys;
  });
  const page = await query(db, { collection: "notes", index: "byFolder", prefix: ["target"], limit: 2 });
  assert.deepEqual(ids(page), ["n000", "n001"]);
  assert.equal(indexEntries, 3, "the third matching entry is the next-page lookahead");
  assert.equal(internalEntries, 0, "record searches must not replay canonical history");
  const history = (await db.transaction("readonly", tx => tx.scanInternal("canonical", { lower: { key: [150] }, upper: { key: [155] }, limit: 2 }))).value;
  assert.deepEqual(history.map(entry => entry.key), [[150], [151]]);
  assert.equal(internalEntries, 2);
});

test("IndexedDB a native quota failure rolls back already issued writes and never emits a commit receipt", async t => {
  const db = await open(t, { initialRows: [put(note("a", 1))] });
  const before = await revision(db);
  const notifications: number[] = [];
  db.subscribe(value => notifications.push(value));
  const originalPut = IDBObjectStore.prototype.put;
  const failure = new DOMException("Injected quota exceeded.", "QuotaExceededError");
  IDBObjectStore.prototype.put = function (value, ...args) {
    if (this.name === "row:visible:notes" && value.row.id === "b") throw failure;
    return originalPut.call(this, value, ...args);
  };
  try {
    await assert.rejects(db.transaction("readwrite", async tx => {
      await tx.apply("visible", [put(note("a", 9)), put(note("b", 2))]);
      await tx.putInternal("outbox", [1], { proposal: "must not persist" });
    }), error => error === failure);
  } finally {
    IDBObjectStore.prototype.put = originalPut;
  }
  assert.equal(await revision(db), before);
  assert.equal((await get(db, "a"))!.rank, 1);
  assert.equal(await get(db, "b"), undefined);
  assert.equal((await db.transaction("readonly", tx => tx.getInternal("outbox", [1]))).value, undefined);
  assert.deepEqual(notifications, []);
});

for (const seed of [7, 31, 109]) test(`IndexedDB indexed queries match the memory backend through mutations (seed ${seed})`, async t => {
  const rows = Array.from({ length: 24 }, (_, index) => note(`n${String(index).padStart(2, "0")}`, index % 5, index % 2 ? "inbox" : "archive"));
  const db = await open(t, { initialRows: rows.map(put) });
  const memory = createMemoryRecordDatabase({ streamId: "stream", schema, initialRows: rows.map(put) });
  let state = seed;
  const random = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  for (let step = 0; step < 24; step += 1) {
    const id = `n${String(random(30)).padStart(2, "0")}`;
    const writes = step % 4 === 0 ? [del(id)] : [put(note(id, random(8), random(2) ? "inbox" : "archive"))];
    await write(db, writes);
    await write(memory, writes);
    const input: RecordQuery<typeof schema> = { collection: "notes", index: "byFolder", prefix: [step % 2 ? "inbox" : "archive"], direction: step % 3 ? "asc" : "desc", limit: 3 };
    const actual = await query(db, input);
    const expected = await query(memory, input);
    assert.deepEqual(actual, expected, `first page at step ${step}`);
    if (actual.nextCursor) {
      assert.ok(expected.nextCursor);
      assert.deepEqual(await query(db, { ...input, limit: 10, cursor: actual.nextCursor }), await query(memory, { ...input, limit: 10, cursor: expected.nextCursor }), `following page at step ${step}`);
    }
  }
});
