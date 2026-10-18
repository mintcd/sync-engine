import type { Codec, JsonValue, SyncRequest, SyncResponse, Proposal, CommittedOperation, DomainModel } from "@mintcd/sync-engine";
import type { NoteIntent, NoteOperation, NoteRejection } from "./fixtures/notes.js";

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  canonicalizeJson,
  createIntentHash,
  decodeSyncRequest,
  decodeSyncResponse,
  DEFAULT_PROTOCOL_LIMITS,
  encodeSyncRequest,
  encodeSyncResponse,
  SyncError,
} from '@mintcd/sync-engine';
import { createIntent, createOperation, model } from './fixtures/notes.js';

const hash = `sha256:${'a'.repeat(64)}`;

function proposal(overrides: Record<string, unknown> = {}): Proposal<NoteIntent> {
  return {
    operationId: 'op-1',
    clientId: 'client-a',
    clientSequence: 1,
    intentHash: hash,
    intent: createIntent('Untitled', 'New title'),
    ...overrides,
  };
}

function entry(sequence = 1, overrides: Record<string, unknown> = {}): CommittedOperation<NoteOperation> {
  return {
    operationId: `op-${sequence}`,
    clientId: 'client-a',
    clientSequence: sequence,
    intentHash: hash,
    sequence,
    operation: createOperation(`Title ${sequence}`),
    ...overrides,
  };
}

function request<Intent = NoteIntent>(overrides: Record<string, unknown> = {}): SyncRequest<Intent> {
  return {
    protocolVersion: 1,
    contractVersion: model.contractVersion,
    streamId: 'notes-1',
    baseSequence: 0,
    maximumEntries: 32,
    proposals: [proposal() as unknown as Proposal<Intent>],
    ...overrides,
  };
}

function response<Operation = NoteOperation, Rejection = NoteRejection>(overrides: Record<string, unknown> = {}): SyncResponse<Operation, Rejection> {
  return {
    protocolVersion: 1,
    contractVersion: model.contractVersion,
    streamId: 'notes-1',
    requestedBaseSequence: 0,
    throughSequence: 1,
    headSequence: 1,
    entries: [entry() as unknown as CommittedOperation<Operation>],
    decisions: [{ status: 'accepted', ...entry() as unknown as CommittedOperation<Operation> }],
    ...overrides,
  };
}

function rejectsCode(action: () => unknown, code: string) {
  assert.throws(action, (error) => {
    assert.ok(error instanceof SyncError, `expected SyncError, got ${error instanceof Error ? error.constructor.name : typeof error}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('canonical JSON sorts recursively, including integer-looking keys', () => {
  const input = { z: [{ b: 2, a: 1 }], 2: 'two', 10: 'ten', a: null };
  assert.equal(canonicalizeJson(input), '{"10":"ten","2":"two","a":null,"z":[{"a":1,"b":2}]}');
  assert.deepEqual(input.z, [{ b: 2, a: 1 }]);
});

test('canonical JSON preserves JSON scalars and safely escapes text', () => {
  for (const value of [null, false, true, 0, -0, 1.25, '\n"\\🌍']) {
    assert.equal(canonicalizeJson(value), JSON.stringify(value));
  }
  const dictionary = Object.create(null);
  dictionary.__proto__ = { b: 2, a: 1 };
  assert.equal(canonicalizeJson(dictionary), '{"__proto__":{"a":1,"b":2}}');
});

test('canonical JSON rejects values whose meaning JSON would silently change', async (t) => {
  const cases: [string, unknown][] = [
    ['undefined', undefined], ['function', () => {}], ['symbol', Symbol('x')], ['bigint', 1n],
    ['NaN', NaN], ['infinity', Infinity], ['negative infinity', -Infinity],
    ['undefined property', { title: undefined }], ['function property', { run() {} }],
    ['undefined element', [undefined]], ['sparse array', new Array(2)],
    ['date', new Date(0)], ['map', new Map()], ['set', new Set()],
    ['class instance', new (class Note { title = 'x'; })()],
    ['custom prototype', Object.assign(Object.create({ inherited: true }), { title: 'x' })],
  ];
  for (const [label, value] of cases) {
    await t.test(label, () => rejectsCode(() => canonicalizeJson(value), 'invalid-input'));
  }
});

test('canonical JSON rejects hidden properties, symbols, array extensions, and accessors without reading them', () => {
  const hidden = Object.defineProperty({ title: 'x' }, 'secret', { value: true });
  const symbolic = { title: 'x', [Symbol('metadata')]: true };
  const array = [1];
  Object.assign(array, { extra: true });
  let reads = 0;
  const accessor = Object.defineProperty({}, 'title', { enumerable: true, get() { reads += 1; return 'x'; } });
  for (const value of [hidden, symbolic, array, accessor]) {
    rejectsCode(() => canonicalizeJson(value), 'invalid-input');
  }
  assert.equal(reads, 0);
});

test('canonical JSON distinguishes cycles from shared immutable subobjects', () => {
  const shared = { a: 1 };
  assert.equal(canonicalizeJson({ b: shared, a: shared }), '{"a":{"a":1},"b":{"a":1}}');
  const cyclic: { child: { parent?: unknown } } = { child: {} };
  cyclic.child.parent = cyclic;
  rejectsCode(() => canonicalizeJson(cyclic), 'invalid-input');
  const array: unknown[] = [];
  array.push(array);
  rejectsCode(() => canonicalizeJson(array), 'invalid-input');
});

test('array subclasses cannot override protocol traversal or enter canonical JSON', () => {
  let customMapCalls = 0;
  class DroppingArray extends Array<Proposal<NoteIntent>> {
    map() {
      customMapCalls += 1;
      return [];
    }
  }
  const proposals = new DroppingArray(proposal());
  rejectsCode(() => canonicalizeJson(proposals), 'invalid-input');
  rejectsCode(() => decodeSyncRequest(request({ proposals }), model), 'invalid-input');
  rejectsCode(() => encodeSyncRequest(request({ proposals }), model), 'invalid-input');
  assert.equal(customMapCalls, 0);
});

test('excessive JSON nesting fails with a typed limit error before stack overflow', async () => {
  let value: JsonValue = null;
  for (let index = 0; index < 10_000; index += 1) value = { child: value };
  rejectsCode(() => canonicalizeJson(value), 'limit-exceeded');
  await assert.rejects(createIntentHash(value), (error) => error instanceof SyncError && error.code === 'limit-exceeded');
  const nestedRequest = request({ proposals: [proposal({ intent: value })] });
  rejectsCode(() => decodeSyncRequest(nestedRequest, model), 'limit-exceeded');
});

test('intent hashes use SHA-256 of canonical UTF-8 JSON', async () => {
  const vectors: [JsonValue, string][] = [
    [null, 'null'],
    [true, 'true'],
    [0, '0'],
    [{ z: 'café 🌍', a: [1, false] }, '{"a":[1,false],"z":"café 🌍"}'],
  ];
  for (const [value, canonical] of vectors) {
    const expected = `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
    assert.equal(await createIntentHash(value), expected);
  }
  assert.equal(await createIntentHash({ a: 1, b: 2 }), await createIntentHash({ b: 2, a: 1 }));
  assert.notEqual(await createIntentHash({ a: 1 }), await createIntentHash({ a: '1' }));
  await assert.rejects(createIntentHash({ value: undefined }), (error) => error instanceof SyncError && error.code === 'invalid-input');
});

test('SyncError exposes structural retry classification', () => {
  const cause = new Error('original');
  const conflict = new SyncError('commit-conflict', 'retry from the latest revision', { cause });
  assert.equal(conflict.name, 'SyncError');
  assert.equal(conflict.retryable, true);
  assert.equal(conflict.cause, cause);
  assert.equal(new SyncError('invalid-input', 'bad request').retryable, false);
});

test('request and response codecs round-trip domain values as objects or JSON strings', () => {
  function roundTrip<Value>(value: Value, encode: (value: Value) => string, decode: (value: unknown, scoped?: boolean) => Value) {
    const before = structuredClone(value);
    const encoded = encode(value);
    assert.equal(typeof encoded, 'string');
    assert.deepEqual(decode(encoded, true), value);
    assert.deepEqual(decode(JSON.parse(encoded)), value);
    assert.deepEqual(value, before);
  }
  roundTrip(request(), value => encodeSyncRequest(value, model, { streamId: 'notes-1' }),
    (value, scoped) => decodeSyncRequest(value, model, scoped ? { streamId: 'notes-1' } : {}));
  roundTrip(response(), value => encodeSyncResponse(value, model, { streamId: 'notes-1' }),
    (value, scoped) => decodeSyncResponse(value, model, scoped ? { streamId: 'notes-1' } : {}));
});

test('empty pull requests and empty pages at a nonzero cursor are valid', () => {
  assert.deepEqual(decodeSyncRequest(request({ proposals: [], baseSequence: 9 }), model).proposals, []);
  const page = response({ requestedBaseSequence: 9, throughSequence: 9, headSequence: 12, entries: [], decisions: [] });
  assert.deepEqual(decodeSyncResponse(page, model), page);
});

test('wire codecs reject malformed input and unknown envelope fields', async (t) => {
  for (const decode of [decodeSyncRequest, decodeSyncResponse]) {
    for (const value of [null, [], 4, true, '{', 'null']) {
      await t.test(`${decode.name}: ${String(value)}`, () => rejectsCode(() => decode(value, model), 'invalid-input'));
    }
  }
  rejectsCode(() => decodeSyncRequest(request({ misspelled: true }), model), 'invalid-input');
  rejectsCode(() => decodeSyncResponse(response({ misspelled: true }), model), 'invalid-input');
  const missing: Partial<{ -readonly [Key in keyof SyncRequest<NoteIntent>]: SyncRequest<NoteIntent>[Key] }> = request();
  delete missing.baseSequence;
  rejectsCode(() => decodeSyncRequest(missing, model), 'invalid-input');
});

test('wire codecs report protocol, contract, and configured stream mismatches distinctly', () => {
  for (const [make, decode] of [[request, decodeSyncRequest], [response, decodeSyncResponse]] as readonly [
    (overrides: Record<string, unknown>) => unknown,
    (value: unknown, domain: typeof model, options?: { streamId: string }) => unknown,
  ][]) {
    rejectsCode(() => decode(make({ protocolVersion: 2 }), model), 'unsupported-version');
    rejectsCode(() => decode(make({ contractVersion: 'notes/v2' }), model), 'contract-mismatch');
    rejectsCode(() => decode(make({ streamId: 'another-stream' }), model, { streamId: 'notes-1' }), 'stream-mismatch');
  }
});

test('identifiers and intent fingerprints are validated before domain decoding', () => {
  for (const field of ['operationId', 'clientId'] as const) {
    for (const value of ['', 'x'.repeat(1025), 4, null]) {
      rejectsCode(() => decodeSyncRequest(request({ proposals: [proposal({ [field]: value })] }), model), 'invalid-input');
    }
    const accepted = request({ proposals: [proposal({ [field]: 'x'.repeat(1024) })] });
    assert.equal(decodeSyncRequest(accepted, model).proposals[0][field].length, 1024);
  }
  for (const streamId of ['', 'x'.repeat(1025), null]) {
    rejectsCode(() => decodeSyncRequest(request({ streamId }), model), 'invalid-input');
  }
  for (const intentHash of ['', 'a'.repeat(64), `sha256:${'A'.repeat(64)}`, `sha256:${'g'.repeat(64)}`, `sha256:${'a'.repeat(63)}`]) {
    rejectsCode(() => decodeSyncRequest(request({ proposals: [proposal({ intentHash })] }), model), 'invalid-input');
  }
});

test('request cursors, client positions, and page counts are safe integers with appropriate lower bounds', () => {
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '1']) {
    rejectsCode(() => decodeSyncRequest(request({ baseSequence: value }), model), 'invalid-input');
  }
  for (const clientSequence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    rejectsCode(() => decodeSyncRequest(request({ proposals: [proposal({ clientSequence })] }), model), 'invalid-input');
  }
  for (const maximumEntries of [0, -1, 1.5, '1']) {
    rejectsCode(() => decodeSyncRequest(request({ maximumEntries }), model), 'invalid-input');
  }
  assert.equal(decodeSyncRequest(request({ baseSequence: Number.MAX_SAFE_INTEGER, proposals: [] }), model).baseSequence, Number.MAX_SAFE_INTEGER);
});

test('protocol limits are finite, configurable count bounds', () => {
  assert.equal(DEFAULT_PROTOCOL_LIMITS.maximumProposals, 64);
  assert.equal(DEFAULT_PROTOCOL_LIMITS.maximumEntries, 256);
  const limits = { maximumProposals: 1, maximumEntries: 2 };
  const options = { limits };
  rejectsCode(() => decodeSyncRequest(request({ proposals: [proposal(), proposal({ operationId: 'op-2', clientSequence: 2 })], maximumEntries: 2 }), model, options), 'limit-exceeded');
  rejectsCode(() => decodeSyncRequest(request({ maximumEntries: 3 }), model, options), 'limit-exceeded');
  rejectsCode(() => decodeSyncResponse(response({ headSequence: 3, throughSequence: 3, entries: [entry(1), entry(2), entry(3)], decisions: [] }), model, options), 'limit-exceeded');
  assert.equal(decodeSyncRequest(request({ maximumEntries: 2 }), model, options).maximumEntries, 2);
});

test('a request cannot bind two proposals to the same operation ID or client position', () => {
  for (const second of [proposal({ clientSequence: 2 }), proposal({ operationId: 'op-2' })]) {
    rejectsCode(() => decodeSyncRequest(request({ proposals: [proposal(), second] }), model), 'invalid-input');
  }
  const distinct = proposal({ operationId: 'op-2', clientId: 'client-b' });
  assert.equal(decodeSyncRequest(request({ proposals: [proposal(), distinct] }), model).proposals.length, 2);
});

test('a response page must describe exactly the contiguous canonical prefix', () => {
  const invalid = [
    response({ entries: [] }),
    response({ throughSequence: 2, headSequence: 2, entries: [entry(2)] }),
    response({ throughSequence: 3, headSequence: 3, entries: [entry(1), entry(3)] }),
    response({ throughSequence: 2, headSequence: 2, entries: [entry(2), entry(1)] }),
    response({ throughSequence: 2, headSequence: 1, entries: [entry(1), entry(2)] }),
    response({ requestedBaseSequence: 2, throughSequence: 1, headSequence: 2, entries: [] }),
  ];
  for (const value of invalid) rejectsCode(() => decodeSyncResponse(value, model), 'invalid-cursor');
  rejectsCode(() => decodeSyncResponse(response({ throughSequence: 0, entries: [entry(0)] }), model), 'invalid-input');
  const valid = response({ requestedBaseSequence: 5, throughSequence: 7, headSequence: 8, entries: [entry(6), entry(7)], decisions: [] });
  assert.deepEqual(decodeSyncResponse(valid, model), valid);
});

test('accepted decisions can be beyond the returned page but cannot exceed the known authority head', () => {
  const accepted = { status: 'accepted', ...entry(4) };
  const bounded = response({ headSequence: 4, decisions: [accepted] });
  assert.deepEqual(decodeSyncResponse(bounded, model).decisions, [accepted]);
  rejectsCode(() => decodeSyncResponse(response({ decisions: [accepted] }), model), 'invalid-cursor');
  rejectsCode(() => decodeSyncResponse(response({ decisions: [{ status: 'accepted', ...entry(0) }] }), model), 'invalid-input');
});

test('responses reject duplicate canonical and decision identities and client positions', () => {
  const first = entry(1);
  for (const second of [entry(2, { operationId: first.operationId }), entry(2, { clientSequence: first.clientSequence })]) {
    rejectsCode(() => decodeSyncResponse(response({ throughSequence: 2, headSequence: 2, entries: [first, second], decisions: [] }), model), 'invalid-input');
  }
  for (const second of [entry(2, { operationId: first.operationId }), entry(2, { clientSequence: first.clientSequence })]) {
    rejectsCode(() => decodeSyncResponse(response({ headSequence: 2, decisions: [{ status: 'accepted', ...first }, { status: 'accepted', ...second }] }), model), 'invalid-input');
  }
});

test('rejected decisions carry typed reasons without a canonical sequence or operation', () => {
  const { intent: _intent, ...identity } = proposal();
  const rejection = { ...identity, status: 'rejected', reason: { code: 'conflict', message: 'Already changed.' } };
  assert.deepEqual(decodeSyncResponse(response({ decisions: [rejection] }), model).decisions[0], rejection);
  rejectsCode(() => decodeSyncResponse(response({ decisions: [{ ...rejection, sequence: 1 }] }), model), 'invalid-input');
  rejectsCode(() => decodeSyncResponse(response({ decisions: [{ ...rejection, status: 'pending' }] }), model), 'invalid-input');
});

test('nested wire records and application codecs reject unknown or malformed fields', () => {
  rejectsCode(() => decodeSyncRequest(request({ proposals: [proposal({ extra: true })] }), model), 'invalid-input');
  rejectsCode(() => decodeSyncRequest(request({ proposals: [proposal({ intent: { kind: 'rename', title: 'x', baseTitle: 'Untitled', extra: true } })] }), model), 'invalid-input');
  rejectsCode(() => decodeSyncResponse(response({ entries: [entry(1, { extra: true })] }), model), 'invalid-input');
  rejectsCode(() => decodeSyncResponse(response({ entries: [entry(1, { operation: { kind: 'set-title', title: 3 } })] }), model), 'invalid-input');
  const { intent: _intent, ...identity } = proposal();
  rejectsCode(() => decodeSyncResponse(response({ decisions: [{ ...identity, status: 'rejected', reason: { code: 'unknown', message: 'x' } }] }), model), 'invalid-input');
});

test('encoding validates domain codec output rather than letting JSON serialization lose data', () => {
  const badIntentModel = { ...model, intent: { ...model.intent, encode() { return { title: undefined }; } } };
  const badOperationModel = { ...model, operation: { ...model.operation, encode() { return new Date(0); } } };
  rejectsCode(() => encodeSyncRequest(request(), badIntentModel as unknown as typeof model), 'invalid-input');
  rejectsCode(() => encodeSyncResponse(response(), badOperationModel as unknown as typeof model), 'invalid-input');
  rejectsCode(() => encodeSyncRequest(request({ protocolVersion: 2 }), model), 'unsupported-version');
  rejectsCode(() => encodeSyncResponse(response({ throughSequence: 2 }), model), 'invalid-cursor');
});

test('codec exceptions become typed boundary errors', () => {
  const badDecodeModel = { ...model, intent: { ...model.intent, decode() { throw new Error('application decoder failed'); } } };
  const badEncodeModel = { ...model, intent: { ...model.intent, encode() { throw new TypeError('application encoder failed'); } } };
  rejectsCode(() => decodeSyncRequest(request(), badDecodeModel), 'invalid-input');
  rejectsCode(() => encodeSyncRequest(request(), badEncodeModel), 'invalid-input');
});

test('wire codecs allow a domain representation distinct from JSON', () => {
  const richModel = {
    ...model,
    intent: {
      encode(value: Date) {
        if (!(value instanceof Date)) throw new TypeError('expected a date');
        return value.toISOString();
      },
      decode(value: unknown) {
        if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new TypeError('expected an ISO date');
        return new Date(value);
      },
    },
  };
  const rich = request<Date>({ proposals: [proposal({ intent: new Date('2026-01-01T00:00:00Z') })] });
  const encoded = encodeSyncRequest(rich, richModel);
  assert.equal(JSON.parse(encoded).proposals[0].intent, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(decodeSyncRequest(encoded, richModel), rich);
});

test('nonstabilizing codecs fail typed validation at every payload boundary', async (t) => {
  const identityCodec: Codec<number> = { encode: (value) => value, decode: (value) => { assert.ok(typeof value === "number"); return value; } };
  const cases: [string, Codec<number>][] = [
    ['incrementing decoder', { encode: (value: number) => value, decode: (value: unknown) => Number(value) + 1 }],
    ['incrementing encoder', { encode: (value) => value + 1, decode: identityCodec.decode }],
    ['oscillating decoder', { encode: (value) => value, decode: (value) => 1 - Number(value) }],
    ['requires two normalizations', { encode: (value) => value, decode: (value) => Math.min(Number(value) + 1, 2) }],
  ];
  for (const [label, driftingCodec] of cases) {
    await t.test(label, () => {
      const driftingIntent = { ...model, intent: driftingCodec };
      const numericRequest = request<number>({ proposals: [proposal({ intent: 0 })] });
      rejectsCode(() => decodeSyncRequest(numericRequest, driftingIntent), 'invalid-input');
      rejectsCode(() => encodeSyncRequest(numericRequest, driftingIntent), 'invalid-input');

      const driftingOperation = { ...model, operation: driftingCodec };
      const numericEntry = entry(1, { operation: 0 });
      const accepted = response<number>({ entries: [numericEntry], decisions: [{ ...numericEntry, status: 'accepted' }] });
      rejectsCode(() => decodeSyncResponse(accepted, driftingOperation), 'invalid-input');
      rejectsCode(() => encodeSyncResponse(accepted, driftingOperation), 'invalid-input');

      const driftingRejection = { ...model, intent: identityCodec, rejection: driftingCodec };
      const { intent: _intent, ...identity } = proposal();
      const rejected = response<NoteOperation, number>({ entries: [], throughSequence: 0, headSequence: 0,
        decisions: [{ ...identity, status: 'rejected', reason: 0 }] });
      rejectsCode(() => decodeSyncResponse(rejected, driftingRejection), 'invalid-input');
      rejectsCode(() => encodeSyncResponse(rejected, driftingRejection), 'invalid-input');
    });
  }
});

test('one idempotent codec normalization remains valid and reaches a stable JSON representation', () => {
  const trimCodec = {
    encode(value: string) {
      if (typeof value !== 'string') throw new TypeError('expected text');
      return value;
    },
    decode(value: unknown) {
      if (typeof value !== 'string') throw new TypeError('expected text');
      return value.trim();
    },
  };
  const normalizedModel = { ...model, intent: trimCodec, operation: trimCodec, rejection: trimCodec };
  const decodedRequest = decodeSyncRequest(request({ proposals: [proposal({ intent: '  renamed  ' })] }), normalizedModel);
  assert.equal(decodedRequest.proposals[0].intent, 'renamed');
  const encodedRequest = encodeSyncRequest(request<string>({ proposals: [proposal({ intent: '  renamed  ' })] }), normalizedModel);
  assert.equal(decodeSyncRequest(encodedRequest, normalizedModel).proposals[0].intent, 'renamed');

  const normalizedEntry = entry(1, { operation: '  committed  ' });
  const accepted = response<string, string>({ entries: [normalizedEntry], decisions: [{ ...normalizedEntry, status: 'accepted' }] });
  const acceptedDomain = decodeSyncResponse(accepted, normalizedModel);
  assert.equal(acceptedDomain.entries[0].operation, 'committed');
  assert.ok(acceptedDomain.decisions[0].status === 'accepted');
  assert.equal(acceptedDomain.decisions[0].operation, 'committed');
  assert.equal(decodeSyncResponse(encodeSyncResponse(accepted, normalizedModel), normalizedModel).entries[0].operation, 'committed');

  const { intent: _intent, ...identity } = proposal();
  const rejected = response<string, string>({ entries: [], throughSequence: 0, headSequence: 0,
    decisions: [{ ...identity, status: 'rejected', reason: '  denied  ' }] });
  const rejectedDomain = decodeSyncResponse(encodeSyncResponse(rejected, normalizedModel), normalizedModel);
  assert.ok(rejectedDomain.decisions[0].status === 'rejected');
  assert.equal(rejectedDomain.decisions[0].reason, 'denied');

  for (const value of [decodedRequest.proposals[0].intent, acceptedDomain.entries[0].operation, rejectedDomain.decisions[0].reason]) {
    const canonical = canonicalizeJson(trimCodec.encode(value));
    const repeated = trimCodec.encode(trimCodec.decode(JSON.parse(canonical)));
    assert.equal(canonicalizeJson(repeated), canonical);
  }
});

test('drifting policy outputs cannot bind an authority decision or advance its revision', async (t) => {
  const [{ createSyncAuthority }, { createMemoryAuthorityStore }] = await Promise.all([
    import('@mintcd/sync-engine/server'),
    import('@mintcd/sync-engine/adapters/memory'),
  ]);
  const identityCodec: Codec<number> = { encode: (value) => value, decode: (value) => { assert.ok(typeof value === "number"); return value; } };
  const driftingCodec = { encode: (value: number) => value, decode: (value: unknown) => Number(value) + 1 };
  for (const status of ['accepted', 'rejected'] as const) {
    await t.test(status, async () => {
      const numericModel: DomainModel<number, number, number, number> = {
        contractVersion: 'numeric/v1',
        intent: identityCodec,
        operation: status === 'accepted' ? driftingCodec : identityCodec,
        rejection: status === 'rejected' ? driftingCodec : identityCodec,
        applyCommitted: (state, operation) => state + operation,
        previewIntent: (state, intent) => ({ status: 'applied', state: state + intent }),
        previewOperation: (state, operation) => ({ status: 'applied', state: state + operation }),
      };
      const store = createMemoryAuthorityStore({ streamId: 'numbers', initialState: 0,
        operation: numericModel.operation, rejection: numericModel.rejection });
      const authority = createSyncAuthority({ store, model: numericModel,
        policy: () => status === 'accepted' ? { status, operation: 1 } : { status, reason: 1 } });
      const { intent: _intent, ...identity } = proposal({ intentHash: await createIntentHash(1) });
      const numericRequest = request<number>({ contractVersion: numericModel.contractVersion, streamId: 'numbers',
        proposals: [{ ...identity, intent: 1 }] });
      await assert.rejects(authority.synchronize(numericRequest, undefined), (error) => error instanceof SyncError && error.code === 'invalid-input');

      const numericEntry = { ...identity, sequence: 1, operation: 1 };
      const decision = status === 'accepted' ? { ...numericEntry, status } : { ...identity, status, reason: 1 };
      await assert.rejects(store.compareAndCommit({ expectedRevision: 0, state: 1,
        entries: status === 'accepted' ? [numericEntry] : [], decisions: [decision] }),
      (error) => error instanceof SyncError && error.code === 'invalid-input');

      const snapshot = await store.read({ baseSequence: 0, maximumEntries: 1, identities: [identity] });
      assert.deepEqual(snapshot, { revision: 0, headSequence: 0, state: 0, entries: [], decisions: [] });
    });
  }
});
