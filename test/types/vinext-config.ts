import { defineSyncConfig } from "../../packages/vinext/dist/config.js";
import type { SyncVinextConfig } from "../../packages/vinext/dist/config.js";
import { defineCrudModel } from "@mintcd/sync-engine/records";
import type { CrudKey, CrudRow } from "@mintcd/sync-engine/records";

function checkTypedConfiguration(): void {
  // Reusable schema declarations can come from another application module.
  const collections = {
    notes: {
      fields: {
        id: { type: "string" },
        title: { type: "string" },
        folder: { type: "string", enum: ["inbox", "archive"] },
        rank: { type: "number" },
        done: { type: "boolean" },
        label: { type: "string", optional: true },
        position: { type: "number", nullable: true },
      },
      primaryKey: ["id"],
      indexes: { byFolder: ["folder", "rank"], byLabel: ["label"], byPosition: ["position"] },
    },
  } as const;
  const config = defineSyncConfig({
    version: 1,
    appId: "notes",
    contractVersion: "notes/1",
    wrangler: { binding: "DB", config: "wrangler.jsonc", environment: "staging" },
    appDirectory: "src/app",
    replicaKeys: ["main", "archive"],
    collections,
  });
  const binding: "DB" = config.wrangler.binding;
  const root: "src/app" = config.appDirectory;
  const field: "string" = config.collections.notes.fields.title.type;
  const key: readonly ["id"] = config.collections.notes.primaryKey;
  const index: readonly ["folder", "rank"] = config.collections.notes.indexes.byFolder;
  const model = defineCrudModel({ contractVersion: config.contractVersion, collections: config.collections });
  type Row = CrudRow<typeof model.definition.collections.notes>;
  type Key = CrudKey<typeof model.definition.collections.notes>;
  const row: Row = { id: "one", title: "One", folder: "inbox", rank: 1, done: false, position: null };
  const rowKey: Key = ["one"];
  // @ts-expect-error Imported enum declarations retain their literal values.
  const wrongEnum: Row = { ...row, folder: "missing" };
  // @ts-expect-error Imported primary-key declarations retain their scalar types.
  const wrongKey: Key = [1];
  void [binding, root, field, key, index, rowKey, wrongEnum, wrongKey];

  const base = { version: 1, appId: "notes", contractVersion: "notes/1", wrangler: { binding: "DB" } } as const;
  // Inline declarations also preserve literal fields and key tuples.
  const inline = defineSyncConfig({ ...base, collections: { notes: { fields: { id: { type: "number" }, title: { type: "string" } }, primaryKey: ["id"], indexes: { byTitle: ["title"] } } } });
  const inlineKey: readonly ["id"] = inline.collections.notes.primaryKey;
  void inlineKey;

  // Existing programmatic configurations remain accepted; runtime validation
  // checks constraints unavailable after callers have widened their types.
  const broad: SyncVinextConfig = config;
  const accepted: SyncVinextConfig = defineSyncConfig(broad);
  void accepted;

  // @ts-expect-error Configuration field names are checked even with generic inference.
  defineSyncConfig({ ...base, collections, unexpected: true });
  // @ts-expect-error Wrangler field names are checked.
  defineSyncConfig({ ...base, collections, wrangler: { binding: "DB", unexpected: true } });
  // @ts-expect-error Invalid runtime scalar declarations are rejected.
  defineSyncConfig({ ...base, collections: { notes: { fields: { id: { type: "date" } }, primaryKey: ["id"] } } });
  // @ts-expect-error Unknown collection settings are rejected.
  defineSyncConfig({ ...base, collections: { notes: { ...collections.notes, unexpected: true } } });
  // @ts-expect-error Unknown field settings are rejected.
  defineSyncConfig({ ...base, collections: { notes: { ...collections.notes, fields: { ...collections.notes.fields, title: { type: "string", unexpected: true } } } } });
  // @ts-expect-error Primary-key references must name a declared field.
  defineSyncConfig({ ...base, collections: { notes: { ...collections.notes, primaryKey: ["missing"] } } });
  // @ts-expect-error Boolean fields cannot form portable primary keys.
  defineSyncConfig({ ...base, collections: { notes: { ...collections.notes, primaryKey: ["done"] } } });
  // @ts-expect-error Optional fields cannot form stable primary keys.
  defineSyncConfig({ ...base, collections: { notes: { ...collections.notes, primaryKey: ["label"] } } });
  // @ts-expect-error Nullable fields cannot form stable primary keys.
  defineSyncConfig({ ...base, collections: { notes: { ...collections.notes, primaryKey: ["position"] } } });
  // @ts-expect-error Index references must name a declared field.
  defineSyncConfig({ ...base, collections: { notes: { ...collections.notes, indexes: { broken: ["missing"] } } } });
  // @ts-expect-error Boolean fields cannot form portable secondary indexes.
  defineSyncConfig({ ...base, collections: { notes: { ...collections.notes, indexes: { broken: ["done"] } } } });
}
void checkTypedConfiguration;
