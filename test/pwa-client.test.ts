import test from "node:test";
import assert from "node:assert/strict";
import { createPwaSyncEngine } from "@mintcd/sync-engine/pwa/client";
import { createSyncWorkerHost } from "@mintcd/sync-engine/pwa/worker";
import { createSyncEngine, SyncTransportError } from "@mintcd/sync-engine/client";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { openRecordReplica } from "@mintcd/sync-engine/records";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { schema, initialRows, recordModel, recordPolicy, createRecordIntent } from "./fixtures/record-notes.js";
import type { SyncRequest, SyncTransport } from "@mintcd/sync-engine";
import type { SyncOptions } from "@mintcd/sync-engine/client";
import type { CreatePwaSyncEngineOptions, PwaWorkerRegistration } from "@mintcd/sync-engine/pwa/client";
import type { SyncWorkerHost } from "@mintcd/sync-engine/pwa/worker";
import type { SyncWorkerRequest } from "../dist/pwa/protocol.js";

function deferred<Value = void>() { let resolve!: (value: Value | PromiseLike<Value>) => void, reject!: (reason?: unknown) => void; const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
async function until(predicate: () => boolean | Promise<boolean>) { for (let n = 0; n < 500; n++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 2)); } throw new Error("Condition did not become true."); }
type Intent = ReturnType<typeof createRecordIntent>;
type Operation = ReturnType<typeof recordModel.operation.decode>;
type Rejection = ReturnType<typeof recordModel.rejection.decode>;
type EngineOptions = CreatePwaSyncEngineOptions<typeof schema, Intent, Operation, Rejection>;
const workerOptions = { replicaKey: "main", contractVersion: "record-notes/v1", handshakeTimeoutMs: 500, responseTimeoutMs: 2_000 };
async function fixture(overrides: Partial<EngineOptions> = {}) {
  const database = createMemoryRecordDatabase({ streamId: "notes", schema, initialRows });
  const replica = await openRecordReplica({ database, clientId: "client", model: recordModel });
  const authority = createRecordSyncAuthority({ database: createMemoryRecordDatabase({ streamId: "notes", schema, initialRows }), model: recordModel, policy: recordPolicy });
  const sent: SyncRequest<Intent>[] = [];
  const transport: SyncTransport<Intent, Operation, Rejection> = { exchange(request) { sent.push(request); return authority.synchronize(request, undefined); } };
  const engine = await createPwaSyncEngine({ replica, transport, autoSync: false, worker: { ...workerOptions, getRegistration: () => undefined }, ...overrides });
  return { database, replica, authority, sent, transport, engine };
}
function connection(host: SyncWorkerHost) {
  const events: Promise<unknown>[] = [], tags: string[] = [];
  return { events, tags, registration: { active: { postMessage(data: unknown, ports: Transferable[]) { host.handleMessage({ data, ports: ports as MessagePort[], waitUntil(work) { events.push(work); } }); } }, sync: { async register(tag: string) { tags.push(tag); } } } };
}
const edit = (base: string, title: string) => createRecordIntent(base, title);

test("PWA local receipts do not wait for stalled worker discovery", async () => {
  const discovery = deferred<PwaWorkerRegistration | undefined>();
  const base = await fixture({ autoSync: true, worker: { ...workerOptions, handshakeTimeoutMs: 10_000, getRegistration: () => discovery.promise } });
  const receipt = await base.engine.mutate(edit("Untitled", "Local first"), { operationId: "one" });
  assert.equal(receipt.operationId, "one");
  assert.equal((await base.replica.status()).pendingCount, 1);
  assert.equal(base.sent.length, 0);
  discovery.resolve(undefined);
  await until(() => base.sent.length > 0);
  await until(() => base.engine.getSnapshot().replica.pendingCount === 0);
  assert.equal(base.engine.getWorkerSnapshot().mode, "foreground");
  await base.engine.close();
});

test("PWA falls back with real durable requests when no active worker exists", async () => {
  const base = await fixture();
  await base.engine.mutate(edit("Untitled", "  Foreground  "), { operationId: "one" });
  const result = await base.engine.sync();
  assert.equal(result.status.pendingCount, 0); assert.equal(base.sent.length, 1);
  assert.equal((await base.engine.get("notes", ["note-1"])).row!.title, "Foreground");
  assert.equal(base.engine.getWorkerSnapshot().availability, "unavailable"); await base.engine.close();
});

test("PWA uses a real worker host and rereads committed replica status", async () => {
  const base = await fixture(); await base.engine.close();
  let workerSends = 0;
  const host = createSyncWorkerHost({ contractVersion: recordModel.contractVersion, replicaKeys: ["main"], isOfflineReady: () => true, async openSession() {
    const replica = await openRecordReplica({ database: base.database, clientId: "client", model: recordModel });
    return { engine: await createSyncEngine({ replica, transport: { async exchange(request) { workerSends++; return base.authority.synchronize(request, undefined); } } }) };
  } });
  const link = connection(host);
  const replica = await openRecordReplica({ database: base.database, clientId: "client", model: recordModel });
  const engine = await createPwaSyncEngine({ replica, transport: base.transport, autoSync: false, worker: { ...workerOptions, getRegistration: () => link.registration } });
  await engine.mutate(edit("Untitled", "  Worker  "), { operationId: "worker-one" });
  const result = await engine.sync({ maximumRounds: 1 });
  assert.equal(result.status.pendingCount, 0); assert.equal(base.sent.length, 0); assert.equal(workerSends, 1);
  assert.equal(engine.getWorkerSnapshot().shellReady, true); assert.equal(engine.getWorkerSnapshot().mode, "worker");
  assert.equal(link.tags[0], "sync-engine:pwa:main");
  assert.equal((await engine.get("notes", ["note-1"])).row!.title, "Worker");
  await engine.close(); await host.close();
});

test("PWA cannot replace durable local status with a worker's claimed result", async () => {
  const forged = { streamId: "notes", clientId: "client", revision: 999, confirmedSequence: 999, headSequence: 999, nextClientSequence: 2, pendingCount: 0, acceptedAwaitingCount: 0, resolutionCount: 0 };
  const registration = { active: { postMessage(data: unknown, ports: Transferable[]) { const message = data as SyncWorkerRequest; const [port] = ports as MessagePort[];  port.postMessage({ type: message.type, version: 1, contractVersion: message.contractVersion, replicaKey: message.replicaKey, id: message.id, ok: true, ...(message.command === "hello" ? { shellReady: true } : { result: { status: forged, rounds: 1, attempts: 1, retries: 0, reason: "settled" } }) }); } } };
  const base = await fixture({ worker: { ...workerOptions, getRegistration: () => registration } });
  await base.engine.mutate(edit("Untitled", "Pending"), { operationId: "pending" });
  const result = await base.engine.sync();
  assert.equal(result.status.confirmedSequence, 0); assert.equal(result.status.pendingCount, 1);
  await base.engine.close();
});

test("PWA worker protocol incompatibility selects bounded foreground fallback", async () => {
  const registration = { active: { postMessage(data: unknown, ports: Transferable[]) { const message = data as SyncWorkerRequest; const [port] = ports as MessagePort[];  port.postMessage({ ...message, version: 2, ok: true, shellReady: true }); } } };
  const base = await fixture({ worker: { ...workerOptions, getRegistration: () => registration } });
  await base.engine.mutate(edit("Untitled", "Fallback"), { operationId: "one" });
  await base.engine.sync(); assert.equal(base.sent.length, 1); assert.equal(base.engine.getWorkerSnapshot().mode, "foreground");
  await base.engine.close();
});

test("PWA access failure preserves the outbox without immediate foreground retry", async () => {
  const host = createSyncWorkerHost({ contractVersion: recordModel.contractVersion, replicaKeys: ["main"], openSession() { throw new SyncTransportError("access", "login needed"); } });
  const link = connection(host);
  const base = await fixture({ worker: { ...workerOptions, getRegistration: () => link.registration } });
  await base.engine.mutate(edit("Untitled", "Pending"), { operationId: "one" });
  await assert.rejects(base.engine.sync(), error => error instanceof Error && "code" in error && error.code === "access");
  assert.equal(base.sent.length, 0); assert.equal((await base.replica.status()).pendingCount, 1);
  assert.equal(base.engine.getWorkerSnapshot().phase, "error");
  await base.engine.close(); await host.close();
});

test("PWA observer cancellation leaves another caller and the worker event running", async () => {
  const released = deferred(), entered = deferred<AbortSignal>();
  const host = createSyncWorkerHost({ contractVersion: recordModel.contractVersion, replicaKeys: ["main"], async openSession(_key, { signal }) {
    entered.resolve(signal); await released.promise;
    return { engine: { async sync() { return { status: { streamId: "notes", clientId: "client", revision: 0, confirmedSequence: 0, headSequence: 0, nextClientSequence: 1, pendingCount: 0, acceptedAwaitingCount: 0, resolutionCount: 0 }, rounds: 1, attempts: 1, retries: 0, reason: "settled" }; }, close() {} } };
  } });
  const link = connection(host);
  const base = await fixture({ worker: { ...workerOptions, getRegistration: () => link.registration } });
  const cancelled = new AbortController();
  const first = base.engine.sync({ signal: cancelled.signal }); const second = base.engine.sync();
  const workerSignal = await entered.promise;
  cancelled.abort(); await assert.rejects(first, error => error instanceof Error && "code" in error && error.code === "aborted");
  assert.equal(workerSignal.aborted, false);
  released.resolve(); assert.equal((await second).reason, "settled");
  await base.engine.close(); await host.close();
});

test("PWA page closure cannot cancel accepted worker delivery and reconciliation", async () => {
  const base = await fixture(); await base.engine.close();
  const release = deferred(), entered = deferred<AbortSignal>();
  const host = createSyncWorkerHost({ contractVersion: recordModel.contractVersion, replicaKeys: ["main"], async openSession(_key, { signal }) {
    entered.resolve(signal); await release.promise;
    return { engine: await createSyncEngine({ replica: await openRecordReplica({ database: base.database, clientId: "client", model: recordModel }), transport: base.transport }) };
  } });
  const link = connection(host);
  const engine = await createPwaSyncEngine({ replica: await openRecordReplica({ database: base.database, clientId: "client", model: recordModel }), transport: base.transport, autoSync: false, worker: { ...workerOptions, getRegistration: () => link.registration } });
  await engine.mutate(edit("Untitled", "Survives page"), { operationId: "one" });
  const waiting = engine.sync(); const rejection = assert.rejects(waiting, error => error instanceof Error && "code" in error && error.code === "aborted");
  const signal = await entered.promise; await engine.close(); await rejection;
  assert.equal(signal.aborted, false);
  release.resolve(); await Promise.all(link.events);
  const reopened = await openRecordReplica({ database: base.database, clientId: "client", model: recordModel });
  assert.equal((await reopened.status()).pendingCount, 0);
  assert.equal((await reopened.get("notes", ["note-1"])).row!.title, "Survives page");
  await reopened.close(); await host.close();
});

test("PWA automatic mutation wakeups avoid duplicate self-triggering sync runs", async () => {
  const base = await fixture({ autoSync: true });
  await until(() => base.sent.length === 1 && base.engine.getWorkerSnapshot().phase === "idle");
  await base.engine.mutate(edit("Untitled", "One"), { operationId: "one" });
  await until(() => base.engine.getSnapshot().replica.pendingCount === 0 && base.engine.getWorkerSnapshot().phase === "idle");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(base.sent.length, 2);
  await base.engine.close();
});

test("PWA reconnect resumes a failed run without polling unchanged pending work", async () => {
  let reconnect: (() => void) | undefined, attempts = 0;
  const base = await fixture({ autoSync: true, subscribeReconnect(listener) { reconnect = listener; return () => { reconnect = undefined; }; }, transport: { async exchange() { attempts++; throw new SyncTransportError("access", "login needed"); } } });
  await until(() => base.engine.getWorkerSnapshot().phase === "error");
  await base.engine.mutate(edit("Untitled", "Pending"), { operationId: "one" });
  await until(() => attempts === 2); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(attempts, 2);
  assert.ok(reconnect); reconnect(); await until(() => attempts === 3);
  await base.engine.close(); assert.equal(reconnect, undefined);
});

test("PWA lifecycle disable closes the page handle and prevents later mutations", async () => {
  const controller = new AbortController();
  let checks = 0;
  const base = await fixture({ lifecycle: { signal: controller.signal, assertEnabled() { checks++; } } });
  await base.engine.mutate(edit("Untitled", "Local"), { operationId: "one" });
  controller.abort();
  await assert.rejects(base.engine.mutate(edit("Local", "Denied"), { operationId: "two" }), error => error instanceof Error && "code" in error && error.code === "closed");
  assert.equal(base.engine.getWorkerSnapshot().availability, "closed"); assert.equal(checks, 2);
  await base.engine.close();
});

test("PWA sync merges construction and explicit bounds before sending them to the worker", async () => {
  let observed: SyncOptions | undefined;
  const host = createSyncWorkerHost({ contractVersion: recordModel.contractVersion, replicaKeys: ["main"], openSession() { return { engine: { async sync(input) { observed = input; return { status: { streamId: "notes", clientId: "client", revision: 0, confirmedSequence: 0, headSequence: 0, nextClientSequence: 1, pendingCount: 0, acceptedAwaitingCount: 0, resolutionCount: 0 }, rounds: 1, attempts: 1, retries: 0, reason: "settled" }; }, close() {} } }; } });
  const link = connection(host);
  const base = await fixture({ syncOptions: { maximumProposals: 2, retry: { maximumRetries: 0 } }, worker: { ...workerOptions, getRegistration: () => link.registration } });
  await base.engine.sync({ maximumRounds: 1 });
  assert.ok(observed); assert.equal(observed.maximumRounds, 1); assert.equal(observed.maximumProposals, 2); assert.equal(observed.retry?.maximumRetries, 0);
  await base.engine.close(); await host.close();
});

test("PWA failed Background Sync registration does not prevent explicit worker delivery", async () => {
  const base = await fixture(); await base.engine.close();
  const host = createSyncWorkerHost({ contractVersion: recordModel.contractVersion, replicaKeys: ["main"], async openSession() {
    return { engine: await createSyncEngine({ replica: await openRecordReplica({ database: base.database, clientId: "client", model: recordModel }), transport: base.transport }) };
  } });
  const link = connection(host); link.registration.sync.register = async () => { throw new Error("Permission denied"); };
  const engine = await createPwaSyncEngine({ replica: await openRecordReplica({ database: base.database, clientId: "client", model: recordModel }), transport: base.transport, autoSync: false, worker: { ...workerOptions, getRegistration: () => link.registration } });
  await engine.mutate(edit("Untitled", "Worker still works"), { operationId: "one" });
  assert.equal((await engine.sync()).status.pendingCount, 0); assert.equal(engine.getWorkerSnapshot().mode, "worker");
  await engine.close(); await host.close();
});

test("PWA mutation captures its input before awaiting the application lifecycle gate", async () => {
  const gate = deferred(); let gated = false;
  const base = await fixture({ lifecycle: { assertEnabled() { if (gated) return gate.promise; } } });
  gated = true;
  const intent = edit("Untitled", "Captured"), input = { operationId: "captured" };
  const mutation = base.engine.mutate(intent, input);
  intent.title = "Changed later"; input.operationId = "changed-later";
  gate.resolve();
  assert.equal((await mutation).operationId, "captured");
  assert.equal((await base.engine.get("notes", ["note-1"])).row!.title, "Captured");
  await base.engine.close();
});

test("PWA rejects a cancelled caller without starting a worker or foreground run", async () => {
  let lookups = 0;
  const base = await fixture({ worker: { ...workerOptions, getRegistration() { lookups++; return undefined; } } });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(base.engine.sync({ signal: controller.signal }), error => error instanceof Error && "code" in error && error.code === "aborted");
  assert.equal(lookups, 0); assert.equal(base.sent.length, 0);
  await base.engine.close();
});

test("PWA close is idempotent when a worker-status observer closes reentrantly", async () => {
  const base = await fixture();
  let repeated: Promise<void> | undefined;
  base.engine.subscribeWorker(snapshot => { if (snapshot.availability === "closed") repeated = base.engine.close(); });
  const closing = base.engine.close();
  assert.equal(repeated, closing); await closing;
  assert.equal(base.engine.getSnapshot().phase, "closed");
});

test("PWA cleanup releases every listener and replica despite an application disposer failure", async () => {
  const controller = new AbortController(); let added = 0, removed = 0;
  const add = controller.signal.addEventListener.bind(controller.signal);
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => { added++; add(type, listener, options); };
  controller.signal.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => { removed++; remove(type, listener, options); };
  const base = await fixture({ lifecycle: { signal: controller.signal }, subscribeReconnect() { return () => { throw new Error("Application disposer failed"); }; } });
  await assert.rejects(base.engine.close(), AggregateError);
  assert.ok(added > 0); assert.equal(removed, added); assert.equal(base.engine.getSnapshot().phase, "closed");
});

test("PWA closing in a handshake observer prevents a subsequent sync message", async () => {
  const commands: string[] = [];
  const registration = { active: { postMessage(data: unknown, ports: Transferable[]) { const message = data as SyncWorkerRequest; const [port] = ports as MessagePort[]; 
    commands.push(message.command); port.postMessage({ type: message.type, version: 1, contractVersion: message.contractVersion, replicaKey: message.replicaKey, id: message.id, ok: true, shellReady: true });
  } } };
  const base = await fixture({ worker: { ...workerOptions, getRegistration: () => registration } });
  base.engine.subscribeWorker(snapshot => { if (snapshot.availability === "available") void base.engine.close(); });
  await assert.rejects(base.engine.sync(), error => error instanceof Error && "code" in error && error.code === "aborted");
  assert.deepEqual(commands, ["hello"]); await base.engine.close();
});

test("PWA close rejects sync waiting for a lifecycle hook and prevents late delivery", async () => {
  const gate = deferred(), entered = deferred();
  let checks = 0, lookups = 0;
  const base = await fixture({
    lifecycle: { assertEnabled() { if (++checks > 1) { entered.resolve(); return gate.promise; } } },
    worker: { ...workerOptions, getRegistration() { lookups++; return undefined; } },
  });
  const waiting = base.engine.sync();
  const rejected = assert.rejects(waiting, error => error instanceof Error && "code" in error && error.code === "aborted");
  await entered.promise;
  await base.engine.close();
  await rejected;
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lookups, 0); assert.equal(base.sent.length, 0);
});

test("PWA close rejects a stalled foreground lifecycle recheck without a late transport run", async () => {
  const gate = deferred(), entered = deferred();
  let checks = 0;
  const base = await fixture({ lifecycle: { assertEnabled() {
    if (++checks === 3) { entered.resolve(); return gate.promise; }
  } } });
  const waiting = base.engine.sync();
  const rejected = assert.rejects(waiting, error => error instanceof Error && "code" in error && error.code === "aborted");
  await entered.promise;
  assert.equal(base.engine.getWorkerSnapshot().mode, "foreground");
  await base.engine.close();
  await rejected;
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(base.sent.length, 0);
});

test("PWA close stops a mutation waiting at its lifecycle gate before any durable enqueue", async () => {
  const gate = deferred(), entered = deferred();
  let checks = 0;
  const base = await fixture({ lifecycle: { assertEnabled() {
    if (++checks > 1) { entered.resolve(); return gate.promise; }
  } } });
  const mutation = base.engine.mutate(edit("Untitled", "Must not enqueue"), { operationId: "after-close" });
  const rejected = assert.rejects(mutation, error => error instanceof Error && "code" in error && error.code === "aborted");
  await entered.promise;
  await base.engine.close();
  await rejected;
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const reopened = await openRecordReplica({ database: base.database, clientId: "client", model: recordModel });
  assert.equal((await reopened.status()).pendingCount, 0);
  assert.equal((await reopened.get("notes", ["note-1"])).row!.title, "Untitled");
  await reopened.close();
});

test("PWA initialization can be cancelled while its application lifecycle check is pending", async () => {
  const controller = new AbortController(), gate = deferred(), entered = deferred();
  const creating = fixture({ lifecycle: { signal: controller.signal, assertEnabled() { entered.resolve(); return gate.promise; } } });
  const rejected = assert.rejects(creating, error => error instanceof Error && "code" in error && (error.code === "aborted" || error.code === "closed"));
  await entered.promise;
  controller.abort();
  await rejected;
  gate.resolve();
});

test("PWA falls back from a closed worker host while preserving the foreground account guard", async () => {
  const host = createSyncWorkerHost({ contractVersion: recordModel.contractVersion, replicaKeys: ["main"], openSession() { throw new Error("closed host must not open"); } });
  await host.close();
  const link = connection(host);
  let checks = 0;
  const base = await fixture({ lifecycle: { assertEnabled() { checks++; } }, worker: { ...workerOptions, getRegistration: () => link.registration } });
  await base.engine.mutate(edit("Untitled", "Foreground after host close"), { operationId: "closed-worker" });
  assert.equal((await base.engine.sync()).status.pendingCount, 0);
  assert.equal(base.sent.length, 1);
  assert.equal(base.engine.getWorkerSnapshot().mode, "foreground");
  assert.equal(checks, 4, "construction, mutation, sync and foreground fallback each check durable enablement");
  await base.engine.close();
});
