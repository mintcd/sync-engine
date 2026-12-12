import type { Codec, JsonValue, SyncRequest } from "@mintcd/sync-engine";
import { createIntentHash, SyncError } from "@mintcd/sync-engine";
import { createD1RecordMigration, openD1RecordDatabase } from "@mintcd/sync-engine/adapters/d1";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { openIndexedDbRecordDatabase } from "@mintcd/sync-engine/adapters/indexeddb";
import type { RecordBootstrapSnapshot, RecordDatabase, RecordDomainModel, RecordTransaction, RecordWrite, RecordWriteView } from "@mintcd/sync-engine/records";
import { defineRecordSchema, exportRecordBootstrap, installRecordBootstrap, openRecordReplica } from "@mintcd/sync-engine/records";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import assert from "node:assert/strict";
import test from "node:test";
import { createD1Fixture } from "./fixtures/d1-runtime.js";

interface Row { id: string; title: string }
const rowCodec: Codec<Row> = {
  encode: value => ({ ...value }),
  decode(value) {
    if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string"
      || !("title" in value) || typeof value.title !== "string") throw new Error("Invalid row");
    return { id: value.id, title: value.title };
  },
};
const schema = defineRecordSchema({ version: "bootstrap/1", collections: {
  records: { codec: rowCodec, key: (row: Row) => [row.id] },
  flags: { codec: rowCodec, key: (row: Row) => [row.id] },
} });
type Operation = { writes: readonly RecordWrite<typeof schema>[] };
const operationCodec: Codec<Operation> = {
  encode: value => structuredClone(value) as unknown as JsonValue,
  decode: value => structuredClone(value) as Operation,
};
const apply = (view: RecordWriteView<typeof schema>, operation: Operation) => {
  for (const write of operation.writes) {
    if (write.type === "put") view.put(write.collection, write.row);
    else view.delete(write.collection, write.key);
  }
};
const reads = (operation: Operation) => operation.writes.map(write => ({ type: "get" as const,
  collection: write.collection, key: write.type === "put" ? [write.row.id] : write.key }));
const model: RecordDomainModel<typeof schema, Operation, Operation, string> = {
  schema, contractVersion: "bootstrap/1", intent: operationCodec, operation: operationCodec,
  rejection: { encode: value => value, decode: value => String(value) },
  intentReads: reads, operationReads: reads, applyCommitted: apply,
  previewIntent(view, operation) { apply(view, operation); return { status: "applied" }; },
  previewOperation(view, operation) { apply(view, operation); return { status: "applied" }; },
};
const memory = () => createMemoryRecordDatabase({ streamId: "stream", schema });
const authority = (database: RecordDatabase<typeof schema>) => createRecordSyncAuthority({ database, model,
  policy: (_view, proposal) => ({ status: "accepted", operation: proposal.intent }) });
const put = (id: string, title = id): RecordWrite<typeof schema> => ({ type: "put", collection: "records", row: { id, title } });
const del = (id: string): RecordWrite<typeof schema> => ({ type: "delete", collection: "records", key: [id] });
const request = (baseSequence = 0): SyncRequest<Operation> => ({ protocolVersion: 1,
  contractVersion: model.contractVersion, streamId: "stream", baseSequence, maximumEntries: 100, proposals: [] });
async function proposal(sequence: number, ...writes: RecordWrite<typeof schema>[]) {
  const intent = { writes };
  return { operationId: `operation-${sequence}`, clientId: "writer", clientSequence: sequence,
    intentHash: await createIntentHash(operationCodec.encode(intent)), intent };
}
async function committedSnapshot() {
  const database = memory();
  const server = authority(database);
  await server.synchronize({ ...request(), proposals: [await proposal(1, put("a")), await proposal(2, put("b")),
    await proposal(3, del("b")), await proposal(4, put("c"))] }, undefined);
  return { database, server, snapshot: await exportRecordBootstrap({ database, model }) };
}
const hasCode = (code: string) => (error: unknown) => error instanceof SyncError && error.code === code;
async function assertEmpty(database: RecordDatabase<typeof schema>) {
  await database.transaction("readonly", async tx => {
    for (const area of ["confirmed", "visible"] as const) assert.deepEqual((await tx.query(area, { collection: "records", limit: 10 })).rows, []);
    assert.deepEqual(await tx.scanInternal("meta", { limit: 10 }), []);
  });
}
async function rehash(snapshot: RecordBootstrapSnapshot): Promise<RecordBootstrapSnapshot> {
  const { checksum: _checksum, ...body } = snapshot;
  return { ...body, checksum: await createIntentHash(body) };
}

test("bootstrap installs real materialized watermark without history and continues incremental sync including deletions", async () => {
  const { server, snapshot } = await committedSnapshot();
  assert.equal(snapshot.watermark, 4);
  assert.equal(snapshot.rowCount, 2);
  assert.deepEqual(snapshot.rows.map(item => item.row), [{ id: "a", title: "a" }, { id: "c", title: "c" }]);
  const database = memory();
  await installRecordBootstrap({ database, clientId: "new-client", model, snapshot });
  const replica = await openRecordReplica({ database, clientId: "new-client", model, requireExisting: true });
  const initial = await replica.status();
  assert.equal(initial.confirmedSequence, 4);
  assert.equal(initial.headSequence, 4);
  assert.equal(initial.nextClientSequence, 1);
  assert.equal(initial.pendingCount, 0);
  assert.deepEqual((await database.transaction("readonly", tx => tx.scanInternal("canonical", { limit: 10 }))).value, []);
  await server.synchronize({ ...request(4), proposals: [await proposal(5, del("a"), put("d"))] }, undefined);
  const pull = await replica.prepareSyncRequest();
  assert.equal(pull.baseSequence, 4);
  await replica.reconcile(await server.synchronize(pull, undefined));
  assert.equal((await replica.get("records", ["a"])).row, undefined);
  assert.equal((await replica.get("records", ["b"])).row, undefined);
  assert.equal((await replica.get("records", ["d"])).row?.title, "d");
  assert.equal((await replica.enqueue({ operationId: "new-local", intent: { writes: [put("c", "local")] } })).clientSequence, 1);
  await replica.reconcile(await server.synchronize(await replica.prepareSyncRequest(), undefined));
  assert.equal((await replica.status()).confirmedSequence, 6);
  assert.equal((await replica.get("records", ["c"])).row?.title, "local");
  await assert.rejects(replica.reconcile(await server.synchronize(request(0), undefined)), hasCode("invalid-cursor"));
});

test("bootstrap bounds rows and bytes, traverses every collection and exports only confirmed rows", async () => {
  const database = memory();
  const server = authority(database);
  await server.synchronize(request(), undefined);
  await database.transaction("readwrite", async tx => {
    await tx.apply("confirmed", Array.from({ length: 300 }, (_, index) => put(String(index))));
    await tx.apply("confirmed", [{ type: "put", collection: "flags", row: { id: "flag", title: "flag" } }]);
    await tx.apply("visible", [put("optimistic-only")]);
  });
  const snapshot = await exportRecordBootstrap({ database, model });
  assert.equal(snapshot.rowCount, 301);
  assert.equal(snapshot.rows[0].collection, "flags");
  assert.equal(snapshot.rows.some(item => (item.row as unknown as Row).id === "optimistic-only"), false);
  await assert.rejects(exportRecordBootstrap({ database, model, limits: { maximumRows: 300 } }), hasCode("limit-exceeded"));
  await assert.rejects(exportRecordBootstrap({ database, model, limits: { maximumBytes: 1024 } }), hasCode("limit-exceeded"));
  const replica = memory();
  await assert.rejects(installRecordBootstrap({ database: replica, clientId: "fresh", model, snapshot, limits: { maximumRows: 300 } }), hasCode("limit-exceeded"));
  await assert.rejects(installRecordBootstrap({ database: replica, clientId: "fresh", model, snapshot, limits: { maximumBytes: 1024 } }), hasCode("limit-exceeded"));
  await assertEmpty(replica);
});

test("bootstrap rejects identity mismatches, truncation, corrupt checksums, malformed and duplicate rows before writing", async () => {
  const { snapshot } = await committedSnapshot();
  const invalid: [RecordBootstrapSnapshot, string][] = [
    [{ ...snapshot, version: 2 } as unknown as RecordBootstrapSnapshot, "unsupported-version"],
    [{ ...snapshot, streamId: "other" }, "stream-mismatch"],
    [{ ...snapshot, contractVersion: "other" }, "contract-mismatch"],
    [{ ...snapshot, schemaVersion: "other" }, "contract-mismatch"],
    [{ ...snapshot, schemaIdentity: "other" }, "contract-mismatch"],
    [{ ...snapshot, rows: snapshot.rows.slice(1) }, "invalid-input"],
    [{ ...snapshot, checksum: "sha256:" + "0".repeat(64) }, "invalid-input"],
    [await rehash({ ...snapshot, rows: [...snapshot.rows, snapshot.rows[0]], rowCount: 3 }), "invalid-input"],
    [await rehash({ ...snapshot, rows: [{ collection: "records", row: { id: "a", title: 123 } }], rowCount: 1 }), "invalid-input"],
    [await rehash({ ...snapshot, rows: [{ collection: "undeclared", row: { id: "a", title: "a" } }], rowCount: 1 }), "invalid-input"],
  ];
  for (const [candidate, code] of invalid) {
    const database = memory();
    await assert.rejects(installRecordBootstrap({ database, clientId: "fresh", model, snapshot: candidate }), hasCode(code));
    await assertEmpty(database);
  }
});

test("bootstrap refuses any initialized replica, retained internal work or existing confirmed/visible rows", async () => {
  const { snapshot } = await committedSnapshot();
  const initialized = memory();
  await openRecordReplica({ database: initialized, clientId: "old", model });
  await assert.rejects(installRecordBootstrap({ database: initialized, clientId: "new", model, snapshot }), hasCode("identity-conflict"));
  for (const area of ["confirmed", "visible"] as const) {
    const database = memory();
    await database.transaction("readwrite", tx => tx.apply(area, [put("existing")]));
    await assert.rejects(installRecordBootstrap({ database, clientId: "new", model, snapshot }), hasCode("identity-conflict"));
    assert.deepEqual((await database.transaction("readonly", tx => tx.get(area, "records", ["existing"]))).value, { id: "existing", title: "existing" });
  }
  const retained = memory();
  await retained.transaction("readwrite", tx => tx.putInternal("pending", [1], { retained: true }));
  await assert.rejects(installRecordBootstrap({ database: retained, clientId: "new", model, snapshot }), hasCode("identity-conflict"));
});

test("bootstrap aborts confirmed, visible and metadata together if any storage write fails", async () => {
  const { snapshot } = await committedSnapshot();
  for (const failAt of ["visible", "metadata"] as const) {
    const database = memory();
    const failing: RecordDatabase<typeof schema> = { ...database,
      transaction(mode, run, options) {
        return database.transaction(mode, tx => run({ ...tx,
          async apply(area, writes) { await tx.apply(area, writes); if (failAt === "visible" && area === "visible") throw new Error("injected write failure"); },
          async putInternal(table, key, value) { await tx.putInternal(table, key, value); if (failAt === "metadata") throw new Error("injected metadata failure"); },
        }), options);
      },
    };
    await assert.rejects(installRecordBootstrap({ database: failing, clientId: "fresh", model, snapshot }), /injected/);
    await assertEmpty(database);
  }
});

test("D1 concurrent materialized writes invalidate the whole bootstrap read and retry at a consistent watermark", async t => {
  const fixture = await createD1Fixture(t);
  const collections = { records: { table: "bootstrap_records" }, flags: { table: "bootstrap_flags" } };
  await fixture.database.exec(createD1RecordMigration({ schema, collections }));
  const database = await openD1RecordDatabase({ database: fixture.database, streamId: "stream", model, collections });
  const server = authority(database);
  await server.synchronize({ ...request(), proposals: [await proposal(1, put("a", "before"))] }, undefined);
  let injected = false;
  const modes: string[] = [];
  const raced: RecordDatabase<typeof schema> = { ...database,
    transaction(mode, run, options) {
      modes.push(mode);
      return database.transaction(mode, tx => run({ ...tx,
        async query(area, query) {
          if (!injected) {
            injected = true;
            await server.synchronize({ ...request(1), proposals: [await proposal(2, del("a"), put("b", "after"))] }, undefined);
          }
          return tx.query(area, query);
        },
      } as RecordTransaction<typeof schema>), options);
    },
  };
  const snapshot = await exportRecordBootstrap({ database: raced, model });
  assert.equal(snapshot.watermark, 2);
  assert.deepEqual(snapshot.rows, [{ collection: "records", row: { id: "b", title: "after" } }]);
  assert.deepEqual(modes, ["readonly", "readonly"]);
  const replicaDatabase = memory();
  await installRecordBootstrap({ database: replicaDatabase, clientId: "fresh-d1", model, snapshot });
  const replica = await openRecordReplica({ database: replicaDatabase, clientId: "fresh-d1", model });
  await server.synchronize({ ...request(2), proposals: [await proposal(3, del("b"), put("c"))] }, undefined);
  await replica.reconcile(await server.synchronize(await replica.prepareSyncRequest(), undefined));
  assert.equal((await replica.get("records", ["b"])).row, undefined);
  assert.equal((await replica.get("records", ["c"])).row?.title, "c");
  assert.equal((await replica.status()).confirmedSequence, 3);
});

test("bootstrap does not accept unbound materialized rows as an authority checkpoint", async () => {
  const database = memory();
  await database.transaction("readwrite", tx => tx.apply("confirmed", [put("unbound")]));
  await assert.rejects(exportRecordBootstrap({ database, model }), hasCode("corrupt-state"));
  const replica = memory();
  await openRecordReplica({ database: replica, clientId: "client", model });
  await assert.rejects(exportRecordBootstrap({ database: replica, model }), hasCode("contract-mismatch"));
});

test("IndexedDB bootstrap persists materialized rows and checkpoint atomically across close and recovery", async t => {
  const { snapshot, server } = await committedSnapshot();
  const indexedDB = new IDBFactory();
  const options = { name: "bootstrap-indexeddb", streamId: "stream", schema, indexedDB,
    keyRange: IDBKeyRange, broadcastChannel: false as const };
  const database = await openIndexedDbRecordDatabase(options);
  t.after(() => database.close());
  await installRecordBootstrap({ database, clientId: "idb-fresh", model, snapshot });
  await database.closeAndDrain();
  const recovered = await openIndexedDbRecordDatabase({ ...options, requireExisting: true });
  t.after(() => recovered.close());
  const replica = await openRecordReplica({ database: recovered, clientId: "idb-fresh", model, requireExisting: true });
  assert.equal((await replica.status()).confirmedSequence, 4);
  assert.equal((await replica.get("records", ["a"])).row?.title, "a");
  await replica.enqueue({ operationId: "idb-delete", intent: { writes: [del("c")] } });
  await replica.reconcile(await server.synchronize(await replica.prepareSyncRequest(), undefined));
  assert.equal((await replica.status()).confirmedSequence, 5);
  assert.equal((await replica.get("records", ["c"])).row, undefined);
});
