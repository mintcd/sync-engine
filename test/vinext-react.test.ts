import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { defineCrudModel } from "@mintcd/sync-engine/records";
import type { SyncEngineSnapshot } from "@mintcd/sync-engine/client";
import type { PwaWorkerSnapshot } from "@mintcd/sync-engine/pwa/client";
import { createVinextSyncClient } from "@mintcd/sync-engine-vinext/react";
import { createSyncConfig } from "@mintcd/sync-engine-vinext";
import type { SyncClientConfig } from "@mintcd/sync-engine-vinext";

const { createVinextSyncStore } = await import(pathToFileURL(resolve("packages/vinext/dist/react-store.js")).href) as typeof import("../packages/vinext/dist/react-store.js");
const settle = () => new Promise<void>(done => setImmediate(done));
const execute = promisify(execFile);
function fakeEngine() {
  let snapshot: SyncEngineSnapshot = {
    phase: "idle", replica: { streamId: "alice/notes", clientId: "alice", revision: 0, confirmedSequence: 0, headSequence: 0, nextClientSequence: 1, pendingCount: 0, acceptedAwaitingCount: 0, resolutionCount: 0 },
  };
  let worker: PwaWorkerSnapshot = { availability: "unavailable", phase: "idle", shellReady: false };
  const listeners = new Set<(snapshot: SyncEngineSnapshot) => void>();
  const workerListeners = new Set<(snapshot: PwaWorkerSnapshot) => void>();
  let closeCount = 0;
  return {
    get closeCount() { return closeCount; },
    getSnapshot: () => snapshot,
    getWorkerSnapshot: () => worker,
    subscribe(listener: (snapshot: SyncEngineSnapshot) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeWorker(listener: (snapshot: PwaWorkerSnapshot) => void) { workerListeners.add(listener); return () => { workerListeners.delete(listener); }; },
    emit(value: SyncEngineSnapshot) { snapshot = value; for (const listener of listeners) listener(snapshot); },
    emitWorker(value: PwaWorkerSnapshot) { worker = value; for (const listener of workerListeners) listener(worker); },
    async close() { ++closeCount; snapshot = { ...snapshot, phase: "closed" }; for (const listener of listeners) listener(snapshot); },
  };
}

test("Vinext store opens on subscription, survives StrictMode and closes after its final consumer", async () => {
  const opened: ReturnType<typeof fakeEngine>[] = [];
  const store = createVinextSyncStore(async () => { const engine = fakeEngine(); opened.push(engine); return engine; });
  assert.equal(opened.length, 0);
  assert.equal(store.getSnapshot().phase, "opening");
  const probe = store.subscribe(() => undefined);
  probe();
  const first = store.subscribe(() => undefined);
  const second = store.subscribe(() => undefined);
  await settle();
  assert.equal(opened.length, 1);
  assert.equal(store.getSnapshot().engine, opened[0]);
  assert.equal(store.getSnapshot(), store.getSnapshot());
  first();
  await settle();
  assert.equal(opened[0]!.closeCount, 0);
  second(); second();
  await settle();
  assert.equal(opened[0]!.closeCount, 1);
  const remount = store.subscribe(() => undefined);
  await settle();
  assert.equal(opened.length, 2);
  assert.equal(store.getSnapshot().engine, opened[1]);
  remount();
  await settle();
  assert.equal(opened[1]!.closeCount, 1);
});

test("Vinext store drains an asynchronous open after unmount before opening its replacement", async () => {
  let resolveOpen!: (engine: ReturnType<typeof fakeEngine>) => void;
  const firstEngine = fakeEngine();
  const replacement = fakeEngine();
  let opens = 0;
  const store = createVinextSyncStore(() => ++opens === 1 ? new Promise<ReturnType<typeof fakeEngine>>(done => { resolveOpen = done; }) : Promise.resolve(replacement));
  const phases: string[] = [];
  const first = store.subscribe(() => { phases.push(store.getSnapshot().phase); });
  await settle();
  first();
  await settle();
  const second = store.subscribe(() => undefined);
  await settle();
  assert.equal(opens, 1);
  resolveOpen(firstEngine);
  await settle();
  assert.equal(firstEngine.closeCount, 1);
  assert.equal(opens, 2);
  assert.equal(store.getSnapshot().engine, replacement);
  assert.deepEqual(phases, ["opening"]);
  second();
  await settle();
});

test("Vinext store exposes sync, worker and session failures without repeatedly opening", async () => {
  const engine = fakeEngine();
  let opens = 0;
  const store = createVinextSyncStore(async () => { ++opens; return engine; });
  const first = store.subscribe(() => undefined);
  await settle();
  const networkError = new Error("offline");
  engine.emit({ ...engine.getSnapshot(), phase: "error", lastError: networkError });
  assert.equal(store.getSnapshot().phase, "ready");
  assert.equal(store.getSnapshot().error, networkError);
  const workerError = new Error("worker failed");
  engine.emitWorker({ ...engine.getWorkerSnapshot(), phase: "error", lastError: workerError });
  assert.equal(store.getSnapshot().error, workerError);
  engine.emit({ ...engine.getSnapshot(), phase: "closed" });
  assert.equal(store.getSnapshot().phase, "error");
  assert.equal(store.getSnapshot().engine, undefined);
  const second = store.subscribe(() => undefined);
  await settle();
  assert.equal(opens, 1);
  first(); second();
  await settle();
});

test("Vinext store keeps opening failures observable until all consumers leave", async () => {
  const failure = new Error("storage unavailable");
  let opens = 0;
  const store = createVinextSyncStore(async () => { if (++opens === 1) throw failure; return fakeEngine(); });
  const first = store.subscribe(() => undefined);
  await settle();
  assert.equal(store.getSnapshot().phase, "error");
  assert.equal(store.getSnapshot().error, failure);
  const second = store.subscribe(() => undefined);
  await settle();
  assert.equal(opens, 1);
  first(); second();
  await settle();
  const remount = store.subscribe(() => undefined);
  await settle();
  assert.equal(opens, 2);
  assert.equal(store.getSnapshot().phase, "ready");
  remount();
  await settle();
});

test("Vinext store logout closes a pending open and prevents a still-mounted config from restarting", async () => {
  const engine = fakeEngine();
  let resolveOpen!: (engine: ReturnType<typeof fakeEngine>) => void;
  let opens = 0;
  const store = createVinextSyncStore(() => { ++opens; return new Promise<ReturnType<typeof fakeEngine>>(done => { resolveOpen = done; }); });
  const first = store.subscribe(() => undefined);
  await settle();
  const reason = new Error("logged out");
  const stopped = store.stop(reason);
  assert.equal(store.getSnapshot().error, reason);
  resolveOpen(engine);
  await stopped;
  const second = store.subscribe(() => undefined);
  await settle();
  assert.equal(opens, 1);
  assert.equal(engine.closeCount, 1);
  assert.equal(store.getSnapshot().phase, "error");
  first(); second();
  await settle();
});

const model = defineCrudModel({ contractVersion: "notes/1", collections: { notes: { fields: { id: { type: "string" }, title: { type: "string" } }, primaryKey: ["id"] } } } as const);
const runtime = { appId: "notes", endpoint: "/api/sync", contractVersion: "notes/1", replicaKeys: ["main"], pwa: false };

test("Vinext client config captures frozen options and validates without accessing browser storage", () => {
  const options = { accountId: "alice", streamId: "alice/notes", syncOptions: { maximumRounds: 2, retry: { maximumRetries: 1 } } };
  const config = createSyncConfig(options);
  options.accountId = "bob";
  options.syncOptions.maximumRounds = 9;
  options.syncOptions.retry.maximumRetries = 8;
  assert.equal(config.accountId, "alice");
  assert.equal(config.syncOptions!.maximumRounds, 2);
  assert.equal(config.syncOptions!.retry!.maximumRetries, 1);
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.syncOptions));
  assert.ok(Object.isFrozen(config.syncOptions!.retry));
  assert.equal(createSyncConfig({ accountId: "alice", streamId: "alice/notes", deploymentVersion: "2026-10-18_build-uuid" }).deploymentVersion, "2026-10-18_build-uuid");
  for (const deploymentVersion of ["", "invalid version", "x".repeat(129)]) assert.throws(() => createSyncConfig({ accountId: "alice", streamId: "alice/notes", deploymentVersion }), /deploymentVersion/);
  assert.throws(() => createSyncConfig({ accountId: "", streamId: "alice/notes" }), /required/);
  assert.throws(() => createSyncConfig({ accountId: "alice", streamId: "alice/notes", syncOptions: { maximumRounds: 0 } }), /maximumRounds/);
});

test("Vinext package config works without React or browser globals through root and client exports", async () => {
  const loader = `data:text/javascript,${encodeURIComponent(`export async function resolve(specifier, context, next) {
    if (/^react(?:[-/]|$)/.test(specifier)) throw new Error('React must stay unloaded for package configuration');
    return next(specifier, context);
  }`)}`;
  const code = `import assert from 'node:assert/strict';
for (const key of ['indexedDB', 'navigator', 'window', 'document', 'location']) {
  Object.defineProperty(globalThis, key, { configurable: true, get() { throw new Error('Browser global accessed: ' + key); } });
}
const root = await import('@mintcd/sync-engine-vinext');
const client = await import('@mintcd/sync-engine-vinext/client');
assert.equal(root.createSyncConfig, client.createSyncConfig);
for (const create of [root.createSyncConfig, client.createSyncConfig]) {
  const config = create({ accountId: 'alice', streamId: 'alice/notes' });
  assert.equal(config.accountId, 'alice');
  assert.equal(config.replicaKey, 'main');
  assert.ok(Object.isFrozen(config));
}
console.log('configuration available without React or browser globals');`;
  const result = await execute(process.execPath, ["--no-warnings", "--experimental-loader", loader, "--input-type=module", "--eval", code], { cwd: process.cwd() });
  assert.equal(result.stdout.trim(), "configuration available without React or browser globals");
});

test("Vinext hook server rendering returns opening or idle without opening a database", () => {
  const client = createVinextSyncClient(model, runtime);
  const config = createSyncConfig({ accountId: "alice", streamId: "alice/notes" });
  function Opening() {
    const state = client.useSyncEngine(config);
    assert.equal(typeof state.logoutSync, "function");
    return createElement("span", null, state.phase);
  }
  function Idle() {
    const state = client.useSyncEngine(null);
    assert.equal(typeof state.logoutSync, "function");
    return createElement("span", null, state.phase);
  }
  assert.equal(renderToString(createElement(Opening)), "<span>opening</span>");
  assert.equal(renderToString(createElement(Idle)), "<span>idle</span>");
  const other = createVinextSyncClient(model, runtime);
  function SharedConfig() { return createElement("span", null, other.useSyncEngine(config).phase); }
  assert.equal(renderToString(createElement(SharedConfig)), "<span>opening</span>");
});

test("Vinext hooks require a package config and validate each application's declared replica keys", () => {
  const client = createVinextSyncClient(model, runtime);
  const undeclared = createSyncConfig({ accountId: "alice", streamId: "alice/notes", replicaKey: "other" });
  function Undeclared() { return createElement("span", null, client.useSyncEngine(undeclared).phase); }
  assert.throws(() => renderToString(createElement(Undeclared)), /not declared/);
  const forged = { accountId: "alice", streamId: "alice/notes" } as SyncClientConfig;
  function Forged() { return createElement("span", null, client.useSyncEngine(forged).phase); }
  assert.throws(() => renderToString(createElement(Forged)), /createSyncConfig/);
});
