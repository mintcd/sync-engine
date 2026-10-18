import type { DecisionPolicy, DomainModel } from "@mintcd/sync-engine";

export type NoteState = { title: string };
export type NoteIntent = { kind: "rename"; baseTitle: string; title: string };
export type NoteOperation = { kind: "set-title"; title: string };
export type NoteRejection = { code: "conflict" | "empty-title"; message: string };

/** A deliberately small domain that keeps protocol tests independent of storage. */
function record(value: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const keys = Object.keys(value);
  if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
    throw new TypeError(`${label} has unexpected or missing fields`);
  }
  return value as Record<string, unknown>;
}

function decodeIntent(value: unknown): NoteIntent {
  const intent = record(value, ['kind', 'baseTitle', 'title'], 'intent');
  if (intent.kind !== 'rename' || typeof intent.baseTitle !== 'string' || typeof intent.title !== 'string') {
    throw new TypeError('invalid rename intent');
  }
  return { kind: 'rename', baseTitle: intent.baseTitle, title: intent.title };
}

function decodeOperation(value: unknown): NoteOperation {
  const operation = record(value, ['kind', 'title'], 'operation');
  if (operation.kind !== 'set-title' || typeof operation.title !== 'string') {
    throw new TypeError('invalid set-title operation');
  }
  return { kind: 'set-title', title: operation.title };
}

function decodeRejection(value: unknown): NoteRejection {
  const rejection = record(value, ['code', 'message'], 'rejection');
  if ((rejection.code !== 'conflict' && rejection.code !== 'empty-title') || typeof rejection.message !== 'string') {
    throw new TypeError('invalid title rejection');
  }
  return { code: rejection.code, message: rejection.message };
}

export const initialState: Readonly<NoteState> = Object.freeze({ title: 'Untitled' });

export function createIntent(baseTitle: string, title: string): NoteIntent {
  return { kind: 'rename', baseTitle, title };
}

export function createOperation(title: string): NoteOperation {
  return { kind: 'set-title', title };
}

export const model: DomainModel<NoteState, NoteIntent, NoteOperation, NoteRejection> = {
  contractVersion: 'notes/v1',
  intent: { encode: decodeIntent, decode: decodeIntent },
  operation: { encode: decodeOperation, decode: decodeOperation },
  rejection: { encode: decodeRejection, decode: decodeRejection },
  applyCommitted(_state, operation) {
    return { title: decodeOperation(operation).title };
  },
  previewIntent(state, input) {
    const intent = decodeIntent(input);
    if (intent.baseTitle !== state.title) {
      return { status: 'unavailable', reason: 'The title changed before this edit.' };
    }
    return { status: 'applied', state: { title: intent.title } };
  },
  previewOperation(_state, operation) {
    return { status: 'applied', state: { title: decodeOperation(operation).title } };
  },
};

export const policy: DecisionPolicy<NoteState, NoteIntent, NoteOperation, NoteRejection> = (state, proposal) => {
  const intent = decodeIntent(proposal.intent);
  if (intent.baseTitle !== state.title) {
    return { status: 'rejected', reason: { code: 'conflict', message: 'The title changed before this edit.' } };
  }
  const title = intent.title.trim();
  if (title.length === 0) {
    return { status: 'rejected', reason: { code: 'empty-title', message: 'A title is required.' } };
  }
  return { status: 'accepted', operation: createOperation(title) };
};
