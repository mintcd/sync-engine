import { defineRecordSchema } from "@mintcd/sync-engine/records";

function note(value) {
  if (!value || typeof value !== "object" || typeof value.id !== "string"
    || !value.id || typeof value.title !== "string") throw new TypeError("Invalid fixture note.");
  return { id: value.id, title: value.title };
}
const codec = { encode: note, decode: note };
export const schema = defineRecordSchema({
  version: "vinext-notes/1",
  collections: { notes: {
    codec, key: row => [row.id], indexes: { byTitle: { key: row => [row.title] } },
  } },
});
const reads = row => [{ type: "get", collection: "notes", key: [row.id] }];
const preview = (view, row) => { view.put("notes", row); return { status: "applied" }; };
export const model = {
  schema, contractVersion: "vinext-notes/1", intent: codec, operation: codec,
  rejection: { encode: value => value, decode: value => {
    if (typeof value !== "string") throw new TypeError("Invalid fixture rejection.");
    return value;
  } },
  intentReads: reads, operationReads: reads,
  applyCommitted: (view, row) => { view.put("notes", row); },
  previewIntent: preview, previewOperation: preview,
};
export const original = { id: "note-1", title: "Original" };
export const initialRows = [{ type: "put", collection: "notes", row: original }];
