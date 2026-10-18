import type { Codec, DomainModel, OperationIdentity, CommittedOperation, AcceptedDecision, RejectedDecision, Decision, SyncResponse, ReplicaState, JsonValue } from "@mintcd/sync-engine";

type State = { items: string[] };
type Operation = { value: string; requires?: string };
type Model = DomainModel<State, Operation, Operation, string>;
type Replica = ReplicaState<State, Operation, Operation, string>;

import test from "node:test";
import assert from "node:assert/strict";
import {
  acknowledgeResolutions, createIntentHash, createReplicaState, enqueueReplicaOperation,
  prepareSyncRequest, reconcileSyncResponse,
} from "@mintcd/sync-engine";
import { createMemoryReplicaStore } from "@mintcd/sync-engine/adapters/memory";

const operationCodec: Codec<Operation> = {
  encode: value => structuredClone(value),
  decode(value) {
    assert.equal(typeof value, "object");
    assert.notEqual(value, null);
    assert.ok(value !== null && typeof value === "object" && "value" in value);
    assert.equal(typeof value.value, "string");
    return structuredClone(value) as Operation;
  },
};
const model: Model = {
  contractVersion: "append-v1",
  intent: operationCodec,
  operation: operationCodec,
  rejection: { encode: value => value, decode: value => { assert.ok(typeof value === "string"); return value; } },
  applyCommitted(state, operation) {
    if (operation.requires && !state.items.includes(operation.requires)) throw new Error("Canonical prerequisite missing.");
    return { items: [...state.items, operation.value] };
  },
  previewIntent(state, intent) { return this.previewOperation(state, intent); },
  previewOperation(state, operation) {
    if (operation.value === "throw") throw new Error("Cannot preview yet.");
    if (operation.requires && !state.items.includes(operation.requires)) {
      return { status: "unavailable", reason: "Prerequisite missing." };
    }
    return { status: "applied", state: { items: [...state.items, operation.value] } };
  },
};
const hash = "sha256:" + "a".repeat(64);
const identity = (operationId: string, clientSequence = 1, clientId = "remote") => ({ operationId, clientId, clientSequence, intentHash: hash });
const entry = (operationId: string, sequence: number, value: string, clientSequence = sequence, clientId = "remote") => ({
  ...identity(operationId, clientSequence, clientId), sequence, operation: { value },
});
const accepted = (committed: CommittedOperation<Operation>): AcceptedDecision<Operation> => ({ ...committed, status: "accepted" });
const rejected = (proposal: OperationIdentity, reason = "Conflict."): RejectedDecision<string> => ({
  operationId: proposal.operationId, clientId: proposal.clientId, clientSequence: proposal.clientSequence,
  intentHash: proposal.intentHash, status: "rejected", reason,
});
function response(entries: readonly CommittedOperation<Operation>[] = [], decisions: readonly Decision<Operation, string>[] = [], base = 0, head = base + entries.length): SyncResponse<Operation, string> {
  return { protocolVersion: 1, contractVersion: model.contractVersion, streamId: "stream",
    requestedBaseSequence: base, throughSequence: base + entries.length, headSequence: head, entries, decisions };
}
function initial(customModel = model) {
  return createReplicaState({ streamId: "stream", clientId: "local", initialState: { items: [] }, model: customModel });
}
function enqueue(state: Replica, operationId: string, value: string, extra: Partial<Operation> = {}, customModel = model) {
  return enqueueReplicaOperation(state, { operationId, intentHash: hash, intent: { value, ...extra } }, customModel);
}
function localEntry(state: Replica, operationId: string, sequence: number, value: string) {
  const proposal = state.outbox.find(item => item.proposal.operationId === operationId)!.proposal;
  const { intent, ...binding } = proposal;
  return { ...binding, sequence, operation: { value } };
}
const hasCode = (code: string) => (error: unknown) => error instanceof Error && "code" in error && error.code === code;

test("replica snapshots, enqueue, and request preparation isolate caller values", () => {
  const seed: State = { items: [] };
  const empty = createReplicaState({ streamId: "stream", clientId: "local", initialState: seed, model });
  seed.items.push("external");
  const intent = { value: "first" };
  const state = enqueueReplicaOperation(empty, { operationId: "first", intentHash: hash, intent }, model);
  intent.value = "changed";
  assert.deepEqual(empty.visibleState.items, []);
  assert.deepEqual(state.confirmedState.items, []);
  assert.deepEqual(state.visibleState.items, ["first"]);
  assert.equal(state.outbox[0].proposal.clientSequence, 1);
  assert.equal(state.nextClientSequence, 2);
  const request = prepareSyncRequest(state);
  request.proposals[0].intent.value = "mutated request";
  assert.equal(state.outbox[0].proposal.intent.value, "first");
  assert.equal(prepareSyncRequest(state, { maximumProposals: 0 }).proposals.length, 0);
  assert.throws(() => prepareSyncRequest(state, { maximumEntries: 0 }), hasCode("invalid-input"));
  assert.throws(() => prepareSyncRequest(state, { maximumProposals: 65 }), hasCode("limit-exceeded"));
});

test("accepted receipts beyond a page preview transformed operations until canonical confirmation", () => {
  let state = enqueue(initial(), "local-edit", "original");
  const local = localEntry(state, "local-edit", 3, "MERGED");
  state = reconcileSyncResponse(state, response([entry("remote-1", 1, "one")], [accepted(local)], 0, 3), model);
  assert.equal(state.confirmedSequence, 1);
  assert.equal(state.headSequence, 3);
  assert.deepEqual(state.visibleState.items, ["one", "MERGED"]);
  assert.equal(state.outbox[0].decision!.sequence, 3);
  assert.deepEqual(prepareSyncRequest(state).proposals, []);
  assert.equal(state.resolutions.length, 1);
  state = acknowledgeResolutions(state, ["local-edit"]);
  state = reconcileSyncResponse(state, response([entry("remote-2", 2, "two"), local], [], 1, 3), model);
  assert.deepEqual(state.confirmedState.items, ["one", "two", "MERGED"]);
  assert.deepEqual(state.visibleState, state.confirmedState);
  assert.equal(state.outbox.length, 0);
  assert.equal(state.resolutions.length, 0);
  assert.equal(state.decisions.find(item => item.operationId === "local-edit")!.status, "accepted");
});

test("a rejection removes only resolved work and replays all remaining pending intents", () => {
  let state = enqueue(initial(), "rejected", "first");
  state = enqueue(state, "dependent", "second", { requires: "first" });
  state = enqueue(state, "independent", "third");
  assert.deepEqual(state.visibleState.items, ["first", "second", "third"]);
  state = reconcileSyncResponse(state, response([], [rejected(state.outbox[0].proposal)]), model);
  assert.deepEqual(state.visibleState.items, ["third"]);
  assert.deepEqual(state.outbox.map(item => item.proposal.operationId), ["dependent", "independent"]);
  assert.deepEqual(state.previews, [
    { operationId: "dependent", status: "unavailable", reason: "Prerequisite missing." },
    { operationId: "independent", status: "applied" },
  ]);
  assert.equal(state.resolutions[0].status, "rejected");
  assert.equal(prepareSyncRequest(state).proposals.length, 2);
});

test("unavailable or throwing previews retain pending work and never block canonical progress", () => {
  let state = enqueue(initial(), "throwing", "throw");
  state = enqueue(state, "dependent", "future", { requires: "prerequisite" });
  assert.deepEqual(state.previews.map(item => item.status), ["unavailable", "unavailable"]);
  state = reconcileSyncResponse(state, response([entry("canonical", 1, "prerequisite")]), model);
  assert.equal(state.confirmedSequence, 1);
  assert.deepEqual(state.visibleState.items, ["prerequisite", "future"]);
  assert.deepEqual(state.outbox.map(item => item.proposal.operationId), ["throwing", "dependent"]);
});

test("an accepted operation missing a canonical prerequisite remains durable with unavailable preview", () => {
  let state = enqueue(initial(), "dependent", "optimistic");
  const local = { ...localEntry(state, "dependent", 3, "final"), operation: { value: "final", requires: "prerequisite" } };
  state = reconcileSyncResponse(state, response([entry("first", 1, "one")], [accepted(local)], 0, 3), model);
  assert.deepEqual(state.visibleState.items, ["one"]);
  assert.equal(state.outbox[0].decision!.status, "accepted");
  assert.equal(state.previews[0].status, "unavailable");
  assert.equal(state.resolutions[0].status, "accepted");
  state = reconcileSyncResponse(state, response([entry("prerequisite", 2, "prerequisite"), local], [], 1, 3), model);
  assert.deepEqual(state.visibleState.items, ["one", "prerequisite", "final"]);
  assert.equal(state.outbox.length, 0);
});

test("canonical entries recover a lost acceptance response and acknowledgements survive duplicate pages", () => {
  let state = enqueue(initial(), "lost-receipt", "optimistic");
  const local = localEntry(state, "lost-receipt", 1, "canonical");
  const page = response([local]);
  state = reconcileSyncResponse(state, page, model);
  assert.equal(state.outbox.length, 0);
  assert.equal(state.resolutions[0].status, "accepted");
  state = acknowledgeResolutions(state, ["lost-receipt"]);
  assert.equal(state.entries.length, 1);
  assert.equal(state.decisions.length, 1);
  state = reconcileSyncResponse(state, page, model);
  state = reconcileSyncResponse(state, response([], [accepted(local)], 0, 1), model);
  assert.equal(state.resolutions.length, 0);
  assert.deepEqual(state.visibleState.items, ["canonical"]);
  assert.throws(() => reconcileSyncResponse(state, response([{ ...local, operation: { value: "divergent" } }]), model), hasCode("divergence"));
  assert.throws(() => reconcileSyncResponse(state, response([], [rejected(local)], 0, 1), model), hasCode("divergence"));
});

test("rejection identity and reason bindings persist after acknowledgement", () => {
  let state = enqueue(initial(), "rejected", "pending");
  const proposal = state.outbox[0].proposal;
  const decision = rejected(proposal);
  state = reconcileSyncResponse(state, response([], [decision]), model);
  state = acknowledgeResolutions(state, [proposal.operationId]);
  state = reconcileSyncResponse(state, response([], [decision]), model);
  assert.equal(state.resolutions.length, 0);
  assert.throws(() => reconcileSyncResponse(state, response([], [{ ...decision, reason: "Different." }]), model), hasCode("divergence"));
  assert.throws(() => reconcileSyncResponse(state, response([], [{ ...decision, intentHash: "sha256:" + "b".repeat(64) }]), model), hasCode("identity-conflict"));
  assert.throws(() => enqueue(state, "rejected", "same ID"), hasCode("identity-conflict"));
});

test("delayed overlapping pages preserve the confirmed cursor, state, head and notices", () => {
  const first = entry("first", 1, "one");
  const second = entry("second", 2, "two");
  let state = reconcileSyncResponse(initial(), response([first, second], [], 0, 5), model);
  state = reconcileSyncResponse(state, response([first], [], 0, 1), model);
  assert.equal(state.confirmedSequence, 2);
  assert.equal(state.headSequence, 5);
  assert.deepEqual(state.visibleState.items, ["one", "two"]);
  state = reconcileSyncResponse(state, response([second, entry("third", 3, "three")], [], 1, 3), model);
  assert.equal(state.confirmedSequence, 3);
  assert.deepEqual(state.visibleState.items, ["one", "two", "three"]);
  assert.throws(() => reconcileSyncResponse(state, response([], [], 4, 4), model), hasCode("invalid-cursor"));
});

test("responses validate stream, contract, contiguous pages and typed payload codecs", () => {
  const state = initial();
  assert.throws(() => reconcileSyncResponse(state, { ...response(), streamId: "another" }, model), hasCode("stream-mismatch"));
  assert.throws(() => reconcileSyncResponse(state, { ...response(), contractVersion: "another" }, model), hasCode("contract-mismatch"));
  assert.throws(() => reconcileSyncResponse(state, { ...response(), protocolVersion: 2 as 1 }, model), hasCode("unsupported-version"));
  assert.throws(() => reconcileSyncResponse(state, response([entry("skip", 2, "two")]), model), hasCode("invalid-cursor"));
  assert.throws(() => reconcileSyncResponse(state, response([{ ...entry("bad", 1, "bad"), operation: { value: 10 as unknown as string } }]), model), hasCode("invalid-input"));
  assert.throws(() => reconcileSyncResponse(state, { ...response(), headSequence: Number.MAX_SAFE_INTEGER + 1 }, model), hasCode("invalid-input"));
  assert.throws(() => reconcileSyncResponse(state, { ...response(), throughSequence: 1, headSequence: 1 }, model), hasCode("invalid-cursor"));
  assert.throws(() => reconcileSyncResponse(state, { ...response(), [Symbol("extra")]: true }, model), hasCode("invalid-input"));
  const accessor = { ...response() };
  Object.defineProperty(accessor, "streamId", { enumerable: true, get: () => "stream" });
  assert.throws(() => reconcileSyncResponse(state, accessor, model), hasCode("invalid-input"));
});

test("own resolutions require the full outbox identity, including client position", () => {
  const state = enqueue(initial(), "ours", "pending");
  const local = localEntry(state, "ours", 1, "accepted");
  assert.throws(() => reconcileSyncResponse(state, response([], [accepted({ ...local, clientId: "impostor" })], 0, 1), model), hasCode("identity-conflict"));
  assert.throws(() => reconcileSyncResponse(state, response([], [accepted({ ...local, operationId: "different" })], 0, 1), model), hasCode("identity-conflict"));
  const unrelated = accepted(entry("unrelated", 1, "foreign"));
  const reconciled = reconcileSyncResponse(state, response([], [unrelated], 0, 1), model);
  assert.equal(reconciled.resolutions.length, 0);
  assert.equal(reconciled.outbox[0].proposal.operationId, "ours");
});

test("cross-array contradictions cannot bind one canonical position to different decisions", () => {
  const first = entry("first", 1, "one");
  const state = initial();
  assert.throws(() => reconcileSyncResponse(state, response([first], [rejected(first)]), model), hasCode("divergence"));
  assert.throws(() => reconcileSyncResponse(state, response([first], [accepted({ ...first, operation: { value: "other" } })]), model), hasCode("divergence"));
  assert.throws(() => reconcileSyncResponse(state, response([first], [accepted(entry("different", 1, "other", 1, "another-client"))]), model), hasCode("identity-conflict"));
  assert.throws(() => reconcileSyncResponse(state, response([first], [accepted({ ...first, sequence: 2 })], 0, 2), model), hasCode("divergence"));
  assert.throws(() => reconcileSyncResponse(state, response([first], [accepted({ ...first, clientId: "different" })]), model), hasCode("identity-conflict"));
});

test("enqueue rejects reused operation IDs, reused client positions and unsafe sequence allocation", () => {
  const state = enqueue(initial(), "first", "one");
  assert.throws(() => enqueue(state, "first", "one"), hasCode("identity-conflict"));
  assert.throws(() => enqueue({ ...state, nextClientSequence: 1 }, "second", "two"), hasCode("identity-conflict"));
  assert.throws(() => enqueue({ ...initial(), nextClientSequence: Number.MAX_SAFE_INTEGER }, "last", "last"), hasCode("invalid-input"));
});

test("misbehaving previews and reducers cannot mutate prior snapshots or incoming pages", () => {
  const mutatingModel: Model = {
    ...model,
    previewIntent(state, intent) {
      state.items.push("leak");
      intent.value = "leak";
      return { status: "unavailable", reason: "No preview." };
    },
    applyCommitted(state, operation) {
      state.items.push(operation.value);
      operation.value = "leak";
      return state;
    },
  };
  const empty = initial(mutatingModel);
  const queued = enqueue(empty, "pending", "original", {}, mutatingModel);
  assert.deepEqual(empty.visibleState.items, []);
  assert.deepEqual(queued.visibleState.items, []);
  assert.equal(queued.outbox[0].proposal.intent.value, "original");
  const page = response([entry("remote", 1, "canonical")]);
  const next = reconcileSyncResponse(queued, page, mutatingModel);
  assert.deepEqual(queued.confirmedState.items, []);
  assert.equal(page.entries[0].operation.value, "canonical");
  assert.equal(next.entries[0].operation.value, "canonical");
  assert.deepEqual(next.confirmedState.items, ["canonical"]);
});

test("memory enqueue hashing and reconciliation interleave without losing either local or remote work", async () => {
  const store = createMemoryReplicaStore({ streamId: "stream", clientId: "local", initialState: { items: [] }, model });
  const input = { operationId: "first", intent: { value: "first" } };
  const first = store.enqueue(input);
  input.intent.value = "changed after enqueue";
  const second = store.enqueue({ operationId: "second", intent: { value: "second" } });
  await store.reconcile(response([entry("remote", 1, "remote")]));
  const receipts = await Promise.all([first, second]);
  assert.deepEqual(receipts.map(receipt => receipt.clientSequence).sort(), [1, 2]);
  const state = await store.read();
  assert.equal(state.confirmedSequence, 1);
  assert.deepEqual(new Set(state.visibleState.items), new Set(["remote", "first", "second"]));
  assert.equal(state.outbox.length, 2);
  for (const outbox of state.outbox) {
    assert.equal(outbox.proposal.intentHash, await createIntentHash(model.intent.encode(outbox.proposal.intent)));
  }
  state.visibleState.items.push("external");
  state.outbox[0].proposal.intent.value = "external";
  assert.equal((await store.read()).visibleState.items.includes("external"), false);
  assert.equal((await store.read()).outbox.some(item => item.proposal.intent.value === "external"), false);
});

test("memory snapshots, requests, returned reconciliation and resolution arrays remain isolated", async () => {
  const store = createMemoryReplicaStore({ streamId: "stream", clientId: "local", initialState: { items: [] }, model });
  await store.enqueue({ operationId: "local", intent: { value: "local" } });
  const request = await store.prepareSyncRequest();
  request.proposals[0].intent.value = "external";
  const state = await store.read();
  assert.equal(state.outbox[0].proposal.intent.value, "local");
  const local = localEntry(state, "local", 1, "accepted");
  const reconciled = await store.reconcile(response([local], [accepted(local)]));
  reconciled.confirmedState.items.push("external");
  const resolutions = await store.readResolutions();
  assert.ok(resolutions[0].status === "accepted");
  resolutions[0].operation.value = "external";
  assert.deepEqual((await store.read()).confirmedState.items, ["accepted"]);
  const retained = (await store.readResolutions())[0];
  assert.ok(retained.status === "accepted");
  assert.equal(retained.operation.value, "accepted");
  await store.acknowledgeResolutions(["local"]);
  await store.reconcile(response([local], [accepted(local)]));
  assert.deepEqual(await store.readResolutions(), []);
});

test("memory stores apply configured limits to preparation and incoming typed responses", async () => {
  const store = createMemoryReplicaStore({ streamId: "stream", clientId: "local", initialState: { items: [] }, model,
    limits: { maximumProposals: 2, maximumEntries: 1 } });
  for (let index = 0; index < 3; index++) await store.enqueue({ operationId: `local-${index}`, intent: { value: `${index}` } });
  assert.equal((await store.prepareSyncRequest()).proposals.length, 2);
  await assert.rejects(store.prepareSyncRequest({ maximumProposals: 3 }), hasCode("limit-exceeded"));
  await assert.rejects(store.reconcile(response([entry("one", 1, "one"), entry("two", 2, "two")])), hasCode("limit-exceeded"));
  assert.equal((await store.read()).confirmedSequence, 0);
  const large = createMemoryReplicaStore({ streamId: "stream", clientId: "local", initialState: { items: [] }, model,
    limits: { maximumEntries: 257 } });
  const entries = Array.from({ length: 257 }, (_, index) => entry(`large-${index}`, index + 1, `${index}`));
  assert.equal((await large.reconcile(response(entries))).confirmedSequence, 257);
});

test("memory stores normalize codec values before fingerprinting and reject invalid payloads atomically", async () => {
  const normalizedModel: Model = { ...model, intent: {
    encode: value => ({ value: value.value }),
    decode: value => {
      assert.ok(value !== null && typeof value === "object" && "value" in value && typeof value.value === "string");
      return { value: value.value.trim() };
    },
  } };
  const store = createMemoryReplicaStore({ streamId: "stream", clientId: "local", initialState: { items: [] }, model: normalizedModel });
  const receipt = await store.enqueue({ operationId: "normalized", intent: { value: " padded " } });
  assert.equal(receipt.intentHash, await createIntentHash({ value: "padded" }));
  assert.equal((await store.read()).outbox[0].proposal.intent.value, "padded");
  await assert.rejects(store.enqueue({ operationId: "invalid", intent: { value: 42 as unknown as string } }), hasCode("invalid-input"));
  assert.equal((await store.read()).outbox.length, 1);
});

test("closing a memory replica prevents an awaiting enqueue from committing", async () => {
  const store = createMemoryReplicaStore({ streamId: "stream", clientId: "local", initialState: { items: [] }, model });
  const pending = store.enqueue({ operationId: "pending", intent: { value: "pending" } });
  await store.close();
  await assert.rejects(pending, hasCode("closed"));
  await assert.rejects(store.read(), hasCode("closed"));
  await assert.rejects(store.prepareSyncRequest(), hasCode("closed"));
  await assert.rejects(store.reconcile(response()), hasCode("closed"));
  await assert.rejects(store.readResolutions(), hasCode("closed"));
  await assert.rejects(store.acknowledgeResolutions([]), hasCode("closed"));
  await store.close();
});

test("memory enqueue rejects payloads that fit hashing bounds but cannot fit a request wrapper", async () => {
  const store = createMemoryReplicaStore({ streamId: "stream", clientId: "local", initialState: { items: [] }, model,
    limits: { maximumProposals: 1 } });
  await store.enqueue({ operationId: "older", intent: { value: "older" } });
  let nested: JsonValue = null;
  for (let index = 0; index < 255; index++) nested = { nested };
  const intent = { value: "too deep in a request", nested };
  await createIntentHash(intent); // The standalone intent is valid, but the request adds nesting.
  await assert.rejects(store.enqueue({ operationId: "unsendable", intent }), hasCode("limit-exceeded"));
  const state = await store.read();
  assert.equal(state.outbox.length, 1);
  assert.equal(state.nextClientSequence, 2);
});
