import type { AuthorityStore, Codec, DecisionPolicy, DomainModel, JsonValue, OperationIdentity, Proposal, SyncRequest, PolicyDecision } from "@mintcd/sync-engine";

type State = { value: number };
type Intent = { amount: number };
type Operation = Intent & { previous: number };
type Rejection = { message: string };
type Store = AuthorityStore<State, Operation, Rejection>;

import test from "node:test";
import assert from "node:assert/strict";
import { createIntentHash, SyncError } from "@mintcd/sync-engine";
import { createSyncAuthority } from "@mintcd/sync-engine/server";
import { createMemoryAuthorityStore } from "@mintcd/sync-engine/adapters/memory";

function codec<T extends JsonValue>(check: (value: unknown) => T): Codec<T> {
  return {
    encode(value: T) { return check(value); },
    decode(value: unknown) { return check(value); },
  };
}

function objectWithNumbers<Key extends string>(value: unknown, keys: readonly Key[]): Record<Key, number> {
  if (value === null || typeof value !== "object" || keys.some((key) => !Number.isFinite((value as Record<string, unknown>)[key]))) throw new Error("Invalid numeric object");
  return Object.fromEntries(keys.map((key) => [key, (value as Record<string, unknown>)[key]])) as Record<Key, number>;
}

const intent = codec<Intent>((value) => objectWithNumbers(value, ["amount"]));
const operation = codec<Operation>((value) => objectWithNumbers(value, ["amount", "previous"]));
const rejection = codec((value) => {
  if (value === null || typeof value !== "object" || !("message" in value) || typeof value.message !== "string") throw new Error("Invalid rejection");
  return { message: value.message };
});
const model: DomainModel<State, Intent, Operation, Rejection> = {
  contractVersion: "counter-v1", intent, operation, rejection,
  applyCommitted(state, entry) {
    if (state.value !== entry.previous) throw new Error("Missing canonical prerequisite");
    return { value: state.value + entry.amount };
  },
  previewIntent(state, proposal) { return { status: "applied", state: { value: state.value + proposal.amount } }; },
  previewOperation(state, entry) {
    return state.value === entry.previous
      ? { status: "applied", state: { value: state.value + entry.amount } }
      : { status: "unavailable", reason: "Missing canonical prerequisite" };
  },
};

function makeStore(initialState = { value: 0 }) {
  return createMemoryAuthorityStore({ streamId: "counter", initialState, operation, rejection });
}

async function proposal(amount: number, index = 1, clientId = "client-a", operationId = `operation-${index}`) {
  const value = { amount };
  return { operationId, clientId, clientSequence: index, intentHash: await createIntentHash(intent.encode(value)), intent: value };
}

function request(proposals: readonly Proposal<Intent>[] = [], options: Partial<SyncRequest<Intent>> = {}): SyncRequest<Intent> {
  return { protocolVersion: 1, contractVersion: model.contractVersion, streamId: "counter", baseSequence: 0, maximumEntries: 100, proposals, ...options };
}

function accept(state: State, proposal: Proposal<Intent>): PolicyDecision<Operation, Rejection> {
  return { status: "accepted", operation: { amount: proposal.intent.amount, previous: state.value } };
}

function isCode(code: string) {
  return (error: unknown) => error instanceof SyncError && error.code === code;
}

function readAll<S, O, R>(store: AuthorityStore<S, O, R>, identities: readonly OperationIdentity[] = []) {
  return store.read({ baseSequence: 0, maximumEntries: 100, identities });
}

test("authority transforms and rejects in proposal order against actual current state", async () => {
  const store = makeStore();
  const observed: number[] = [];
  const authority = createSyncAuthority({
    store, model,
    policy(state, proposed, context: { userId: string }) {
      observed.push(state.value);
      assert.equal(context.userId, "trusted-user");
      return proposed.intent.amount <= 0
        ? { status: "rejected", reason: { message: "Amount must be positive" } }
        : { status: "accepted", operation: { amount: Math.min(proposed.intent.amount, 10 - state.value), previous: state.value } };
    },
  });
  const proposals = await Promise.all([proposal(7, 1), proposal(7, 2), proposal(-3, 3)]);
  const response = await authority.synchronize(request(proposals, { maximumEntries: 1 }), { userId: "trusted-user" });
  assert.deepEqual(observed, [0, 7, 10]);
  assert.deepEqual(response.decisions.map((decision) => decision.status), ["accepted", "accepted", "rejected"]);
  assert.ok(response.decisions[1].status === "accepted");
  assert.equal(response.decisions[1].operation.amount, 3);
  assert.equal(response.decisions[1].sequence, 2);
  assert.equal(response.throughSequence, 1);
  assert.equal(response.headSequence, 2);
  assert.deepEqual((await readAll(store)).state, { value: 10 });
  assert.equal((await readAll(store)).revision, 1);
});

test("a lost response retry returns the original decision without deciding or appending twice", async () => {
  let calls = 0;
  const store = makeStore();
  const authority = createSyncAuthority({ store, model, policy(state, proposed) { calls += 1; return accept(state, proposed); } });
  const input = request([await proposal(4)]);
  const first = await authority.synchronize(input, undefined);
  const second = await authority.synchronize(input, undefined);
  assert.deepEqual(second, first);
  assert.equal(calls, 1);
  assert.equal((await readAll(store)).revision, 1);
  assert.equal((await readAll(store)).headSequence, 1);
});

test("identity collisions and forged intent hashes fail without changing authority state", async () => {
  const store = makeStore();
  const authority = createSyncAuthority({ store, model, policy: accept });
  const original = await proposal(4);
  await authority.synchronize(request([original]), undefined);
  await assert.rejects(authority.synchronize(request([{ ...original, intent: { amount: 9 } }]), undefined), isCode("identity-conflict"));
  await assert.rejects(authority.synchronize(request([await proposal(9)]), undefined), isCode("identity-conflict"));
  await assert.rejects(authority.synchronize(request([{ ...original, clientSequence: 2 }]), undefined), isCode("identity-conflict"));
  await assert.rejects(authority.synchronize(request([{ ...original, operationId: "different-operation" }]), undefined), isCode("identity-conflict"));
  assert.deepEqual((await readAll(store)).state, { value: 4 });
  assert.equal((await readAll(store)).revision, 1);
});

test("memory reads find both operation ID bindings and client position bindings", async () => {
  const store = makeStore();
  const authority = createSyncAuthority({ store, model, policy: accept });
  const one = await proposal(1, 1);
  const two = await proposal(2, 2);
  await authority.synchronize(request([one, two]), undefined);
  const crossed = { ...one, clientSequence: two.clientSequence };
  const snapshot = await readAll(store, [crossed]);
  assert.equal(snapshot.decisions.length, 2);
  await assert.rejects(authority.synchronize(request([crossed]), undefined), isCode("identity-conflict"));
});

function forceInitialReadRace(store: Store): Store {
  let initialReads = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  return {
    ...store,
    async read(query) {
      const snapshot = await store.read(query);
      initialReads += 1;
      if (initialReads <= 2) {
        if (initialReads === 2) release();
        await barrier;
      }
      return snapshot;
    },
  };
}

test("concurrent stale plans decide again using the winning state", async () => {
  const store = makeStore();
  const observed: number[] = [];
  const authority = createSyncAuthority({
    store: forceInitialReadRace(store), model,
    policy(state, proposed) { observed.push(state.value); return accept(state, proposed); },
  });
  await Promise.all([
    authority.synchronize(request([await proposal(2, 1, "client-a", "a")]), undefined),
    authority.synchronize(request([await proposal(3, 1, "client-b", "b")]), undefined),
  ]);
  const snapshot = await readAll(store);
  assert.deepEqual(snapshot.state, { value: 5 });
  assert.equal(snapshot.revision, 2);
  assert.equal(snapshot.headSequence, 2);
  assert.equal(observed.length, 3);
  assert.deepEqual(observed.slice(0, 2), [0, 0]);
  assert.ok(observed[2] === 2 || observed[2] === 3);
});

test("rejection-only commits participate in CAS and bind retries durably", async () => {
  const store = makeStore();
  let calls = 0;
  const authority = createSyncAuthority({
    store: forceInitialReadRace(store), model,
    policy() { calls += 1; return { status: "rejected", reason: { message: "No" } }; },
  });
  const input = request([await proposal(-1)]);
  const [one, two] = await Promise.all([authority.synchronize(input, undefined), authority.synchronize(input, undefined)]);
  assert.deepEqual(one.decisions, two.decisions);
  const snapshot = await readAll(store, input.proposals);
  assert.equal(snapshot.revision, 1);
  assert.equal(snapshot.headSequence, 0);
  assert.equal(snapshot.decisions.length, 1);
  assert.equal(calls, 2);
});

test("memory commit validation is atomic and stale revisions never overwrite a winner", async () => {
  const store = makeStore();
  const authority = createSyncAuthority({ store, model, policy: accept });
  await authority.synchronize(request([await proposal(2)]), undefined);
  const two = await proposal(3, 2);
  const accepted = { ...two, status: "accepted" as const, sequence: 2, operation: { amount: 3, previous: 2 } };
  const entry = { ...two, sequence: 2, operation: accepted.operation };
  await assert.rejects(store.compareAndCommit({ expectedRevision: 1, state: { value: 999 }, entries: [entry], decisions: [{ ...accepted, operation: { amount: 100, previous: 2 } }] }), isCode("invalid-input"));
  assert.deepEqual((await readAll(store)).state, { value: 2 });
  assert.equal((await readAll(store)).revision, 1);
  const result = await store.compareAndCommit({ expectedRevision: 0, state: { value: 999 }, entries: [entry], decisions: [accepted] });
  assert.deepEqual(result, { status: "conflict" });
  assert.deepEqual((await readAll(store)).state, { value: 2 });
});

test("input, policy arguments, snapshots and responses cannot mutate retained authority values", async () => {
  const initialState = { value: 0 };
  const store = makeStore(initialState);
  initialState.value = 50;
  let returnedOperation!: Operation;
  const authority = createSyncAuthority({
    store, model,
    policy(state, proposed) {
      const prior = state.value;
      state.value = 900;
      const amount = proposed.intent.amount;
      proposed.intent.amount = 900;
      returnedOperation = { amount, previous: prior };
      return { status: "accepted", operation: returnedOperation };
    },
  });
  const proposed = await proposal(2);
  const response = await authority.synchronize(request([proposed]), undefined);
  returnedOperation.amount = 100;
  response.entries[0].operation.amount = 100;
  assert.ok(response.decisions[0].status === "accepted");
  response.decisions[0].operation.amount = 100;
  proposed.intent.amount = 100;
  const snapshot = await readAll(store, [proposed]);
  assert.deepEqual(snapshot.state, { value: 2 });
  assert.equal(snapshot.entries[0].operation.amount, 2);
  assert.ok(snapshot.decisions[0].status === "accepted");
  assert.equal(snapshot.decisions[0].operation.amount, 2);
  snapshot.state.value = 400;
  snapshot.entries[0].operation.amount = 400;
  assert.deepEqual((await readAll(store)).state, { value: 2 });
  assert.equal((await readAll(store)).entries[0].operation.amount, 2);
});

test("pull-only and known-only exchanges skip commits, and invalid cursors cannot write", async () => {
  const store = makeStore();
  let commits = 0;
  const authority = createSyncAuthority({ store: { ...store, compareAndCommit(plan) { commits += 1; return store.compareAndCommit(plan); } }, model, policy: accept });
  const proposed = await proposal(2);
  await authority.synchronize(request(), undefined);
  assert.equal(commits, 0);
  await authority.synchronize(request([proposed]), undefined);
  await authority.synchronize(request([proposed]), undefined);
  assert.equal(commits, 1);
  await assert.rejects(authority.synchronize(request([await proposal(3, 2)], { baseSequence: 9 }), undefined), isCode("invalid-cursor"));
  assert.equal(commits, 1);
});

test("authority enforces configured limits and a bounded conflict retry budget", async () => {
  const store = makeStore();
  let reads = 0;
  const authority = createSyncAuthority({
    store: { ...store, read(query) { reads += 1; return store.read(query); }, async compareAndCommit() { return { status: "conflict" }; } },
    model, policy: accept, maximumCommitAttempts: 2,
    limits: { maximumProposals: 1, maximumEntries: 2 },
  });
  await assert.rejects(authority.synchronize(request([await proposal(1), await proposal(2, 2)], { maximumEntries: 2 }), undefined), isCode("limit-exceeded"));
  assert.equal(reads, 0);
  await assert.rejects(authority.synchronize(request([await proposal(1)], { maximumEntries: 2 }), undefined), isCode("commit-conflict"));
  assert.equal(reads, 2);
  assert.equal((await readAll(store)).revision, 0);
});

test("invalid runtime policy operations and rejections fail before any commit", async () => {
  for (const outcome of [{ status: "accepted", operation: { amount: "bad", previous: 0 } }, { status: "rejected", reason: { message: 4 } }, { status: "unknown" }]) {
    const store = makeStore();
    const authority = createSyncAuthority({ store, model, policy: () => outcome as unknown as PolicyDecision<Operation, Rejection> });
    await assert.rejects(authority.synchronize(request([await proposal(1)]), undefined), isCode("invalid-input"));
    assert.equal((await readAll(store)).revision, 0);
  }
});

test("authority honors explicitly enlarged protocol limits when returning receipts and pages", async () => {
  const store = makeStore();
  const authority = createSyncAuthority({ store, model, policy: accept, limits: { maximumProposals: 300, maximumEntries: 300 } });
  const proposals = await Promise.all(Array.from({ length: 257 }, (_, index) => proposal(1, index + 1)));
  const response = await authority.synchronize(request(proposals, { maximumEntries: 300 }), undefined);
  assert.equal(response.decisions.length, 257);
  assert.equal(response.entries.length, 257);
  assert.equal(response.throughSequence, 257);
});

test("authority permits shorter contiguous pages but rejects a store that cannot make progress", async () => {
  const store = makeStore();
  const writer = createSyncAuthority({ store, model, policy: accept });
  await writer.synchronize(request(await Promise.all([proposal(1, 1), proposal(1, 2)])), undefined);
  const shorter = createSyncAuthority({
    store: { ...store, async read(query) { const snapshot = await store.read(query); return { ...snapshot, entries: snapshot.entries.slice(0, 1) }; } },
    model, policy: accept,
  });
  const response = await shorter.synchronize(request(), undefined);
  assert.equal(response.throughSequence, 1);
  assert.equal(response.headSequence, 2);
  const stuck = createSyncAuthority({
    store: { ...store, async read(query) { return { ...await store.read(query), entries: [] }; } },
    model, policy: accept,
  });
  await assert.rejects(stuck.synchronize(request([await proposal(1, 3)]), undefined), isCode("corrupt-state"));
  assert.equal((await readAll(store)).revision, 1);
});

function nestedNumberCodec(depth: number): Codec<number> {
  return {
    encode(value: number) {
      if (!Number.isFinite(value)) throw new Error("Expected finite number");
      let result: JsonValue = value;
      for (let index = 0; index < depth; index += 1) result = { nested: result };
      return result;
    },
    decode(value: unknown) {
      let result = value;
      for (let index = 0; index < depth; index += 1) result = (result as { nested: unknown }).nested;
      if (!Number.isFinite(result)) throw new Error("Expected nested finite number");
      return result as number;
    },
  };
}

test("deep policy outputs that exceed the full response envelope fail before binding any decisions", async () => {
  const nested = nestedNumberCodec(254);
  const nestedModel = {
    ...model, operation: nested, rejection: nested,
    applyCommitted(state: State, amount: number) { return { value: state.value + amount }; },
    previewOperation(state: State, amount: number) { return { status: "applied" as const, state: { value: state.value + amount } }; },
  };
  for (const status of ["accepted", "rejected"] as const) {
    const store = createMemoryAuthorityStore({ streamId: "counter", initialState: { value: 0 }, operation: nested, rejection: nested });
    let commits = 0;
    const authority = createSyncAuthority({
      store: { ...store, compareAndCommit(plan) { commits += 1; return store.compareAndCommit(plan); } },
      model: nestedModel,
      policy: () => status === "accepted" ? { status, operation: 1 } : { status, reason: 1 },
    });
    const proposed = await proposal(1);
    await assert.rejects(authority.synchronize(request([proposed]), undefined), isCode("limit-exceeded"));
    const snapshot = await readAll(store, [proposed]);
    assert.equal(commits, 0);
    assert.equal(snapshot.revision, 0);
    assert.equal(snapshot.headSequence, 0);
    assert.deepEqual(snapshot.decisions, []);
    assert.deepEqual(snapshot.state, { value: 0 });
  }
});
