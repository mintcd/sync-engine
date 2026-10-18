import test from "node:test";
import assert from "node:assert/strict";
import { createSyncWorkerHost, syncWorkerTag } from "@mintcd/sync-engine/pwa/worker";
import { createSyncEngine, SyncTransportError } from "@mintcd/sync-engine/client";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { openRecordReplica } from "@mintcd/sync-engine/records";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { schema, initialRows, recordModel, recordPolicy, createRecordIntent } from "./fixtures/record-notes.js";
import type { SyncOptions, SyncResult } from "@mintcd/sync-engine/client";
import type { CreateSyncWorkerHostOptions, SyncWorkerHost, SyncWorkerMessageEvent, SyncWorkerSession } from "@mintcd/sync-engine/pwa/worker";
import type { SyncWorkerReply } from "../dist/pwa/protocol.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred<Value = void>() { let resolve!: (value: Value | PromiseLike<Value>) => void, reject!: (reason?: unknown) => void; const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
async function until(predicate: () => boolean | Promise<boolean>) { for (let n = 0; n < 200; n++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 2)); } throw new Error("Condition did not become true."); }
const status = { streamId: "notes", clientId: "client", revision: 1, confirmedSequence: 1, headSequence: 1, nextClientSequence: 2, pendingCount: 0, acceptedAwaitingCount: 0, resolutionCount: 1 };
const progress: SyncResult = { status, rounds: 1, attempts: 1, retries: 0, reason: "settled" };
const request = (overrides: Record<string, unknown> = {}) => ({ type: "sync-engine:pwa", version: 1, contractVersion: "notes/v1", replicaKey: "main", id: "one", command: "sync", ...overrides });
function message(host: SyncWorkerHost, data: unknown = request(), port?: NonNullable<SyncWorkerMessageEvent["ports"]>[number]) {
  const replies: SyncWorkerReply[] = [], waits: Promise<unknown>[] = [];
  const claimed = host.handleMessage({ data, ports: [port ?? { postMessage(value) { replies.push(value as SyncWorkerReply); } }], waitUntil(work) { waits.push(work); } });
  assert.equal(waits.length, claimed ? 1 : 0, "waitUntil must be attached synchronously");
  return { claimed, replies, done: Promise.all(waits) };
}
function background(host: SyncWorkerHost, key = "main") {
  const waits: Promise<unknown>[] = [];
  const claimed = host.handleSync({ tag: syncWorkerTag(key), waitUntil(work) { waits.push(work); } });
  assert.equal(waits.length, claimed ? 1 : 0);
  return { claimed, done: Promise.all(waits) };
}
const hostOptions = (openSession: CreateSyncWorkerHostOptions["openSession"]): CreateSyncWorkerHostOptions => ({ contractVersion: "notes/v1", replicaKeys: ["main"], openSession });

test("worker cold-opens and commits the full protocol cycle without a page", async () => {
  const database = createMemoryRecordDatabase({ streamId: "notes", schema, initialRows });
  const local = await openRecordReplica({ database, clientId: "client", model: recordModel });
  await local.enqueue({ operationId: "offline-edit", intent: createRecordIntent("Untitled", "  Worker accepted  ") });
  await local.close();
  const authority = createRecordSyncAuthority({ database: createMemoryRecordDatabase({ streamId: "notes", schema, initialRows }), model: recordModel, policy: recordPolicy });
  let opened = 0, disposed = 0;
  const host = createSyncWorkerHost(hostOptions(async () => {
    opened++;
    const replica = await openRecordReplica({ database, clientId: "client", model: recordModel });
    return { engine: await createSyncEngine({ replica, transport: { exchange: request => authority.synchronize(request, undefined) }, autoSync: false }), close() { disposed++; } };
  }));
  await background(host).done;
  const reopened = await openRecordReplica({ database, clientId: "client", model: recordModel });
  assert.equal((await reopened.get("notes", ["note-1"])).row!.title, "Worker accepted");
  assert.equal((await reopened.status()).pendingCount, 0);
  assert.equal((await reopened.readResolutions()).decisions.length, 1);
  assert.equal(opened, 1); assert.equal(disposed, 1);
  await reopened.close(); await host.close();
});

test("worker coalesces background and message events independently of closed reply ports", async () => {
  const release = deferred(), started = deferred<AbortSignal>(), calls: string[] = [];
  const host = createSyncWorkerHost(hostOptions(async (_key, { signal }) => {
    calls.push("open");
    return { engine: { async sync() { calls.push("sync"); started.resolve(signal); await release.promise; return progress; }, close() { calls.push("engine-close"); } }, close() { calls.push("database-drain"); } };
  }));
  const first = message(host, request(), { postMessage() { throw new Error("Page closed"); } });
  const signal = await started.promise;
  const second = background(host);
  assert.equal(signal.aborted, false);
  release.resolve(); await Promise.all([first.done, second.done]);
  assert.deepEqual(calls, ["open", "sync", "engine-close", "database-drain"]);
  await host.close();
});

test("worker rejects wrong contract, unknown keys and unsupported commands before opening", async () => {
  let opened = 0;
  const host = createSyncWorkerHost(hostOptions(() => { opened++; throw new Error("must not open"); }));
  for (const [data, expected] of [[request({ contractVersion: "wrong" }), "contract-mismatch"], [request({ replicaKey: "arbitrary-database" }), "unknown-replica"], [request({ command: "delete-database" }), "invalid-message"], [request({ version: 2 }), "unsupported-version"]]) {
    const event = message(host, data); await event.done; assert.equal(event.replies[0].error!.code, expected);
  }
  assert.equal(message(host, { type: "another-plugin" }).claimed, false);
  assert.equal(background(host, "unconfigured").claimed, false);
  assert.equal(opened, 0); await host.close();
});

test("worker times out a factory, bounds repeat opens and disposes its late session exactly once", async () => {
  const factory = deferred<SyncWorkerSession>(), calls: string[] = [];
  const host = createSyncWorkerHost({ ...hostOptions(() => factory.promise), maximumDurationMs: 15 });
  const event = message(host); await event.done;
  assert.equal(event.replies[0].error!.code, "timeout");
  const again = message(host); await again.done; assert.equal(again.replies[0].error!.code, "busy");
  factory.resolve({ engine: { async sync() { calls.push("unexpected-sync"); return progress; }, close() { calls.push("engine-close"); } }, close() { calls.push("database-close"); } });
  await until(() => calls.length === 2);
  assert.deepEqual(calls, ["engine-close", "database-close"]);
  await host.close();
});

test("worker close cancels owned opening and cleans a factory which ignores cancellation", async () => {
  const factory = deferred<SyncWorkerSession>(), entered = deferred<AbortSignal>(), calls: string[] = [];
  const host = createSyncWorkerHost(hostOptions((_key, { signal }) => { assert.ok(signal); entered.resolve(signal); return factory.promise; }));
  const event = message(host); const signal = await entered.promise;
  await host.close(); await event.done;
  assert.equal(signal.aborted, true); assert.equal(event.replies[0].error!.code, "closed");
  factory.resolve({ engine: { sync() { throw new Error("not reached"); }, close() { calls.push("engine"); } }, close() { calls.push("database"); } });
  await until(() => calls.length === 2);
  const after = message(host); await after.done; assert.equal(after.replies[0].error!.code, "closed");
});

test("worker access failure checks durable enablement, closes handles and suppresses browser retry", async () => {
  const calls: string[] = [], errors: unknown[] = [];
  const host = createSyncWorkerHost({ ...hostOptions(() => ({ assertEnabled() { throw new SyncTransportError("access", "signed out"); }, engine: { async sync() { calls.push("unexpected"); return progress; }, close() { calls.push("engine"); } }, close() { calls.push("database"); } })), onError: error => errors.push(error) });
  await background(host).done;
  assert.deepEqual(calls, ["engine", "database"]);
  assert.equal((errors[0] as SyncTransportError).code, "access");
  const event = message(host); await event.done; assert.equal(event.replies[0].error!.kind, "transport"); assert.equal(event.replies[0].error!.code, "access");
  await host.close();
});

test("worker transient sync failure remains retryable to the browser", async () => {
  const host = createSyncWorkerHost(hostOptions(() => ({ engine: { sync() { throw new SyncTransportError("network", "offline"); }, close() {} } })));
  await assert.rejects(background(host).done, error => error instanceof Error && "code" in error && error.code === "network");
  await host.close();
});

test("worker session disable signal aborts synchronization and drains owned resources", async () => {
  const disabled = new AbortController(), entered = deferred<AbortSignal>(), calls: string[] = [];
  const host = createSyncWorkerHost(hostOptions(() => ({ signal: disabled.signal, engine: { sync({ signal } = {}) { assert.ok(signal); entered.resolve(signal); return new Promise(() => {}); }, close() { calls.push("engine"); } }, close() { calls.push("drain"); } })));
  const event = message(host); const signal = await entered.promise;
  disabled.abort(); await event.done;
  assert.equal(signal.aborted, true); assert.deepEqual(calls, ["engine", "drain"]);
  assert.equal(event.replies[0].ok, false); await host.close();
});

test("worker cleanup closes the database even when engine disposal throws", async () => {
  let disposed = 0;
  const host = createSyncWorkerHost(hostOptions(() => ({ engine: { async sync() { return progress; }, close() { throw new Error("private cleanup detail"); } }, close() { disposed++; } })));
  const event = message(host); await event.done;
  assert.equal(disposed, 1); assert.equal(event.replies[0].error!.code, "execution-failed");
  assert.doesNotMatch(JSON.stringify(event.replies), /private cleanup/); await host.close();
});

test("worker hello reports cache readiness without opening a replica and forwards bounded sync overrides", async () => {
  let opened = 0, settings: SyncOptions | undefined;
  const host = createSyncWorkerHost({ ...hostOptions(() => { opened++; return { engine: { async sync(input) { settings = input; return progress; }, close() {} } }; }), isOfflineReady: () => true, maximumDurationMs: 100, syncOptions: { maximumRounds: 3 } });
  const hello = message(host, request({ command: "hello" })); await hello.done;
  assert.equal(hello.replies[0].shellReady, true); assert.equal(opened, 0);
  const event = message(host, request({ options: { maximumRounds: 1, maximumDurationMs: 10_000 } })); await event.done;
  assert.ok(settings); assert.equal(settings.maximumRounds, 1); assert.equal(settings.maximumDurationMs, 100);
  await host.close();
});

test("worker capacity includes timed-out unresolved factories across keys", async () => {
  const firstFactory = deferred<SyncWorkerSession>(), secondRun = deferred<SyncResult>(), entered = deferred();
  const host = createSyncWorkerHost({ contractVersion: "notes/v1", replicaKeys: ["one", "two", "three"], maximumConcurrentRuns: 2, maximumDurationMs: 20, openSession(key) {
    if (key === "one") return firstFactory.promise;
    return { engine: { sync() { entered.resolve(); return secondRun.promise; }, close() {} } };
  } });
  const first = message(host, request({ replicaKey: "one" })); await first.done;
  const second = message(host, request({ replicaKey: "two" })); await entered.promise;
  const third = message(host, request({ replicaKey: "three" })); await third.done;
  assert.equal(third.replies[0].error!.code, "busy");
  secondRun.resolve(progress); await second.done;
  firstFactory.resolve({ engine: { async sync() { return progress; }, close() {} } }); await tick(); await host.close();
});

test("worker keeps unresolved cleanup counted against its session budget", async () => {
  const cleanup = deferred();
  let opened = 0;
  const host = createSyncWorkerHost({ ...hostOptions(() => { opened++; return { engine: { async sync() { return progress; }, close() {} }, close() { return cleanup.promise; } }; }), cleanupTimeoutMs: 15 });
  const first = message(host); await first.done; assert.equal(first.replies[0].error!.code, "timeout");
  const second = message(host); await second.done; assert.equal(second.replies[0].error!.code, "busy"); assert.equal(opened, 1);
  cleanup.resolve(); await tick(); await host.close();
});

test("worker close releases a stalled cache-readiness handshake", async () => {
  const entered = deferred();
  const host = createSyncWorkerHost({ ...hostOptions(() => { throw new Error("not opened"); }), isOfflineReady() { entered.resolve(); return new Promise(() => {}); } });
  const event = message(host, request({ command: "hello" }));
  await entered.promise; await host.close(); await event.done;
  assert.equal(event.replies[0].error!.code, "closed");
});
