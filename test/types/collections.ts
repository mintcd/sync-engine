import { defineCrudModel, crudCollections, openRecordReplica } from "@mintcd/sync-engine/records";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { createSyncEngine } from "@mintcd/sync-engine/client";
import { createPwaSyncEngine } from "@mintcd/sync-engine/pwa/client";
import type { SyncTransport } from "@mintcd/sync-engine";
import type { CrudIntent, CrudOperation, CrudRejection } from "@mintcd/sync-engine/records";

const model = defineCrudModel({ contractVersion: "collection-types/1", collections: {
  notes: { fields: { id: { type: "string" }, title: { type: "string" }, folderId: { type: "string" }, rank: { type: "number" }, archived: { type: "boolean" }, summary: { type: "string", optional: true } },
    primaryKey: ["id"], indexes: { byFolder: ["folderId", "rank"], byRank: ["rank"] } },
  folders: { fields: { tenant: { type: "string" }, id: { type: "number" }, label: { type: "string" } }, primaryKey: ["tenant", "id"] },
} });

async function collectionConsumers(transport: SyncTransport<CrudIntent<typeof model.definition>, CrudOperation<typeof model.definition>, CrudRejection>) {
  const replica = await openRecordReplica({ database: createMemoryRecordDatabase({ streamId: "types", schema: model.schema }), clientId: "client", model });
  const collections = crudCollections(model);
  const engine = await createSyncEngine({ replica, transport, collections });
  const page = await engine.from("notes").select("id", "title").where("folderId", "eq", "inbox").where("rank", "gte", 1).limit(20).execute();
  const title: string | undefined = page.rows[0]?.title;
  const revision: number = page.revision;
  void title; void revision;
  // @ts-expect-error Projection excludes unselected fields.
  page.rows[0]?.rank;
  // @ts-expect-error Collection names are inferred from the model.
  engine.from("unknown");
  // @ts-expect-error Field names are inferred from the selected collection.
  engine.from("notes").select("missing");
  // @ts-expect-error Index names belong to their collection.
  engine.from("folders").index("byRank");
  // @ts-expect-error Comparisons preserve the field's value type.
  engine.from("notes").where("rank", "eq", "one");
  // @ts-expect-error JavaScript functions are not portable index predicates.
  engine.from("notes").where((row: { rank: number }) => row.rank > 1);
  // @ts-expect-error Boolean fields cannot be used as portable record-key predicates.
  engine.from("notes").where("archived", "eq", true);
  await engine.from("notes").insert({ id: "note-1", title: "One", folderId: "inbox", rank: 1, archived: false });
  await engine.from("notes").update(["note-1"], { title: "Updated" });
  await engine.from("notes").delete(["note-1"]);
  await engine.from("folders").delete(["tenant-a", 1]);
  await engine.from("folders").get(["tenant-a", 1]);
  // @ts-expect-error Read keys retain the generated primary-key tuple type.
  await engine.from("folders").get([1, "tenant-a"]);
  // @ts-expect-error Primary keys are typed tuples.
  await engine.from("folders").delete([1, "tenant-a"]);
  // @ts-expect-error Updating primary key fields is unsupported.
  await engine.from("notes").update(["note-1"], { id: "note-2" });
  // @ts-expect-error Missing required fields are rejected.
  await engine.from("notes").insert({ id: "note-1", title: "One" });
  // @ts-expect-error Mutation field types are checked.
  await engine.from("notes").update(["note-1"], { title: 42 });
  const readEngine = await createSyncEngine({ replica, transport });
  await readEngine.from("notes").index("byRank").lower([1]).limit(10).execute();
  // @ts-expect-error Custom models without CRUD bindings expose no automatic mutations.
  await readEngine.from("notes").insert({ id: "note-1", title: "One", folderId: "inbox", rank: 1, archived: false });
  const pwa = await createPwaSyncEngine({ replica, transport, collections, worker: { replicaKey: "types", contractVersion: model.contractVersion } });
  await pwa.from("notes").update(["note-1"], { title: "PWA typed" });
  // @ts-expect-error The PWA facade preserves CRUD field types.
  await pwa.from("notes").update(["note-1"], { title: false });
  const projected = await pwa.from("notes").select("summary").execute();
  const summary: string | undefined = projected.rows[0]?.summary;
  void summary;
}
void collectionConsumers;
