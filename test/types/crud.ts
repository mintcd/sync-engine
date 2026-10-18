import { createCrudPolicy, crudCollections, defineCrudModel, openRecordReplica } from "@mintcd/sync-engine/records";
import type { CrudChanges, CrudKey, CrudRow, CrudIntent, CrudOperation, CrudRejection, RecordDecisionPolicy } from "@mintcd/sync-engine/records";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { createSyncEngine } from "@mintcd/sync-engine/client";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";

async function checkCrudTypes(): Promise<void> {
  const model = defineCrudModel({ contractVersion: "typed-crud/1", collections: {
    notes: {
      fields: { id: { type: "string" }, title: { type: "string" }, folder: { type: "string", enum: ["inbox", "archive"] }, rank: { type: "number" }, done: { type: "boolean" }, description: { type: "string", optional: true }, label: { type: "string", nullable: true } },
      primaryKey: ["id"], indexes: { byFolder: ["folder", "rank"] },
    },
    children: { fields: { parentId: { type: "string" }, order: { type: "number" }, value: { type: "string" } }, primaryKey: ["parentId", "order"] },
  } });
  type Note = CrudRow<typeof model.definition.collections.notes>;
  type Key = CrudKey<typeof model.definition.collections.notes>;
  type Changes = CrudChanges<typeof model.definition.collections.notes>;
  const row: Note = { id: "a", title: "Hello", folder: "inbox", rank: 1, done: false, label: null };
  const key: Key = ["a"];
  const changes: Changes = { title: "Next", rank: 2 };
  // @ts-expect-error Primary keys cannot be changed through patches.
  const invalidChanges: Changes = { id: "b" };
  // @ts-expect-error Declared enum values are literal types.
  const invalidRow: Note = { ...row, folder: "unknown" };
  // @ts-expect-error Required fields remain required.
  const missing: Note = { id: "a", title: "Hello" };
  // @ts-expect-error Typed keys preserve tuple length.
  const longKey: Key = ["a", "b"];
  // @ts-expect-error Typed keys preserve each field type.
  const numericKey: Key = [1];
  void [invalidChanges, invalidRow, missing, longKey, numericKey];
  const collections = crudCollections(model);
  const inserted = collections.notes.mutations.insert(row);
  const type: "insert" = inserted.type;
  const collection: "notes" = inserted.collection;
  void [type, collection];
  collections.notes.mutations.update(key, changes);
  collections.children.mutations.update(["parent", 1], { value: "Child" });
  // @ts-expect-error Collection-specific mutation rows retain field names and values.
  collections.notes.mutations.insert({ id: "missing-fields" });
  // @ts-expect-error Composite keys preserve field order and types.
  collections.children.mutations.delete([1, "parent"]);
  // @ts-expect-error Key fields cannot be updated.
  collections.children.mutations.update(["parent", 1], { order: 2 });
  const database = createMemoryRecordDatabase({ streamId: "notes", schema: model.schema });
  const replica = await openRecordReplica({ database, clientId: "browser", model });
  const defaultPolicy = createCrudPolicy(model);
  const customPolicy: RecordDecisionPolicy<typeof model.schema, CrudIntent<typeof model.definition>, CrudOperation<typeof model.definition>, CrudRejection, { canWrite: boolean }> = (view, proposal, context) => {
    if (!context.canWrite) return { status: "rejected", reason: { code: "forbidden", message: "Writing is not permitted." } };
    return defaultPolicy(view, proposal, context);
  };
  const applicationRejection: CrudRejection = { code: "invalid-title", message: "A title is required." };
  void [customPolicy, applicationRejection];
  // @ts-expect-error Rejection codes remain strings.
  const invalidCode: CrudRejection = { code: 1, message: "Invalid" };
  void invalidCode;
  const authority = createRecordSyncAuthority({ database: createMemoryRecordDatabase({ streamId: "notes", schema: model.schema }), model, policy: createCrudPolicy(model) });
  const engine = await createSyncEngine({ replica, transport: { exchange: request => authority.synchronize(request, undefined) }, collections });
  await engine.from("notes").insert(row);
  await engine.from("notes").update(["a"], { done: true });
  await engine.from("children").delete(["parent", 1]);
  // @ts-expect-error Fluent updates preserve the generated model's key tuple.
  await engine.from("notes").update([1], { title: "Next" });
  // @ts-expect-error Fluent updates prohibit primary-key changes.
  await engine.from("notes").update(["a"], { id: "b" });
  // @ts-expect-error Fluent inserts retain all required fields.
  await engine.from("notes").insert({ id: "a" });
  const page = await engine.from("notes").select("title", "folder").where("folder", "eq", "inbox").limit(10).execute();
  const title: string | undefined = page.rows[0]?.title;
  const folder: "inbox" | "archive" | undefined = page.rows[0]?.folder;
  void [title, folder];
  // @ts-expect-error Projected columns exclude the primary key when not selected.
  page.rows[0]?.id;
  // @ts-expect-error Predicates preserve enum values.
  engine.from("notes").where("folder", "eq", "other");
  // @ts-expect-error Canonical puts are operations, not local intents.
  const invalidIntent: CrudIntent<typeof model.definition> = { type: "put", collection: "notes", row };
  void invalidIntent;
}
void checkCrudTypes;
