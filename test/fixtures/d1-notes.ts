import type { D1CollectionMappings } from "@mintcd/sync-engine/adapters/d1";
import type { schema } from "./record-notes.js";
export const noteCollections: D1CollectionMappings<typeof schema> = {
  notes: { table: "notes", columns: {
    title: { type: "TEXT", value: row => row.title, indexed: true },
    folder: { type: "TEXT", value: row => row.folder, indexed: true },
    rank: { type: "REAL", value: row => row.rank },
  } },
};
