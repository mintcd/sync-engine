import assert from "node:assert/strict";
import test from "node:test";
import { discoverD1Schema } from "@mintcd/sync-engine-vinext/discovery";
import { createD1Fixture } from "./fixtures/d1-runtime.js";

const column = (name: string, type = "TEXT", changes: Record<string, unknown> = {}) => ({ cid: 0, name, type, notnull: 1, dflt_value: null, pk: 0, hidden: 0, ...changes });
const part = (name: string | null, changes: Record<string, unknown> = {}) => ({ seqno: 0, cid: 0, name, desc: 0, coll: "BINARY", key: 1, ...changes });
function fixture(answers: Record<string, readonly Record<string, unknown>[] | Error>) {
  const calls: string[] = [];
  return { calls, query: async (sql: string) => {
    calls.push(sql);
    assert.match(sql, /^PRAGMA (table_xinfo|table_info|index_list|index_xinfo|index_info|foreign_key_list)\("[A-Za-z_][A-Za-z0-9_]*"\);$/);
    const result = answers[sql];
    if (result instanceof Error) throw result;
    return result ?? [];
  } };
}

test("schema discovery returns a reviewable draft using only an explicit table allowlist", async () => {
  const port = fixture({
    'PRAGMA table_xinfo("notes");': [column("id", "TEXT", { pk: 1 }), column("title"), column("rank", "INTEGER", { notnull: 0, dflt_value: "1" })],
    'PRAGMA index_list("notes");': [{ name: "byTitle", unique: 0, partial: 0, origin: "c" }],
    'PRAGMA index_xinfo("byTitle");': [part("title"), part(null, { seqno: 1, cid: -1, key: 0 })],
  });
  const result = await discoverD1Schema({ tables: ["notes"], query: port.query });
  assert.deepEqual(result.sourceTables, ["notes"]);
  assert.deepEqual({ ...result.collections.notes.fields }, { id: { type: "string" }, title: { type: "string" }, rank: { type: "number", nullable: true } });
  assert.deepEqual(result.collections.notes.primaryKey, ["id"]);
  assert.deepEqual({ ...result.collections.notes.indexes }, { byTitle: ["title"] });
  assert.equal(result.unresolved.length, 0);
  assert.equal(result.metadata.reviewRequired, true);
  assert.equal(result.metadata.writesPerformed, false);
  assert.equal(result.metadata.rowsRead, false);
  assert.ok(result.warnings.some(warning => warning.code === "database-default-not-imported"));
  assert.ok(result.warnings.some(warning => warning.code === "numeric-semantics-review"));
  assert.ok(result.warnings.some(warning => warning.code === "application-review-required"));
  assert.equal(port.calls.some(sql => /SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP/i.test(sql)), false);
  assert.throws(() => (result.sourceTables as string[]).push("secrets"), TypeError);
});

test("discovery rejects system, engine, duplicate and injectable tables before any query", async () => {
  for (const tables of [[], ["sqlite_schema"], ["sync_meta"], ["__sync_records"], ["_cf_KV"], ["d1_migrations"], ["notes", "NOTES"], ["notes\"); DROP TABLE notes; --"], ["notes.withSchema"]]) {
    const port = fixture({});
    await assert.rejects(discoverD1Schema({ tables, query: port.query }), TypeError);
    assert.equal(port.calls.length, 0);
  }
});

test("ambiguous fields, nullable primary keys and generated fields stay unresolved", async () => {
  const port = fixture({ 'PRAGMA table_xinfo("notes");': [
    column("id", "TEXT", { pk: 1, notnull: 0 }), column("done", "BOOLEAN"), column("when", "DATETIME"),
    column("data", "JSON"), column("blob", "BLOB"), column("price", "DECIMAL(10,2)"),
    column("computed", "TEXT", { hidden: 2 }), column("description", "VARCHAR(255)", { notnull: 0 }),
  ] });
  const draft = await discoverD1Schema({ tables: ["notes"], query: port.query });
  assert.deepEqual(Object.keys(draft.collections.notes.fields), ["id", "description"]);
  assert.deepEqual(draft.collections.notes.fields.id, { type: "string", nullable: true });
  assert.ok(draft.unresolved.some(warning => warning.code === "primary-key-nullability-review"));
  assert.equal(draft.unresolved.filter(warning => warning.code === "ambiguous-column-type").length, 5);
  assert.ok(draft.unresolved.some(warning => warning.column === "computed"));
});

test("discovery records missing keys and never assumes rowid is an application identity", async () => {
  const port = fixture({ 'PRAGMA table_xinfo("notes");': [column("title")] });
  const result = await discoverD1Schema({ tables: ["notes"], query: port.query });
  assert.deepEqual(result.collections.notes.primaryKey, []);
  assert.ok(result.unresolved.some(warning => warning.code === "primary-key-required"));
});

test("only ordinary nonunique ascending BINARY indexes are imported", async () => {
  const indexes = ["ordinary", "uniqueTitle", "partialTitle", "expressionTitle", "descendingTitle", "nocaseTitle", "unknownTitle", "incompleteTitle"];
  const port = fixture({
    'PRAGMA table_xinfo("notes");': [column("id", "TEXT", { pk: 1 }), column("title")],
    'PRAGMA index_list("notes");': indexes.map(name => ({ name, origin: "c", unique: name === "uniqueTitle" ? 1 : 0, partial: name === "partialTitle" ? 1 : 0 })),
    'PRAGMA index_xinfo("ordinary");': [part("title")],
    'PRAGMA index_xinfo("expressionTitle");': [part(null, { cid: -2 })],
    'PRAGMA index_xinfo("descendingTitle");': [part("title", { desc: 1 })],
    'PRAGMA index_xinfo("nocaseTitle");': [part("title", { coll: "NOCASE" })],
    'PRAGMA index_xinfo("unknownTitle");': [part("missing")],
    'PRAGMA index_info("incompleteTitle");': [{ seqno: 0, cid: 1, name: "title" }],
  });
  const result = await discoverD1Schema({ tables: ["notes"], query: port.query });
  assert.deepEqual({ ...result.collections.notes.indexes }, { ordinary: ["title"] });
  assert.ok(result.warnings.some(warning => warning.code === "unique-index-not-imported"));
  assert.ok(result.warnings.some(warning => warning.code === "partial-index-not-imported"));
  assert.ok(result.warnings.some(warning => warning.code === "expression-index-not-imported"));
  assert.equal(result.warnings.filter(warning => warning.code === "index-order-not-imported").length, 2);
  assert.ok(result.warnings.some(warning => warning.code === "index-fields-unresolved"));
  assert.ok(result.warnings.some(warning => warning.code === "index-metadata-incomplete"));
});

test("metadata fallback, missing tables, foreign keys and reserved storage fields are explicit", async () => {
  const port = fixture({
    'PRAGMA table_xinfo("notes");': new Error("Unsupported PRAGMA"),
    'PRAGMA table_info("notes");': [column("id", "TEXT", { pk: 1 })],
    'PRAGMA foreign_key_list("notes");': [{ id: 0, table: "folders", from: "folder_id", to: "id" }],
    'PRAGMA table_xinfo("custom_storage");': [column("__sync_stream"), column("__sync_data")],
  });
  const result = await discoverD1Schema({ tables: ["notes", "missing", "custom_storage"], query: port.query });
  assert.ok(result.collections.notes);
  assert.equal(result.collections.missing, undefined);
  assert.equal(result.collections.custom_storage, undefined);
  for (const code of ["column-metadata-incomplete", "foreign-keys-not-imported", "table-not-found", "engine-table-excluded"]) assert.ok(result.warnings.some(warning => warning.code === code), code);
});

test("primary-key index collation requires explicit review rather than silent identity conversion", async () => {
  const port = fixture({
    'PRAGMA table_xinfo("notes");': [column("id", "TEXT", { pk: 1 })],
    'PRAGMA index_list("notes");': [{ name: "sqlite_autoindex_notes_1", unique: 1, partial: 0, origin: "pk" }],
    'PRAGMA index_xinfo("sqlite_autoindex_notes_1");': [part("id", { coll: "NOCASE" })],
  });
  const result = await discoverD1Schema({ tables: ["notes"], query: port.query });
  assert.ok(result.unresolved.some(warning => warning.code === "primary-key-order-review"));
  assert.deepEqual({ ...result.collections.notes.indexes }, {});
});

test("discovery reads native D1 metadata without reading or modifying application records", async t => {
  const { database } = await createD1Fixture(t);
  await database.exec("CREATE TABLE folders (id TEXT PRIMARY KEY); CREATE TABLE notes (id TEXT NOT NULL PRIMARY KEY, title TEXT NOT NULL, rank INTEGER, payload JSON, folder_id TEXT REFERENCES folders(id)); CREATE INDEX byTitle ON notes(title); CREATE INDEX titleNocase ON notes(title COLLATE NOCASE); CREATE INDEX titlePartial ON notes(title) WHERE rank > 0; INSERT INTO notes(id,title,rank) VALUES ('private','Private title',1);");
  const calls: string[] = [];
  const draft = await discoverD1Schema({ tables: ["notes"], query: async (sql: string) => { calls.push(sql); return (await database.prepare(sql).all()).results; } });
  assert.deepEqual(draft.collections.notes.primaryKey, ["id"]);
  assert.deepEqual({ ...draft.collections.notes.indexes }, { byTitle: ["title"] });
  assert.ok(draft.unresolved.some(warning => warning.column === "payload"));
  assert.ok(draft.warnings.some(warning => warning.code === "foreign-keys-not-imported"));
  assert.ok(draft.warnings.some(warning => warning.index === "titleNocase"));
  assert.ok(draft.warnings.some(warning => warning.index === "titlePartial"));
  assert.equal(JSON.stringify(draft).includes("Private title"), false);
  assert.ok(calls.every(sql => sql.startsWith("PRAGMA ")));
  assert.equal((await database.prepare("SELECT COUNT(*) AS count FROM notes").all()).results[0].count, 1);
});
