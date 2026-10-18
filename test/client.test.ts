import type { CreateSyncEngineOptions, SyncEnginePhase } from "@mintcd/sync-engine/client";
import type { SyncRequest, SyncTransport } from "@mintcd/sync-engine";
import type { RecordReplicaStatus } from "@mintcd/sync-engine/records";
import type { RenameIntent, SetTitleOperation, NoteRejection } from "./fixtures/record-notes.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createSyncEngine, SyncTransportError } from "@mintcd/sync-engine/client";
import { SyncError } from "@mintcd/sync-engine";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { openRecordReplica } from "@mintcd/sync-engine/records";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { schema, initialRows, recordModel, recordPolicy, createRecordIntent } from "./fixtures/record-notes.js";

const hasCode = (code: string) => (error: unknown) => error instanceof Error && "code" in error && error.code === code;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<Value = void>() {
  let resolve!: (value: Value | PromiseLike<Value>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function until(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 1)); }
  throw new Error("Condition did not become true.");
}
async function fixture(overrides: Partial<CreateSyncEngineOptions<typeof schema, RenameIntent, SetTitleOperation, NoteRejection>> = {}) {
  const database = createMemoryRecordDatabase({ streamId: "stream", schema, initialRows });
  const authorityDatabase = createMemoryRecordDatabase({ streamId: "stream", schema, initialRows });
  const replica = await openRecordReplica({ database, clientId: "client", model: recordModel });
  const authority = createRecordSyncAuthority({ database: authorityDatabase, model: recordModel, policy: recordPolicy });
  const sent: SyncRequest<RenameIntent>[] = [];
  const transport: SyncTransport<RenameIntent, SetTitleOperation, NoteRejection> = { async exchange(request) { sent.push(structuredClone(request)); return authority.synchronize(request, undefined); } };
  const engine = await createSyncEngine({ replica, transport, syncOptions: { retry: { initialDelayMs: 0, maximumDelayMs: 0, jitterRatio: 0 } }, ...overrides });
  return { engine, replica, database, authority, sent, transport };
}
const edit = (base: string, title: string) => createRecordIntent(base, title);

test("client mutation persists before automatic sending and returns a local receipt", async () => {
  const durable = deferred();
  const observed = deferred();
  const base = await fixture();
  const engine = await createSyncEngine({ replica: { ...base.replica, async enqueue(input) { observed.resolve(); await durable.promise; return base.replica.enqueue(input); } },
    transport: base.transport, autoSync: true });
  await until(() => base.sent.length === 1); // Initial pull.
  await until(() => engine.getSnapshot().phase === "idle");
  const mutation = engine.mutate(edit("Untitled", "  Saved  "), { operationId: "save" });
  await observed.promise;
  assert.equal(base.sent.length, 1);
  durable.resolve();
  const receipt = await mutation;
  assert.equal(receipt.operationId, "save");
  await until(() => engine.getSnapshot().replica.pendingCount === 0 && base.sent.length === 2);
  assert.equal((await engine.get("notes", ["note-1"])).row?.title, "Saved");
  assert.equal((await engine.readResolutions()).decisions[0].status, "accepted");
  await engine.acknowledgeResolutions(["save"]);
  assert.equal((await engine.status()).replica.resolutionCount, 0);
  await engine.close();
});

test("client never sends a mutation whose local transaction failed", async () => {
  const base = await fixture();
  const engine = await createSyncEngine({ replica: { ...base.replica, enqueue: async () => { throw new Error("disk unavailable"); } }, transport: base.transport, autoSync: false });
  await assert.rejects(engine.mutate(edit("Untitled", "Draft")), /disk unavailable/);
  assert.equal(engine.getSnapshot().phase, "error");
  assert.equal(base.sent.length, 0);
  assert.equal((await base.replica.status()).pendingCount, 0);
  await engine.close();
});

test("client retries a lost committed response with the exact durable proposal", async () => {
  const base = await fixture();
  let attempts = 0;
  const requests: SyncRequest<RenameIntent>[] = [];
  const engine = await createSyncEngine({ replica: base.replica, syncOptions: { retry: { initialDelayMs: 0, maximumDelayMs: 0, jitterRatio: 0 } },
    transport: { async exchange(request) {
      requests.push(structuredClone(request));
      const response = await base.authority.synchronize(request, undefined);
      if (++attempts === 1) throw new SyncTransportError("network", "Response lost after commit");
      return response;
    } } });
  await engine.mutate(edit("Untitled", "Saved"), { operationId: "save" });
  const result = await engine.sync();
  assert.equal(result.reason, "settled");
  assert.equal(result.retries, 1);
  assert.equal(result.attempts, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(result.status.confirmedSequence, 1);
  assert.equal((await engine.readResolutions()).decisions.length, 1);
  await engine.close();
});

test("client coalesces callers and follows a mutation made during an exchange", async () => {
  const base = await fixture();
  const responseReady = deferred(), release = deferred();
  let count = 0;
  const engine = await createSyncEngine({ replica: base.replica, transport: { async exchange(request) {
    const response = await base.authority.synchronize(request, undefined);
    if (++count === 1) { responseReady.resolve(); await release.promise; }
    return response;
  } } });
  await engine.mutate(edit("Untitled", "One"), { operationId: "one" });
  const first = engine.sync();
  await responseReady.promise;
  const second = engine.sync({ maximumRounds: 1 }); // Existing run retains its original budget.
  await engine.mutate(edit("One", "Two"), { operationId: "two" });
  release.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(count, 2);
  assert.equal(a.status.pendingCount, 0);
  assert.equal(a.status.confirmedSequence, 2);
  assert.equal((await engine.get("notes", ["note-1"])).row?.title, "Two");
  await engine.close();
});

test("client reports round limits and resumes the remaining durable work", async () => {
  const { engine } = await fixture();
  await engine.mutate(edit("Untitled", "One"), { operationId: "one" });
  await engine.mutate(edit("One", "Two"), { operationId: "two" });
  const limited = await engine.sync({ maximumRounds: 1, maximumProposals: 1 });
  assert.equal(limited.reason, "round-budget");
  assert.equal(limited.rounds, 1);
  assert.equal(limited.status.pendingCount, 1);
  const complete = await engine.sync();
  assert.equal(complete.reason, "settled");
  assert.equal(complete.status.confirmedSequence, 2);
  await engine.close();
});

test("automatic client gives a mutation during the final round a subsequent bounded run", async () => {
  const base = await fixture();
  const ready = deferred(), release = deferred();
  let calls = 0;
  const engine = await createSyncEngine({ replica: base.replica, autoSync: true, syncOptions: { maximumRounds: 1 },
    transport: { async exchange(request) {
      const response = await base.authority.synchronize(request, undefined);
      if (++calls === 1) { ready.resolve(); await release.promise; }
      return response;
    } } });
  await ready.promise;
  await engine.mutate(edit("Untitled", "Late"), { operationId: "late" });
  release.resolve();
  await until(() => engine.getSnapshot().replica.confirmedSequence === 1);
  assert.equal(calls, 2);
  assert.equal(engine.getSnapshot().replica.pendingCount, 0);
  await engine.close();
});

test("automatic client preserves a run budget when only old pending work remains", async () => {
  const base = await fixture();
  await base.replica.enqueue({ operationId: "one", intent: edit("Untitled", "One") });
  await base.replica.enqueue({ operationId: "two", intent: edit("One", "Two") });
  let calls = 0;
  let notify: (() => void) | undefined;
  const engine = await createSyncEngine({ replica: { ...base.replica, async reconcile(response) {
    const result = await base.replica.reconcile(response); assert.ok(notify); notify(); return result;
  } }, autoSync: true, syncOptions: { maximumRounds: 1, maximumProposals: 1 },
  subscribeChanges(listener) { notify = listener; return () => {}; },
  transport: { async exchange(request) { calls++; return base.transport.exchange(request); } } });
  await until(() => engine.getSnapshot().phase === "idle" && engine.getSnapshot().replica.confirmedSequence === 1);
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(calls, 1);
  assert.equal(engine.getSnapshot().replica.pendingCount, 1);
  await engine.close();
});

test("client stops a server that does not advance pending work", async () => {
  const base = await fixture();
  let calls = 0;
  const engine = await createSyncEngine({ replica: base.replica, transport: { async exchange(request) {
    calls++;
    return { protocolVersion: 1, contractVersion: recordModel.contractVersion, streamId: "stream", requestedBaseSequence: request.baseSequence,
      throughSequence: request.baseSequence, headSequence: request.baseSequence, entries: [], decisions: [] };
  } } });
  await engine.mutate(edit("Untitled", "Pending"), { operationId: "pending" });
  const result = await engine.sync();
  assert.equal(result.reason, "no-progress");
  assert.equal(result.status.pendingCount, 1);
  assert.equal(calls, 1);
  await engine.close();
});

test("client treats domain rejection as a durable resolution, not a transport failure", async () => {
  const { engine } = await fixture();
  await engine.mutate(edit("Untitled", " "), { operationId: "empty" });
  const result = await engine.sync();
  assert.equal(result.reason, "settled");
  assert.equal(result.retries, 0);
  assert.equal((await engine.get("notes", ["note-1"])).row?.title, "Untitled");
  const rejected = (await engine.readResolutions()).decisions[0];
  assert.equal(rejected.status, "rejected");
  assert.ok(rejected.status === "rejected");
  assert.equal(rejected.reason.code, "empty-title");
  assert.equal(engine.getSnapshot().lastError, undefined);
  await engine.close();
});

test("client retries only classified failures and respects a total retry budget", async () => {
  for (const [error, expected] of [[new Error("unknown network error"), 1], [new SyncTransportError("access", "Login required"), 1],
    [new SyncTransportError("network", "Offline"), 3], [new SyncError("commit-conflict", "Concurrent commit"), 3]]) {
    const base = await fixture();
    let calls = 0;
    const engine = await createSyncEngine({ replica: base.replica,
      syncOptions: { retry: { maximumRetries: 2, initialDelayMs: 0, maximumDelayMs: 0, jitterRatio: 0 } },
      transport: { async exchange() { calls++; throw error; } } });
    await assert.rejects(engine.sync(), candidate => candidate === error);
    assert.equal(calls, expected);
    assert.equal(engine.getSnapshot().phase, "error");
    assert.equal(engine.getSnapshot().lastError, error);
    await engine.close();
  }
});

test("client request timeout releases an uncooperative transport and retries finitely", async () => {
  const base = await fixture();
  const signals: AbortSignal[] = [];
  const engine = await createSyncEngine({ replica: base.replica, transport: { exchange(_request, options) { assert.ok(options?.signal); signals.push(options.signal); return new Promise(() => {}); } },
    syncOptions: { requestTimeoutMs: 5, maximumDurationMs: 1_000, retry: { maximumRetries: 1, initialDelayMs: 0, maximumDelayMs: 0 } } });
  await engine.mutate(edit("Untitled", "Pending"), { operationId: "pending" });
  await assert.rejects(engine.sync(), hasCode("timeout"));
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal((await engine.status()).replica.pendingCount, 1);
  await engine.close();
});

test("client time budget includes requests and oversized retry-after backoff", async () => {
  for (const hangs of [true, false]) {
    const base = await fixture();
    let calls = 0;
    const engine = await createSyncEngine({ replica: base.replica, transport: { exchange() {
      calls++;
      return hangs ? new Promise(() => {}) : Promise.reject(new SyncTransportError("rate-limit", "Wait", { retryAfterMs: Number.MAX_SAFE_INTEGER }));
    } }, syncOptions: { maximumDurationMs: 15, requestTimeoutMs: 1_000 } });
    const result = await engine.sync();
    assert.equal(result.reason, "time-budget");
    assert.equal(calls, 1);
    assert.equal(engine.getSnapshot().phase, "idle");
    await engine.close();
  }
});

test("client cancels individual waiters without cancelling a surviving caller", async () => {
  const base = await fixture();
  const started = deferred(), finish = deferred();
  let signal: AbortSignal | undefined;
  const engine = await createSyncEngine({ replica: base.replica, transport: { async exchange(request, options) {
    assert.ok(options?.signal); signal = options.signal; started.resolve(); await finish.promise; return base.authority.synchronize(request, undefined);
  } } });
  const controller = new AbortController();
  const first = engine.sync({ signal: controller.signal });
  await started.promise;
  const second = engine.sync();
  controller.abort("Caller left");
  await assert.rejects(first, hasCode("aborted"));
  assert.equal(signal?.aborted, false);
  finish.resolve();
  assert.equal((await second).reason, "settled");
  await engine.close();
});

test("client cancels shared transport when its last waiter leaves", async () => {
  const base = await fixture();
  const started = deferred();
  let signal: AbortSignal | undefined;
  const engine = await createSyncEngine({ replica: base.replica, transport: { exchange(_request, options) {
    assert.ok(options?.signal); signal = options.signal; started.resolve(); return new Promise(() => {});
  } } });
  const controller = new AbortController();
  const work = engine.sync({ signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(work, hasCode("aborted"));
  await until(() => signal?.aborted === true && engine.getSnapshot().phase === "idle");
  await engine.close();
});

test("client rejects already-cancelled synchronization without starting work", async () => {
  const { engine, sent } = await fixture();
  const controller = new AbortController(); controller.abort();
  await assert.rejects(engine.sync({ signal: controller.signal }), hasCode("aborted"));
  assert.equal(sent.length, 0);
  await engine.close();
});

test("client close before a queued run starts keeps its final snapshot closed", async () => {
  const { engine, sent } = await fixture();
  const phases: SyncEnginePhase[] = [];
  engine.subscribe(snapshot => phases.push(snapshot.phase));
  const work = engine.sync();
  const rejection = assert.rejects(work, hasCode("closed"));
  await engine.close();
  await rejection;
  assert.deepEqual(phases, ["closed"]);
  assert.equal(engine.getSnapshot().phase, "closed");
  assert.equal(sent.length, 0);
});

test("client close aborts ignored requests, releases subscriptions, and closes once", async () => {
  const base = await fixture();
  const started = deferred();
  let unsubscribed = 0, closes = 0;
  let signal: AbortSignal | undefined;
  const phases: SyncEnginePhase[] = [];
  const engine = await createSyncEngine({ replica: { ...base.replica, async close() { closes++; await base.replica.close(); } },
    subscribeChanges() { return () => { unsubscribed++; }; }, transport: { exchange(_request, options) {
      assert.ok(options?.signal); signal = options.signal; started.resolve(); return new Promise(() => {});
    } } });
  engine.subscribe(value => phases.push(value.phase));
  const work = engine.sync();
  const rejected = assert.rejects(work, hasCode("closed"));
  await started.promise;
  await Promise.all([engine.close(), engine.close(), rejected]);
  assert.equal(signal?.aborted, true);
  assert.equal(unsubscribed, 1);
  assert.equal(closes, 1);
  assert.equal(engine.getSnapshot().phase, "closed");
  assert.equal(phases.at(-1), "closed");
  await assert.rejects(engine.sync(), hasCode("closed"));
  await assert.rejects(engine.mutate(edit("Untitled", "Late")), hasCode("closed"));
  await assert.rejects(engine.query({ collection: "notes", limit: 1 }), hasCode("closed"));
  assert.throws(() => engine.subscribe(() => {}), hasCode("closed"));
});

test("client close is safe when a synchronous subscriber calls close again", async () => {
  const { engine } = await fixture();
  let closedEvents = 0;
  engine.subscribe(snapshot => { if (snapshot.phase === "closed") { closedEvents++; void engine.close(); } });
  await engine.close();
  assert.equal(closedEvents, 1);
});

test("client startup drains persisted outbox after a previous handle closes", async () => {
  const { engine, database, transport } = await fixture();
  await engine.mutate(edit("Untitled", "Restored"), { operationId: "restart" });
  await engine.close();
  const reopened = await openRecordReplica({ database, clientId: "client", model: recordModel });
  const restarted = await createSyncEngine({ replica: reopened, transport, autoSync: true });
  await until(() => restarted.getSnapshot().replica.confirmedSequence === 1);
  assert.equal((await restarted.get("notes", ["note-1"])).row?.title, "Restored");
  assert.equal((await restarted.readResolutions()).decisions[0].operationId, "restart");
  await restarted.close();
});

test("client storage invalidations refresh snapshots without a self-generated sync loop", async () => {
  const base = await fixture();
  let notify: (() => void) | undefined;
  let calls = 0;
  const engine = await createSyncEngine({ replica: { ...base.replica, async reconcile(response) {
    const result = await base.replica.reconcile(response); assert.ok(notify); notify(); return result;
  } }, transport: { async exchange(request) { calls++; return base.transport.exchange(request); } }, autoSync: true,
  subscribeChanges(listener) { notify = listener; return () => { notify = undefined; }; } });
  await until(() => engine.getSnapshot().phase === "idle" && calls === 1);
  await engine.mutate(edit("Untitled", "One"), { operationId: "one" });
  await until(() => engine.getSnapshot().phase === "idle" && engine.getSnapshot().replica.pendingCount === 0);
  for (let i = 0; i < 5; i++) { assert.ok(notify); notify(); await tick(); }
  assert.equal(calls, 2);
  const other = await openRecordReplica({ database: base.database, clientId: "client", model: recordModel });
  await other.enqueue({ operationId: "other-tab", intent: edit("One", "Two") });
  assert.ok(notify); notify();
  await until(() => engine.getSnapshot().replica.confirmedSequence === 2);
  assert.equal(calls, 3);
  await engine.close();
});

test("client does not retry an automatic access failure on unchanged invalidations", async () => {
  const base = await fixture();
  await base.replica.enqueue({ operationId: "offline", intent: edit("Untitled", "Pending") });
  let notify: (() => void) | undefined;
  let calls = 0;
  const engine = await createSyncEngine({ replica: base.replica, autoSync: true, subscribeChanges(listener) { notify = listener; return () => {}; },
    transport: { async exchange() { calls++; throw new SyncTransportError("access", "Sign in"); } } });
  await until(() => engine.getSnapshot().phase === "error");
  for (let i = 0; i < 5; i++) { assert.ok(notify); notify(); await tick(); }
  assert.equal(calls, 1);
  assert.equal(engine.getSnapshot().replica.pendingCount, 1);
  await engine.close();
});

test("client exposes stable frozen snapshots and isolates observers", async () => {
  const { engine } = await fixture();
  const before = engine.getSnapshot();
  let notifications = 0;
  engine.subscribe(() => { throw new Error("Observer error"); });
  const unsubscribe = engine.subscribe(() => { notifications++; });
  const receipt = await engine.mutate(edit("Untitled", "Draft"));
  assert.equal(typeof receipt.operationId, "string");
  assert.equal(before.replica.pendingCount, 0);
  assert.equal(engine.getSnapshot().replica.pendingCount, 1);
  assert.ok(Object.isFrozen(engine.getSnapshot()));
  assert.ok(Object.isFrozen(engine.getSnapshot().replica));
  assert.ok(notifications > 0);
  unsubscribe();
  const previous = notifications;
  await engine.sync();
  assert.equal(notifications, previous);
  const page = await engine.query({ collection: "notes", index: "byTitle", limit: 10 });
  assert.equal(page.rows[0].title, "Draft");
  assert.equal(page.revision, page.status.revision);
  await engine.close();
});

test("client validates bounded run options before starting a transport", async () => {
  const { engine, sent } = await fixture();
  for (const options of [{ maximumRounds: 0 }, { maximumDurationMs: Infinity }, { requestTimeoutMs: -1 },
    { retry: { maximumRetries: -1 } }, { retry: { jitterRatio: 2 } }, { retry: { initialDelayMs: 5, maximumDelayMs: 4 } }, { maximumProposals: -1 }]) {
    await assert.rejects(engine.sync(options), hasCode("invalid-input"));
  }
  assert.equal(sent.length, 0);
  await engine.close();
});

test("transport failures carry explicit retry classification and retry-after validation", () => {
  assert.equal(new SyncTransportError("timeout", "Timed out").retryable, true);
  assert.equal(new SyncTransportError("aborted", "Cancelled").retryable, false);
  assert.equal(new SyncTransportError("invalid-response", "Malformed").retryable, false);
  assert.equal(new SyncTransportError("rate-limit", "Wait", { retryAfterMs: 100 }).retryAfterMs, 100);
  assert.throws(() => new SyncTransportError("rate-limit", "Invalid", { retryAfterMs: -1 }), TypeError);
});

test("client factory failure closes a refresh started synchronously by its change subscription", async () => {
  const base = await fixture();
  const original = await base.replica.status();
  const pendingRefresh = deferred<RecordReplicaStatus>();
  const registrationError = new Error("Subscription registration failed");
  let reads = 0, prepares = 0, closes = 0;
  await assert.rejects(createSyncEngine({
    replica: {
      ...base.replica,
      status() { return ++reads === 1 ? Promise.resolve(original) : pendingRefresh.promise; },
      async prepareSyncRequest(options) { prepares++; return base.replica.prepareSyncRequest(options); },
      async close() { closes++; await base.replica.close(); },
    },
    transport: base.transport,
    autoSync: true,
    subscribeChanges(listener) { listener(); throw registrationError; },
  }), error => error === registrationError);
  assert.equal(closes, 1);
  pendingRefresh.resolve({ ...original, revision: original.revision + 1, nextClientSequence: original.nextClientSequence + 1, pendingCount: 1 });
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(prepares, 0);
  assert.equal(base.sent.length, 0);
});
