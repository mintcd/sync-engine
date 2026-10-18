import test from "node:test";
import assert from "node:assert/strict";
import { encodeSyncResponse, SyncError } from "@mintcd/sync-engine";
import { createSyncAuthority, createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import {
  createMemoryAuthorityStore, createMemoryReplicaStore,
  createMemoryRecordDatabase, createMemoryRecordReplica,
} from "@mintcd/sync-engine/adapters/memory";
import type { Decision, OperationIdentity, PolicyDecision, ProtocolModel, SyncAuthority, SyncRequest, SyncResponse, SynchronizeOptions, EnqueueInput } from "@mintcd/sync-engine";
import type { NoteIntent, NoteOperation, NoteRejection } from "./fixtures/notes.js";
import type { RenameIntent, SetTitleOperation, NoteRejection as RecordNoteRejection } from "./fixtures/record-notes.js";
import { initialState, model, policy, createIntent, createOperation } from "./fixtures/notes.js";
import {
  initialRows, recordModel, recordPolicy, createRecordIntent, createRecordOperation,
} from "./fixtures/record-notes.js";

const isCode = (code: string) => (error: unknown) => error instanceof SyncError && error.code === code;
const largeText = "A canonical response 🦊 ".repeat(100);

interface GuardHarness<Intent, Operation, Rejection> {
  authority: SyncAuthority<Intent, Operation, Rejection>;
  client: {
    enqueue(input: EnqueueInput<Intent>): Promise<OperationIdentity>;
    prepareSyncRequest(): Promise<SyncRequest<Intent>>;
    reconcile(response: SyncResponse<Operation, Rejection>): Promise<unknown>;
  };
  model: ProtocolModel<Intent, Operation, Rejection>;
  intent(title: string): Intent;
  operation(title: string): Operation;
  commits?: () => number;
  snapshot(identities?: readonly OperationIdentity[]): Promise<{ title: string; revision: number }>;
  clientSnapshot(): Promise<{ pendingCount: number; confirmedSequence: number; resolutions: readonly Decision<Operation, Rejection>[]; title: string }>;
}

type GuardPolicy<Operation, Rejection> = () => PolicyDecision<Operation, Rejection>;
type MutableGuardResponse<Operation, Rejection> = Omit<SyncResponse<Operation, Rejection>, "headSequence" | "decisions"> & {
  headSequence: number;
  decisions: Decision<Operation, Rejection>[];
};

async function aggregateHarness(customPolicy?: GuardPolicy<NoteOperation, NoteRejection>): Promise<GuardHarness<NoteIntent, NoteOperation, NoteRejection>> {
  const streamId = "guarded-notes";
  const clientId = "client";
  const store = createMemoryAuthorityStore({ streamId, initialState, operation: model.operation, rejection: model.rejection });
  let commits = 0;
  const authority = createSyncAuthority({
    store: { ...store, compareAndCommit(plan) { commits += 1; return store.compareAndCommit(plan); } },
    model, policy: customPolicy ?? policy,
  });
  const client = createMemoryReplicaStore({ streamId, clientId, initialState, model });
  return {
    authority, client, model,
    intent: (title: string) => createIntent("Untitled", title),
    operation: createOperation,
    commits: () => commits,
    async snapshot(identities: readonly OperationIdentity[] = []) {
      const value = await store.read({ baseSequence: 0, maximumEntries: 100, identities });
      return { ...value, title: value.state.title };
    },
    async clientSnapshot() {
      const value = await client.read();
      return { pendingCount: value.outbox.length, confirmedSequence: value.confirmedSequence,
        resolutions: value.resolutions, title: value.visibleState.title };
    },
  };
}

async function recordHarness(customPolicy?: GuardPolicy<SetTitleOperation, RecordNoteRejection>): Promise<GuardHarness<RenameIntent, SetTitleOperation, RecordNoteRejection>> {
  const streamId = "guarded-notes";
  const clientId = "client";
  const database = createMemoryRecordDatabase({ streamId, schema: recordModel.schema, initialRows });
  const authority = createRecordSyncAuthority({ database, model: recordModel, policy: customPolicy ?? recordPolicy });
  const client = await createMemoryRecordReplica({ streamId, clientId, model: recordModel, initialRows });
  return {
    authority, client, model: recordModel,
    intent: (title: string) => createRecordIntent("Untitled", title),
    operation: createRecordOperation,
    async snapshot() {
      const result = await database.transaction("readonly", async tx => ({
        title: (await tx.get("confirmed", "notes", ["note-1"]))!.title,
        metadata: await tx.getInternal("meta", ["authority"]),
        entries: await tx.scanInternal("canonical", { limit: 100 }),
        decisions: await tx.scanInternal("decisions", { limit: 100 }),
        identities: await tx.scanInternal("identities", { limit: 100 }),
        positions: await tx.scanInternal("positions", { limit: 100 }),
        accepted: await tx.scanInternal("accepted", { limit: 100 }),
      }));
      return { ...result.value, revision: result.revision };
    },
    async clientSnapshot() {
      const { row, status } = await client.get("notes", ["note-1"]);
      return { pendingCount: status.pendingCount, confirmedSequence: status.confirmedSequence,
        resolutions: (await client.readResolutions()).decisions, title: row!.title };
    },
  };
}

function registerGuardTests<Intent, Operation extends { title: string }, Rejection>(
  kind: string,
  harness: (policy?: GuardPolicy<Operation, Rejection>) => Promise<GuardHarness<Intent, Operation, Rejection>>,
  operation: (title: string) => Operation,
  rejection: (message: string) => Rejection,
) {
  for (const outcome of ["accepted", "rejected"]) {
    test(`${kind} response guard aborts oversized ${outcome} transformations and all identity bindings`, async () => {
      const env = await harness(() => outcome === "accepted"
        ? { status: "accepted", operation: operation(largeText) }
        : { status: "rejected", reason: rejection(largeText) });
      const identity = await env.client.enqueue({ operationId: "guarded-edit", intent: env.intent(" Local ") });
      const request = await env.client.prepareSyncRequest();
      const before = await env.snapshot([identity]);
      const localBefore = await env.clientSnapshot();
      let calls = 0;
      await assert.rejects(env.authority.synchronize(request, undefined, {
        validateResponse(response) {
          calls += 1;
          assert.equal(response.decisions[0].status, outcome);
          assert.ok(new TextEncoder().encode(encodeSyncResponse(response, env.model)).byteLength > 1_024);
          throw new SyncError("limit-exceeded", "The encoded response exceeds its byte limit.");
        },
      }), isCode("limit-exceeded"));
      assert.equal(calls, 1);
      assert.deepEqual(await env.snapshot([identity]), before);
      assert.deepEqual(await env.clientSnapshot(), localBefore);
      assert.deepEqual(await env.client.prepareSyncRequest(), request);
      if (env.commits) assert.equal(env.commits(), 0);

      // The failed plan retained neither the operation ID nor the client position.
      const response = await env.authority.synchronize(request, undefined);
      assert.equal(response.decisions[0].status, outcome);
      await env.client.reconcile(response);
      assert.equal((await env.clientSnapshot()).pendingCount, 0);
      assert.equal((await env.clientSnapshot()).resolutions.length, 1);
    });
  }

  test(`${kind} response guard is isolated from the reply and retained canonical values`, async () => {
    const env = await harness();
    const identity = await env.client.enqueue({ operationId: "edit", intent: env.intent("  Canonical  ") });
    const request = await env.client.prepareSyncRequest();
    let observed: SyncResponse<Operation, Rejection> | undefined;
    const response = await env.authority.synchronize(request, undefined, {
      validateResponse(value) {
        observed = structuredClone(value);
        // Deliberately violate readonly API types to exercise defensive isolation.
        const mutable = value as MutableGuardResponse<Operation, Rejection>;
        mutable.headSequence = 999;
        mutable.entries[0].operation.title = "Mutated entry";
        const decision = mutable.decisions[0];
        assert.ok(decision.status === "accepted");
        decision.operation.title = "Mutated receipt";
        mutable.decisions.length = 0;
      },
    });
    assert.deepEqual(response, observed);
    assert.equal(response.entries[0].operation.title, "Canonical");
    assert.ok(response.decisions[0].status === "accepted");
    assert.equal(response.decisions[0].operation.title, "Canonical");
    assert.equal((await env.snapshot([identity])).title, "Canonical");
    assert.deepEqual(await env.authority.synchronize(request, undefined), response);
  });

  test(`${kind} response guard runs for known-only and pull-only responses without new writes`, async () => {
    const env = await harness();
    const identity = await env.client.enqueue({ operationId: "edit", intent: env.intent("Canonical") });
    const request = await env.client.prepareSyncRequest();
    const first = await env.authority.synchronize(request, undefined);
    const before = await env.snapshot([identity]);
    const marker = new Error("Guard refused this response");
    for (const input of [request, { ...request, proposals: [] }]) {
      let observed: SyncResponse<Operation, Rejection> | undefined;
      await assert.rejects(env.authority.synchronize(input, undefined, {
        validateResponse(response) { observed = response; throw marker; },
      }), error => error === marker);
      assert.ok(observed);
      assert.equal(observed.headSequence, 1);
      assert.equal(observed.entries[0].operation.title, "Canonical");
      assert.equal(observed.decisions.length, input.proposals.length);
      assert.deepEqual(await env.snapshot([identity]), before);
    }
    assert.deepEqual(await env.authority.synchronize(request, undefined), first);
  });

  test(`${kind} asynchronous response guards fail explicitly and observe rejected promises`, async () => {
    for (const validateResponse of [
      async () => undefined,
      async () => { throw new Error("Asynchronous guards are unsupported"); },
      () => ({ then(_resolve: unknown, reject: (reason: Error) => void) { reject(new Error("Custom thenable rejected")); } }),
    ]) {
      const env = await harness();
      const identity = await env.client.enqueue({ operationId: "edit", intent: env.intent("Canonical") });
      const request = await env.client.prepareSyncRequest();
      const before = await env.snapshot([identity]);
      await assert.rejects(env.authority.synchronize(request, undefined, { validateResponse }), isCode("invalid-input"));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(await env.snapshot([identity]), before);
      assert.equal((await env.clientSnapshot()).pendingCount, 1);
      if (env.commits) assert.equal(env.commits(), 0);
    }
  });

  test(`${kind} invalid response guards fail before a storage decision`, async () => {
    const env = await harness();
    const identity = await env.client.enqueue({ operationId: "edit", intent: env.intent("Canonical") });
    const before = await env.snapshot([identity]);
    await assert.rejects(env.authority.synchronize(await env.client.prepareSyncRequest(), undefined,
      { validateResponse: true as unknown as NonNullable<SynchronizeOptions<Operation, Rejection>["validateResponse"]> }), isCode("invalid-input"));
    assert.deepEqual(await env.snapshot([identity]), before);
  });

  test(`${kind} a refused first pull does not bind or revise empty authority storage`, async () => {
    const env = await harness();
    const before = await env.snapshot();
    await assert.rejects(env.authority.synchronize(await env.client.prepareSyncRequest(), undefined, {
      validateResponse(response) {
        assert.deepEqual(response.entries, []);
        assert.deepEqual(response.decisions, []);
        throw new SyncError("limit-exceeded", "Even this empty response is refused.");
      },
    }), isCode("limit-exceeded"));
    assert.deepEqual(await env.snapshot(), before);
    if (env.commits) assert.equal(env.commits(), 0);
  });
}

registerGuardTests("aggregate", aggregateHarness, createOperation, message => ({ code: "empty-title" as const, message }));
registerGuardTests("record", recordHarness, createRecordOperation, message => ({ code: "empty-title" as const, message }));

test("aggregate response guard is repeated before each CAS attempt and validates the actual returned page", async () => {
  const streamId = "guard-retry";
  const store = createMemoryAuthorityStore({ streamId, initialState, operation: model.operation, rejection: model.rejection });
  let reads = 0;
  let attempts = 0;
  let guards = 0;
  const authority = createSyncAuthority({
    store: {
      ...store,
      read(query) { reads += 1; return store.read(query); },
      compareAndCommit(plan) {
        attempts += 1;
        assert.equal(guards, attempts);
        return attempts === 1 ? Promise.resolve({ status: "conflict" }) : store.compareAndCommit(plan);
      },
    },
    model, policy,
  });
  const client = createMemoryReplicaStore({ streamId, clientId: "client", initialState, model });
  await client.enqueue({ operationId: "edit", intent: createIntent("Untitled", "Canonical") });
  let checked: SyncResponse<NoteOperation, NoteRejection> | undefined;
  const response = await authority.synchronize(await client.prepareSyncRequest(), undefined, {
    validateResponse(value) { guards += 1; checked = value; },
  });
  assert.equal(guards, 2);
  assert.equal(attempts, 2);
  assert.equal(reads, 2);
  assert.deepEqual(response, checked);
});

test("aggregate precommit response stays contiguous when a retained page is shorter than the requested limit", async () => {
  const streamId = "short-guarded-page";
  const store = createMemoryAuthorityStore({ streamId, initialState, operation: model.operation, rejection: model.rejection });
  const writer = createSyncAuthority({ store, model, policy });
  const first = createMemoryReplicaStore({ streamId, clientId: "first", initialState, model });
  await first.enqueue({ operationId: "one", intent: createIntent("Untitled", "One") });
  await first.reconcile(await writer.synchronize(await first.prepareSyncRequest(), undefined));
  await first.enqueue({ operationId: "two", intent: createIntent("One", "Two") });
  await first.reconcile(await writer.synchronize(await first.prepareSyncRequest(), undefined));
  const second = createMemoryReplicaStore({ streamId, clientId: "second", initialState, model });
  await second.enqueue({ operationId: "three", intent: createIntent("Two", "Three") });
  const authority = createSyncAuthority({
    store: { ...store, async read(query) { const value = await store.read(query); return { ...value, entries: value.entries.slice(0, 1) }; } },
    model, policy,
  });
  let checked: SyncResponse<NoteOperation, NoteRejection> | undefined;
  const response = await authority.synchronize(await second.prepareSyncRequest(), undefined, {
    validateResponse(value) { checked = value; },
  });
  assert.deepEqual(response, checked);
  assert.equal(response.headSequence, 3);
  assert.equal(response.throughSequence, 1);
  assert.deepEqual(response.entries.map(entry => entry.sequence), [1]);
  assert.ok(response.decisions[0].status === "accepted");
  assert.equal(response.decisions[0].sequence, 3);
  assert.equal((await store.read({ baseSequence: 0, maximumEntries: 100, identities: [] })).state.title, "Three");
});
