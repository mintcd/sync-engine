import type { Codec, JsonValue, PolicyDecision, Proposal } from "@mintcd/sync-engine";
import type { RecordDomainModel, RecordRead, RecordReadView } from "@mintcd/sync-engine/records";
import { defineRecordSchema } from "@mintcd/sync-engine/records";

export interface Note { id: string; title: string; folder: string; rank: number }
export interface RenameIntent { kind: "rename"; id: string; baseTitle: string; title: string }
export interface SetTitleOperation { kind: "set-title"; id: string; title: string }
export interface NoteRejection { code: "conflict" | "empty-title" | "missing"; message: string }

function object(value: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const keys = Object.keys(value);
  if (keys.length !== fields.length || keys.some(key => !fields.includes(key))) {
    throw new TypeError(`${label} has unexpected or missing fields`);
  }
  return value as Record<string, unknown>;
}

function decodeNote(value: unknown): Note {
  const row = object(value, ["id", "title", "folder", "rank"], "note");
  if (typeof row.id !== "string" || !row.id || typeof row.title !== "string"
      || typeof row.folder !== "string" || typeof row.rank !== "number" || !Number.isFinite(row.rank)) {
    throw new TypeError("invalid note");
  }
  return { id: row.id, title: row.title, folder: row.folder, rank: row.rank };
}

function decodeIntent(value: unknown): RenameIntent {
  const intent = object(value, ["kind", "id", "baseTitle", "title"], "intent");
  if (intent.kind !== "rename" || typeof intent.id !== "string" || !intent.id
      || typeof intent.baseTitle !== "string" || typeof intent.title !== "string") {
    throw new TypeError("invalid rename intent");
  }
  return { kind: "rename", id: intent.id, baseTitle: intent.baseTitle, title: intent.title };
}

function decodeOperation(value: unknown): SetTitleOperation {
  const operation = object(value, ["kind", "id", "title"], "operation");
  if (operation.kind !== "set-title" || typeof operation.id !== "string" || !operation.id
      || typeof operation.title !== "string") {
    throw new TypeError("invalid set-title operation");
  }
  return { kind: "set-title", id: operation.id, title: operation.title };
}

function decodeRejection(value: unknown): NoteRejection {
  const rejection = object(value, ["code", "message"], "rejection");
  if ((rejection.code !== "conflict" && rejection.code !== "empty-title" && rejection.code !== "missing") || typeof rejection.message !== "string") {
    throw new TypeError("invalid note rejection");
  }
  return { code: rejection.code, message: rejection.message };
}

const codec = <Value extends object>(decode: (value: unknown) => Value): Codec<Value> => ({ encode: value => decode(value) as JsonValue, decode });

export const schema = defineRecordSchema({
  version: "record-notes/v1",
  collections: {
    notes: {
      codec: codec(decodeNote),
      key: (row: Note) => [row.id],
      indexes: {
        byFolder: { key: (row: Note) => [row.folder, row.rank] },
        byRank: { key: (row: Note) => [row.rank] },
        byTitle: { key: (row: Note) => [row.title] },
      },
    },
  },
});

export const initialRows = Object.freeze([
  Object.freeze({ type: "put" as const, collection: "notes" as const, row: Object.freeze({ id: "note-1", title: "Untitled", folder: "inbox", rank: 1 }) }),
]);

export function createRecordIntent(baseTitle: string, title: string, id = "note-1"): RenameIntent {
  return { kind: "rename", id, baseTitle, title };
}

export function createRecordOperation(title: string, id = "note-1"): SetTitleOperation {
  return { kind: "set-title", id, title };
}

const readNote = (id: string): readonly RecordRead<typeof schema>[] => [{ type: "get", collection: "notes", key: [id] }];

export const recordModel: RecordDomainModel<typeof schema, RenameIntent, SetTitleOperation, NoteRejection> = {
  contractVersion: "record-notes/v1",
  schema,
  intent: codec(decodeIntent),
  operation: codec(decodeOperation),
  rejection: codec(decodeRejection),
  intentReads(intent) { return readNote(intent.id); },
  operationReads(operation) { return readNote(operation.id); },
  applyCommitted(view, operation) {
    const row = view.get("notes", [operation.id]);
    if (!row) throw new Error("Canonical note is missing.");
    view.put("notes", { ...row, title: operation.title });
  },
  previewIntent(view, intent) {
    const row = view.get("notes", [intent.id]);
    if (!row) return { status: "unavailable", reason: "The note does not exist." };
    if (row.title !== intent.baseTitle) return { status: "unavailable", reason: "The title changed before this edit." };
    view.put("notes", { ...row, title: intent.title });
    return { status: "applied" };
  },
  previewOperation(view, operation) {
    const row = view.get("notes", [operation.id]);
    if (!row) return { status: "unavailable", reason: "The note does not exist." };
    view.put("notes", { ...row, title: operation.title });
    return { status: "applied" };
  },
};

export function recordPolicy(view: RecordReadView<typeof schema>, proposal: Proposal<RenameIntent>): PolicyDecision<SetTitleOperation, NoteRejection> {
  const intent = decodeIntent(proposal.intent);
  const row = view.get("notes", [intent.id]);
  if (!row) return { status: "rejected", reason: { code: "missing", message: "The note does not exist." } };
  if (row.title !== intent.baseTitle) {
    return { status: "rejected", reason: { code: "conflict", message: "The title changed before this edit." } };
  }
  const title = intent.title.trim();
  if (!title) return { status: "rejected", reason: { code: "empty-title", message: "A title is required." } };
  return { status: "accepted", operation: createRecordOperation(title, intent.id) };
}
