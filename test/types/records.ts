import type { Codec } from "@mintcd/sync-engine";
import { defineRecordSchema, openRecordReplica } from "@mintcd/sync-engine/records";
import type { RecordDomainModel, RecordDecisionPolicy, RecordReplica } from "@mintcd/sync-engine/records";
import { createMemoryRecordDatabase, createMemoryRecordReplica } from "@mintcd/sync-engine/adapters/memory";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { createSyncEngine } from "@mintcd/sync-engine/client";
import { openIndexedDbRecordDatabase } from "@mintcd/sync-engine/adapters/indexeddb";
import { createD1RecordMigration, openD1RecordDatabase } from "@mintcd/sync-engine/adapters/d1";
import type { D1Binding, D1CollectionMappings } from "@mintcd/sync-engine/adapters/d1";
import { createHttpSyncTransport } from "@mintcd/sync-engine/transport/http-client";
import { createSyncHandler, SyncHttpError } from "@mintcd/sync-engine/transport/http-server";

interface Note { readonly id: string; readonly title: string }
const noteCodec: Codec<Note> = {
  encode: row => ({ id: row.id, title: row.title }),
  decode: value => {
    if (value === null || typeof value !== "object" || !("id" in value) || !("title" in value)
      || typeof value.id !== "string" || typeof value.title !== "string") throw new Error("Invalid note.");
    return { id: value.id, title: value.title };
  },
};
const schema = defineRecordSchema({ version: "notes/1", collections: {
  notes: { codec: noteCodec, key: (row: Note) => [row.id], indexes: { byTitle: { key: (row: Note) => [row.title] } } },
} });
const textCodec: Codec<string> = { encode: value => value, decode: value => { if (typeof value !== "string") throw new Error("Invalid text."); return value; } };
const model: RecordDomainModel<typeof schema, Note, Note, string> = {
  schema, contractVersion: "notes/1", intent: noteCodec, operation: noteCodec, rejection: textCodec,
  intentReads: note => [{ type: "get", collection: "notes", key: [note.id] }],
  operationReads: note => [{ type: "get", collection: "notes", key: [note.id] }],
  applyCommitted: (view, note) => { view.put("notes", note); },
  previewIntent: (view, note) => { view.put("notes", note); return { status: "applied" }; },
  previewOperation: (view, note) => { view.put("notes", note); return { status: "applied" }; },
};
const policy: RecordDecisionPolicy<typeof schema, Note, Note, string, { allow: boolean }> = (view, proposal, context) => {
  const existing: Note | undefined = view.get("notes", [proposal.intent.id]);
  void existing;
  // @ts-expect-error A policy receives a read-only record view.
  view.put("notes", proposal.intent);
  return context.allow ? { status: "accepted", operation: proposal.intent } : { status: "rejected", reason: "blocked" };
};
async function checkRecordConsumers(): Promise<void> {
  const database = createMemoryRecordDatabase({ streamId: "notes", schema });
  const replica = await openRecordReplica({ database, clientId: "browser", model });
  const typed: RecordReplica<typeof schema, Note, Note, string> = replica;
  await typed.enqueue({ operationId: "put/1", intent: { id: "note", title: "Hello" } });
  const row: Note | undefined = (await replica.get("notes", ["note"])).row;
  void row;
  const page = await replica.query({ collection: "notes", index: "byTitle", limit: 10 });
  const title: string | undefined = page.rows[0]?.title;
  void title;
  // @ts-expect-error Query index names come from the collection definition.
  await replica.query({ collection: "notes", index: "unknownIndex", limit: 10 });
  // @ts-expect-error Unknown collection names are not accepted.
  await replica.get("missing", ["note"]);
  // @ts-expect-error The inferred row type requires a string title.
  await replica.enqueue({ operationId: "bad", intent: { id: "note", title: 123 } });
  await database.transaction("readwrite", tx => tx.apply("visible", [{ type: "put", collection: "notes", row: { id: "next", title: "Next" } }]));
  const authority = createRecordSyncAuthority({ database: createMemoryRecordDatabase({ streamId: "notes", schema }), model, policy });
  await authority.synchronize(await replica.prepareSyncRequest(), { allow: true });
  // @ts-expect-error Context is inferred from the policy.
  await authority.synchronize(await replica.prepareSyncRequest(), { allow: 1 });
  const memoryReplica = await createMemoryRecordReplica({ streamId: "other", clientId: "browser", model });
  await memoryReplica.query({ collection: "notes", limit: 1 });
  const persistent = await openIndexedDbRecordDatabase({ name: "notes", streamId: "notes", schema });
  const persistentReplica = await openRecordReplica({ database: persistent, clientId: "browser", model });
  const engine = await createSyncEngine({
    replica: persistentReplica,
    transport: { exchange: request => authority.synchronize(request, { allow: true }) },
    subscribeChanges: listener => persistent.subscribe(listener),
  });
  await engine.mutate({ id: "note", title: "Saved locally" }, { operationId: "put/2" });
  const saved: Note | undefined = (await engine.get("notes", ["note"])).row;
  void saved;
  await engine.query({ collection: "notes", index: "byTitle", limit: 10 });
  // @ts-expect-error The engine preserves collection index inference.
  await engine.query({ collection: "notes", index: "notAnIndex", limit: 10 });
  // @ts-expect-error The engine preserves the model's intent type.
  await engine.mutate({ id: "note", title: 1 });
  await engine.sync({ maximumRounds: 2 });
  const snapshot = await engine.status();
  const pending: number = snapshot.replica.pendingCount;
  void pending;
  const unsubscribe = engine.subscribe(() => { void engine.getSnapshot(); });
  unsubscribe();
  await engine.close();
  persistent.close();
}
void checkRecordConsumers;

async function checkHttpAndD1Consumers(binding: D1Binding): Promise<void> {
  const collections: D1CollectionMappings<typeof schema> = { notes: { table: "notes", columns: {
    title: { type: "TEXT", value: row => row.title, indexed: true },
  } } };
  const sql: string = createD1RecordMigration({ schema, collections });
  void sql;
  const database = await openD1RecordDatabase({ database: binding, streamId: "notes", model, collections });
  const authority = createRecordSyncAuthority({ database, model, policy });
  const handle = createSyncHandler({ model,
    resolveContext: (_request, scope) => ({ streamId: scope.streamId, context: { allow: true } }),
    getAuthority: (context, streamId) => {
      const allowed: boolean = context.allow;
      void allowed; void streamId;
      return authority;
    },
  });
  const response: Response = await handle(new Request("https://app.example/api/sync"));
  void response;
  const transport = createHttpSyncTransport({ url: "/api/sync", streamId: "notes", model,
    headers: async () => ({ authorization: "Bearer app-owned-token" }),
  });
  const replica = await createMemoryRecordReplica({ streamId: "notes", clientId: "browser", model });
  const engine = await createSyncEngine({ replica, transport });
  await engine.mutate({ id: "note", title: "Through HTTP" });
  // @ts-expect-error Transport intents retain domain types.
  await engine.mutate({ id: "note", title: 1 });
  // @ts-expect-error Authorization hook is required.
  createSyncHandler({ model, getAuthority: () => authority });
  const publicError: Error = new SyncHttpError(403, "access-denied", "Stream access is denied.");
  void publicError;
}
void checkHttpAndD1Consumers;
