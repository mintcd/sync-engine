import { resolve } from "node:path";
import { SyncError } from "@mintcd/sync-engine";
import type { VinextClientOptions } from "@mintcd/sync-engine-vinext/client";
import type { PwaReplicaRegistration } from "@mintcd/sync-engine/pwa/registry";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createSyncEngine } from "@mintcd/sync-engine/client";
import { openIndexedDbRecordDatabase } from "@mintcd/sync-engine/adapters/indexeddb";
import { createMemoryRecordDatabase } from "@mintcd/sync-engine/adapters/memory";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { createCrudPolicy, crudCollections, exportRecordBootstrap, openRecordReplica, defineCrudModel } from "@mintcd/sync-engine/records";
import { createVinextSyncEngine, logoutVinextSync } from "@mintcd/sync-engine-vinext/client";
import { createVinextWorkerOptions } from "@mintcd/sync-engine-vinext/worker";
const { initializeVinextReplica, openRegistry } = await import(pathToFileURL(resolve("packages/vinext/dist/session.js")).href) as typeof import("../packages/vinext/dist/session.js");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
type LockMode = "shared" | "exclusive";
interface LockOptions { mode?: LockMode; signal?: AbortSignal }
interface LockItem { mode: LockMode; run(): void; clean(): void }
interface LockState { active: LockItem[]; waiting: LockItem[] }
// Dependency double supporting both Web Locks overloads, shared holders and a
// deterministic scheduling boundary before the next shared lease is queued.
class Locks {
  entries = new Map<string, LockState>();
  beforeNextShared: (() => Promise<void>) | undefined;
  request<Value>(name: string, callback: () => Value | Promise<Value>): Promise<Value>;
  request<Value>(name: string, options: LockOptions, callback: () => Value | Promise<Value>): Promise<Value>;
  async request<Value>(name: string, optionsOrCallback: LockOptions | (() => Value | Promise<Value>), callback?: () => Value | Promise<Value>): Promise<Value> {
    const options = typeof optionsOrCallback === "function" ? { mode: "exclusive" as const } : optionsOrCallback;
    const run = typeof optionsOrCallback === "function" ? optionsOrCallback : callback;
    assert.ok(run);
    if (options.mode === "shared" && this.beforeNextShared) {
      const intercept = this.beforeNextShared; this.beforeNextShared = undefined;
      await intercept();
    }
    const state = this.entries.get(name) ?? { active: [], waiting: [] };
    this.entries.set(name, state);
    return new Promise<Value>((resolve, reject) => {
      const finish = (settle: () => void) => {
        state.active.splice(state.active.indexOf(item), 1); this.pump(state); settle();
      };
      const item: LockItem = {
        mode: options.mode ?? "exclusive",
        run: () => { void Promise.resolve().then(run).then(value => finish(() => resolve(value)), error => finish(() => reject(error))); },
        clean: () => options.signal?.removeEventListener("abort", abort),
      };
      const abort = () => {
        const index = state.waiting.indexOf(item);
        if (index >= 0) { state.waiting.splice(index, 1); item.clean(); reject(options.signal?.reason); this.pump(state); }
      };
      if (options.signal?.aborted) { reject(options.signal.reason); return; }
      options.signal?.addEventListener("abort", abort, { once: true });
      state.waiting.push(item); this.pump(state);
    });
  }
  pump(state: LockState) {
    while (state.waiting.length) {
      const next = state.waiting[0];
      if (state.active.length && (next.mode === "exclusive" || state.active.some(item => item.mode === "exclusive"))) return;
      state.waiting.shift(); state.active.push(next); next.clean();
      next.run();
      if (next.mode === "exclusive") return;
    }
  }
  get activeCount() { return [...this.entries.values()].reduce((count, state) => count + state.active.length, 0); }
  get waitingCount() { return [...this.entries.values()].reduce((count, state) => count + state.waiting.length, 0); }
}
const model = defineCrudModel({ contractVersion: "package-sessions/1", collections: { notes: {
  fields: { id: { type: "string" }, title: { type: "string" } }, primaryKey: ["id"], indexes: { byTitle: ["title"] },
} } });
type SessionEngine = Awaited<ReturnType<typeof createVinextSyncEngine<typeof model.definition>>>;
const alice = { accountId: "alice", streamId: "alice/notes", autoSync: false };

function environment(t: TestContext) {
  const indexedDB = new IDBFactory();
  const locks = new Locks();
  const opened: string[] = [], connections = new Set<IDBDatabase>(), engines = new Set<SessionEngine>();
  const nativeOpen = indexedDB.open.bind(indexedDB);
  indexedDB.open = (...arguments_) => {
    opened.push(arguments_[0]);
    const request = nativeOpen(...arguments_);
    request.addEventListener("success", () => {
      const database = request.result, close = database.close.bind(database);
      connections.add(database);
      database.close = () => { connections.delete(database); close(); };
    });
    return request;
  };
  const channels = new Map<string, Set<Channel>>();
  class Channel {
    listeners = new Set<(event: { data: unknown }) => void>();
    constructor(readonly name: string) { const peers = channels.get(name) ?? new Set<Channel>(); channels.set(name, peers); peers.add(this); }
    addEventListener(_type: "message", listener: (event: { data: unknown }) => void) { this.listeners.add(listener); }
    postMessage(data: unknown) { for (const peer of channels.get(this.name) ?? []) if (peer !== this) for (const listener of peer.listeners) listener({ data: structuredClone(data) }); }
    close() { channels.get(this.name)?.delete(this); }
  }
  const replacements = { indexedDB, IDBKeyRange, navigator: { locks }, location: { origin: "https://app.example" }, BroadcastChannel: Channel,
    fetch: async () => { throw new Error("Session lifecycle tests must not perform network requests."); },
  };
  const originals = Object.fromEntries(Object.keys(replacements).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(replacements)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const config = { appId: `session_${crypto.randomUUID().replaceAll("-", "")}`, endpoint: "/api/sync", contractVersion: model.contractVersion, replicaKeys: ["main"], pwa: false };
  const create = async (options: VinextClientOptions) => { const engine = await createVinextSyncEngine(model, config, options); engines.add(engine); return engine; };
  const descriptor = async () => {
    const registry = await openRegistry(config);
    try { const registration = await registry.get("main"); assert.ok(registration); return registration; } finally { registry.close(); }
  };
  t.after(async () => {
    try {
      await Promise.all([...engines].map(engine => engine.close()));
      assert.equal(locks.activeCount, 0, "Every replica lease and bootstrap lock must be released");
      assert.equal(locks.waitingCount, 0, "No lock request may leak after success or failure");
      assert.equal(connections.size, 0, "Every IndexedDB connection must close");
    } finally {
      for (const [name, original] of Object.entries(originals)) {
        if (original) Object.defineProperty(globalThis, name, original);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  });
  return { indexedDB, locks, opened, config, create, descriptor, network(fetch: typeof globalThis.fetch) { Object.defineProperty(globalThis, "fetch", { value: fetch, configurable: true, writable: true }); } };
}
function deleteDatabase(indexedDB: IDBFactory, name: string) {
  return new Promise<void>((resolve, reject) => {
    const deletion = indexedDB.deleteDatabase(name);
    deletion.onsuccess = () => resolve(); deletion.onerror = () => reject(deletion.error);
    deletion.onblocked = () => reject(new Error("Test replica connection leaked across deletion."));
  });
}

test("client account and stream validation occurs after the lease is acquired and before opening its database", { timeout: 10_000 }, async t => {
  for (const next of [{ accountId: "bob", streamId: "bob/notes" }, { accountId: "alice", streamId: "alice/other" }]) {
    await t.test(`switch to ${next.accountId}:${next.streamId}`, async t => {
      const setup = environment(t);
      const first = await setup.create({ ...alice, initialize: true });
      await first.close();
      const replacement = await openRegistry(setup.config);
      let newDescriptor: PwaReplicaRegistration | undefined;
      let readsAfterSwitch = 0;
      try {
        const intercepted = deferred();
        setup.locks.beforeNextShared = async () => {
          await replacement.disable("main");
          await initializeVinextReplica(model, setup.config, replacement, { ...next, initialize: true });
          newDescriptor = await replacement.get("main");
          readsAfterSwitch = setup.opened.length;
          intercepted.resolve();
        };
        const opening = setup.create(alice);
        const rejected = assert.rejects(opening, /active account or stream changed/i);
        await intercepted.promise;
        await rejected;
        assert.ok(newDescriptor);
        assert.equal(newDescriptor.accountId, next.accountId);
        assert.equal(newDescriptor.streamId, next.streamId);
        assert.equal(setup.opened.slice(readsAfterSwitch).includes(newDescriptor.databaseName), false, "A stale caller must not open the replacement account's database");
        assert.equal(setup.locks.activeCount, 0);
        assert.equal(setup.locks.waitingCount, 0);
      } finally { replacement.close(); }
    });
  }
});

test("logout preserves pending edits and explicit same-account sign-in resumes the original client identity", { timeout: 5_000 }, async t => {
  const setup = environment(t);
  const first = await setup.create({ ...alice, initialize: true });
  const receipt = await first.from("notes").insert({ id: "n1", title: "Offline" }, { operationId: "pending" });
  const before = await setup.descriptor();
  await first.close();
  await logoutVinextSync(setup.config);
  assert.equal((await setup.descriptor()).enabled, false);
  await assert.rejects(setup.create(alice), /not initialized/i);
  const resumed = await setup.create({ ...alice, initialize: true });
  const after = await setup.descriptor();
  assert.equal(after.databaseName, before.databaseName);
  assert.equal(after.clientId, before.clientId);
  assert.equal((await resumed.status()).replica.pendingCount, 1);
  assert.equal((await resumed.status()).replica.nextClientSequence, 2);
  assert.equal((await resumed.from("notes").get(["n1"])).row?.title, "Offline");
  const next = await resumed.from("notes").update(["n1"], { title: "Next" }, { operationId: "next" });
  assert.equal(next.clientId, receipt.clientId);
  assert.equal(next.clientSequence, 2);
});

test("missing enabled replica storage rejects recovery and never resets its client sequence", { timeout: 5_000 }, async t => {
  const setup = environment(t);
  const engine = await setup.create({ ...alice, initialize: true });
  await engine.from("notes").insert({ id: "n1", title: "Pending" }, { operationId: "one" });
  const before = await setup.descriptor();
  await engine.close();
  await deleteDatabase(setup.indexedDB, before.databaseName);
  await assert.rejects(setup.create(alice), error => error instanceof SyncError && error.code === "corrupt-state");
  const after = await setup.descriptor();
  assert.equal(after.clientId, before.clientId);
  assert.equal(after.databaseName, before.databaseName);
  assert.equal((await setup.indexedDB.databases()).some(database => database.name === before.databaseName), false, "Failed recovery must not create an empty replacement database");
});

test("deleted disabled storage requires an explicit fresh start before allocating a new replica identity", { timeout: 5_000 }, async t => {
  const setup = environment(t);
  const first = await setup.create({ ...alice, initialize: true });
  await first.from("notes").insert({ id: "n1", title: "Pending" }, { operationId: "pending" });
  const before = await setup.descriptor();
  await first.close();
  await logoutVinextSync(setup.config, { deleteData: true });
  await assert.rejects(setup.create({ ...alice, initialize: true }), error => error instanceof SyncError && error.code === "corrupt-state");
  assert.equal((await setup.descriptor()).enabled, false);
  assert.equal((await setup.descriptor()).clientId, before.clientId);
  await assert.rejects(setup.create({ ...alice, freshStart: true }), /not initialized/i);
  const fresh = await setup.create({ ...alice, initialize: true, freshStart: true });
  const after = await setup.descriptor();
  assert.notEqual(after.clientId, before.clientId);
  assert.notEqual(after.databaseName, before.databaseName);
  assert.equal((await fresh.status()).replica.pendingCount, 0);
  assert.equal((await fresh.status()).replica.nextClientSequence, 1);
  assert.equal((await fresh.from("notes").get(["n1"])).row, undefined);
});


async function snapshotAuthority(t: TestContext) {
  const database = createMemoryRecordDatabase({ streamId: alice.streamId, schema: model.schema });
  const authority = createRecordSyncAuthority({ database, model, policy: createCrudPolicy(model) });
  const source = await createSyncEngine({ replica: await openRecordReplica({ database: createMemoryRecordDatabase({ streamId: alice.streamId, schema: model.schema }), clientId: "server-writer", model }), collections: crudCollections(model), transport: { exchange: request => authority.synchronize(request, undefined) }, autoSync: false });
  t.after(() => source.close());
  await source.from("notes").insert({ id: "n1", title: "D1 materialized" }, { operationId: "initial" });
  await source.sync();
  return { source, snapshot: () => exportRecordBootstrap({ database, model }), authority };
}

test("deployment bootstrap installs materialized data, resumes the same build and rebuilds on every different build without resetting authority history", { timeout: 10_000 }, async t => {
  const setup = environment(t);
  const server = await snapshotAuthority(t);
  let bootstraps = 0;
  setup.network(async (input, init) => {
    const url = new URL(String(input));
    if (url.searchParams.get("bootstrap") === "1") {
      ++bootstraps;
      assert.equal(init?.method, "POST");
      assert.equal(url.searchParams.get("streamId"), alice.streamId);
      assert.equal(url.searchParams.get("contractVersion"), model.contractVersion);
      assert.equal(init.credentials, "same-origin"); assert.equal(init.cache, "no-store"); assert.equal(init.redirect, "error");
      return Response.json(await server.snapshot(), { headers: { "cache-control": "no-store" } });
    }
    return Response.json(await server.authority.synchronize(JSON.parse(String(init?.body)), undefined));
  });
  const first = await setup.create({ ...alice, initialize: true, deploymentVersion: "build-one" });
  assert.equal((await first.from("notes").get(["n1"])).row?.title, "D1 materialized");
  assert.equal((await first.status()).replica.confirmedSequence, 1);
  const initial = await setup.descriptor();
  await first.close();
  const resumed = await setup.create({ ...alice, deploymentVersion: "build-one" });
  assert.equal((await resumed.status()).replica.clientId, initial.clientId);
  assert.equal(bootstraps, 1, "the same deployment resumes offline without a new snapshot");
  // Keep this owner open: replacement must invalidate, close and drain it.
  await server.source.from("notes").update(["n1"], { title: "Next deployment" }, { operationId: "remote-update" });
  await server.source.sync();
  const second = await setup.create({ ...alice, deploymentVersion: "build-two" });
  const next = await setup.descriptor();
  assert.notEqual(next.clientId, initial.clientId); assert.notEqual(next.databaseName, initial.databaseName);
  assert.equal(next.deploymentVersion, "build-two");
  assert.equal((await second.status()).replica.confirmedSequence, 2);
  assert.equal((await second.from("notes").get(["n1"])).row?.title, "Next deployment");
  await second.from("notes").update(["n1"], { title: "Local after snapshot" }, { operationId: "new-client-update" });
  await second.sync();
  assert.equal((await second.status()).replica.pendingCount, 0);
  assert.equal((await second.status()).replica.confirmedSequence, 3);
  await second.close();
  const third = await setup.create({ ...alice, deploymentVersion: "build-three" });
  assert.equal((await third.from("notes").get(["n1"])).row?.title, "Local after snapshot");
  assert.equal((await third.status()).replica.confirmedSequence, 3);
  assert.notEqual((await third.status()).replica.clientId, next.clientId);
  assert.equal(bootstraps, 3);
  assert.equal((await setup.indexedDB.databases()).some(database => database.name === initial.databaseName), true, "retained stores are never silently deleted during deployment bootstrap");
});

test("workers resume the enabled deployment when page options override the generated fallback marker", { timeout: 10_000 }, async t => {
  const setup = environment(t);
  const server = await snapshotAuthority(t);
  const runtime = Object.assign(setup.config, { deploymentVersion: "generated-fallback", pwa: true });
  let bootstraps = 0;
  setup.network(async (input, init) => {
    if (new URL(String(input)).searchParams.get("bootstrap") === "1") { ++bootstraps; assert.equal(init?.method, "POST"); return Response.json(await server.snapshot()); }
    return Response.json(await server.authority.synchronize(JSON.parse(String(init?.body)), undefined));
  });
  const page = await setup.create({ ...alice, initialize: true, deploymentVersion: "runtime-override" });
  const registered = await setup.descriptor();
  assert.equal(registered.deploymentVersion, "runtime-override");
  await server.source.from("notes").update(["n1"], { title: "Worker increment after bootstrap" }, { operationId: "worker-increment" });
  await server.source.sync();
  const worker = await createVinextWorkerOptions(model, runtime).openSession("main", { signal: new AbortController().signal });
  try {
    await worker.assertEnabled?.();
    const result = await worker.engine.sync();
    assert.equal(result.status.clientId, registered.clientId);
    assert.equal(result.status.confirmedSequence, 2);
    assert.equal((await page.from("notes").get(["n1"])).row?.title, "Worker increment after bootstrap");
    assert.equal(bootstraps, 1, "workers must resume the page-selected replica without bootstrapping another deployment");
    assert.deepEqual(await setup.descriptor(), registered);
  } finally { await worker.engine.close(); await worker.close?.(); }
});

test("offline, denied and invalid deployment snapshots leave the previous registration and identity recoverable", { timeout: 10_000 }, async t => {
  const setup = environment(t);
  const server = await snapshotAuthority(t);
  const first = await setup.create({ ...alice, initialize: true });
  await first.close();
  const before = await setup.descriptor();
  const valid = await server.snapshot();
  for (const failure of ["offline", "denied", "truncated", "other-stream", "oversized", "redirected"] as const) {
    setup.network(async () => {
      if (failure === "offline") throw new TypeError("Offline");
      if (failure === "denied") return new Response(null, { status: 401 });
      if (failure === "redirected") { const response = Response.json(valid); Object.defineProperty(response, "redirected", { value: true }); return response; }
      if (failure === "oversized") return new Response("{}", { headers: { "content-type": "application/json", "content-length": String(9 * 1024 * 1024) } });
      return Response.json(failure === "other-stream" ? { ...valid, streamId: "bob/notes" } : { ...valid, rows: [] });
    });
    await assert.rejects(setup.create({ ...alice, deploymentVersion: "new-build" }));
    assert.deepEqual(await setup.descriptor(), before, `${failure} must fail before publishing or disabling the previous registration`);
    const old = await setup.create(alice);
    assert.equal((await old.status()).replica.clientId, before.clientId);
    await old.close();
  }
  setup.network(async () => Response.json(valid));
  const recovered = await setup.create({ ...alice, deploymentVersion: "new-build" });
  assert.equal((await recovered.from("notes").get(["n1"])).row?.title, "D1 materialized");
  assert.notEqual((await recovered.status()).replica.clientId, before.clientId);
});

test("deployment replacement blocks pending edits after draining owners and restores the old replica intact", { timeout: 10_000 }, async t => {
  const setup = environment(t);
  const server = await snapshotAuthority(t);
  setup.network(async () => Response.json(await server.snapshot()));
  const first = await setup.create({ ...alice, initialize: true, deploymentVersion: "old-build" });
  await first.from("notes").update(["n1"], { title: "Unsynced local edit" }, { operationId: "offline-change" });
  const before = await setup.descriptor();
  await assert.rejects(setup.create({ ...alice, deploymentVersion: "new-build" }), /unsynced edits.*retained/i);
  const retained = await setup.descriptor();
  assert.equal(retained.enabled, true); assert.equal(retained.clientId, before.clientId); assert.equal(retained.databaseName, before.databaseName); assert.equal(retained.deploymentVersion, "old-build");
  const resumed = await setup.create({ ...alice, deploymentVersion: "old-build" });
  assert.equal((await resumed.status()).replica.pendingCount, 1);
  assert.equal((await resumed.from("notes").get(["n1"])).row?.title, "Unsynced local edit");
  const receipt = await resumed.from("notes").update(["n1"], { title: "Still retained" }, { operationId: "next-offline-change" });
  assert.equal(receipt.clientId, before.clientId); assert.equal(receipt.clientSequence, 2);
});

test("deployment versions are validated before opening storage or fetching a snapshot", { timeout: 5_000 }, async t => {
  const setup = environment(t);
  for (const deploymentVersion of ["", "has spaces", "x".repeat(129)]) await assert.rejects(setup.create({ ...alice, initialize: true, deploymentVersion }), /Invalid deploymentVersion/);
  assert.equal(setup.opened.filter(name => !name.endsWith(":registry")).length, 0);
});


test("explicit fresh-start deployment replacement still invalidates and drains existing open sessions", { timeout: 10_000 }, async t => {
  const setup = environment(t);
  const server = await snapshotAuthority(t);
  setup.network(async () => Response.json(await server.snapshot()));
  const first = await setup.create({ ...alice, initialize: true, deploymentVersion: "old-build" });
  const before = await setup.descriptor();
  const replacement = await setup.create({ ...alice, deploymentVersion: "new-build", freshStart: true });
  assert.notEqual((await replacement.status()).replica.clientId, before.clientId);
  await first.close();
});


test("ambiguous registry publication failure never deletes an already-enabled candidate replica", { timeout: 10_000 }, async t => {
  const setup = environment(t);
  const server = await snapshotAuthority(t);
  setup.network(async () => Response.json(await server.snapshot()));
  const registry = await openRegistry(setup.config);
  try {
    const failing = { ...registry, async enable(...args: Parameters<typeof registry.enable>) {
      await registry.enable(...args);
      throw new Error("injected post-commit failure");
    } };
    await assert.rejects(initializeVinextReplica(model, setup.config, failing, { ...alice, initialize: true, deploymentVersion: "new-build" }), /post-commit/);
    const registration = await registry.get("main");
    assert.ok(registration?.enabled);
    const recovered = await setup.create({ ...alice, deploymentVersion: "new-build" });
    assert.equal((await recovered.status()).replica.clientId, registration.clientId);
    assert.equal((await recovered.from("notes").get(["n1"])).row?.title, "D1 materialized");
  } finally { registry.close(); }
});


test("switching accounts or streams cannot orphan a retained offline outbox after logout", { timeout: 10_000 }, async t => {
  for (const next of [{ accountId: "bob", streamId: "bob/notes" }, { accountId: "alice", streamId: "alice/other" }]) {
    await t.test(`switch to ${next.accountId}:${next.streamId}`, async t => {
      const setup = environment(t);
      const server = await snapshotAuthority(t);
      const first = await setup.create({ ...alice, initialize: true });
      const receipt = await first.from("notes").insert({ id: "offline-only", title: "Retained account work" }, { operationId: "retained-account-edit" });
      await first.close();
      await logoutVinextSync(setup.config);
      const before = await setup.descriptor();
      await assert.rejects(setup.create({ ...next, initialize: true, autoSync: false }), /previous local replica has unsynced edits.*previous account.*retained/i);
      const retained = await setup.descriptor();
      assert.equal(retained.enabled, false); assert.equal(retained.accountId, before.accountId); assert.equal(retained.streamId, before.streamId);
      assert.equal(retained.clientId, before.clientId); assert.equal(retained.databaseName, before.databaseName);
      const recovered = await setup.create({ ...alice, initialize: true });
      assert.equal((await recovered.status()).replica.clientId, receipt.clientId);
      assert.equal((await recovered.status()).replica.pendingCount, 1);
      assert.equal((await recovered.from("notes").get(["offline-only"])).row?.title, "Retained account work");
      setup.network(async (_input, init) => Response.json(await server.authority.synchronize(JSON.parse(String(init?.body)), undefined)));
      await recovered.sync();
      assert.equal((await recovered.status()).replica.pendingCount, 0);
      await recovered.close();
      await logoutVinextSync(setup.config);
      const switched = await setup.create({ ...next, initialize: true, autoSync: false });
      assert.notEqual((await switched.status()).replica.clientId, receipt.clientId);
      assert.equal((await switched.from("notes").get(["offline-only"])).row, undefined);
      assert.equal((await setup.descriptor()).accountId, next.accountId);
      assert.equal((await setup.descriptor()).streamId, next.streamId);
    });
  }
});

test("account switching also preserves accepted edits still awaiting their canonical page", { timeout: 10_000 }, async t => {
  const setup = environment(t);
  const server = await snapshotAuthority(t);
  await server.source.from("notes").update(["n1"], { title: "Remote head" }, { operationId: "remote-head" });
  await server.source.sync();
  const first = await setup.create({ ...alice, initialize: true });
  await first.from("notes").insert({ id: "accepted-local", title: "Accepted but awaiting" }, { operationId: "accepted-local-edit" });
  const before = await setup.descriptor();
  await first.close();
  const database = await openIndexedDbRecordDatabase({ name: before.databaseName, streamId: alice.streamId, schema: model.schema, requireExisting: true });
  const replica = await openRecordReplica({ database, clientId: before.clientId, model, requireExisting: true });
  try {
    const request = await replica.prepareSyncRequest({ maximumEntries: 1 });
    await replica.reconcile(await server.authority.synchronize(request, undefined));
    assert.equal((await replica.status()).pendingCount, 0);
    assert.equal((await replica.status()).acceptedAwaitingCount, 1);
  } finally { await replica.close(); await database.closeAndDrain(); }
  await logoutVinextSync(setup.config);
  await assert.rejects(setup.create({ accountId: "bob", streamId: "bob/notes", initialize: true, autoSync: false }), /previous local replica has unsynced edits/);
  const recovered = await setup.create({ ...alice, initialize: true });
  assert.equal((await recovered.status()).replica.clientId, before.clientId);
  assert.equal((await recovered.status()).replica.acceptedAwaitingCount, 1);
  assert.equal((await recovered.from("notes").get(["accepted-local"])).row?.title, "Accepted but awaiting");
});


test("a deployment can replace a settled old schema while pending old-schema work still blocks safely", { timeout: 10_000 }, async t => {
  const nextModel = defineCrudModel({ contractVersion: "package-sessions/2", collections: { notes: {
    fields: { id: { type: "string" }, title: { type: "string" }, subtitle: { type: "string", optional: true } }, primaryKey: ["id"],
  } } });
  for (const pending of [false, true]) {
    await t.test(pending ? "pending old schema" : "settled old schema", async t => {
      const setup = environment(t);
      const server = await snapshotAuthority(t);
      setup.network(async () => Response.json(await server.snapshot()));
      const first = await setup.create({ ...alice, initialize: true, deploymentVersion: "old-schema-build" });
      if (pending) await first.from("notes").update(["n1"], { title: "Pending old schema" }, { operationId: "old-schema-edit" });
      const before = await setup.descriptor();
      await first.close();
      const database = createMemoryRecordDatabase({ streamId: alice.streamId, schema: nextModel.schema, initialRows: [{ type: "put", collection: "notes", row: { id: "n1", title: "New schema materialized", subtitle: "Imported" } }] });
      const authority = createRecordSyncAuthority({ database, model: nextModel, policy: createCrudPolicy(nextModel) });
      await authority.synchronize({ protocolVersion: 1, contractVersion: nextModel.contractVersion, streamId: alice.streamId, baseSequence: 0, maximumEntries: 1, proposals: [] }, undefined);
      setup.network(async () => Response.json(await exportRecordBootstrap({ database, model: nextModel })));
      const opening = createVinextSyncEngine(nextModel, { ...setup.config, contractVersion: nextModel.contractVersion }, { ...alice, deploymentVersion: "new-schema-build" });
      if (pending) {
        await assert.rejects(opening, /previous local replica has unsynced edits/);
        const retained = await setup.descriptor();
        assert.equal(retained.clientId, before.clientId); assert.equal(retained.databaseName, before.databaseName); assert.equal(retained.contractVersion, before.contractVersion);
        const recovered = await setup.create({ ...alice, deploymentVersion: "old-schema-build" });
        assert.equal((await recovered.status()).replica.pendingCount, 1);
        assert.equal((await recovered.from("notes").get(["n1"])).row?.title, "Pending old schema");
      } else {
        const next = await opening;
        try {
          assert.notEqual((await next.status()).replica.clientId, before.clientId);
          assert.equal((await setup.descriptor()).contractVersion, nextModel.contractVersion);
          assert.deepEqual((await next.from("notes").get(["n1"])).row, { id: "n1", title: "New schema materialized", subtitle: "Imported" });
        } finally { await next.close(); }
      }
    });
  }
});


test("deployment inspection fails closed for missing or mismatched retained metadata without recreating storage", { timeout: 10_000 }, async t => {
  for (const failure of ["missing", "client", "contract", "queue-count"] as const) {
    await t.test(failure, async t => {
      const setup = environment(t);
      const server = await snapshotAuthority(t);
      const first = await setup.create({ ...alice, initialize: true });
      if (failure === "queue-count") await first.from("notes").insert({ id: "queued", title: "Keep queue" }, { operationId: "queued" });
      const before = await setup.descriptor();
      await first.close();
      if (failure === "missing") await deleteDatabase(setup.indexedDB, before.databaseName);
      else {
        const database = await openIndexedDbRecordDatabase({ name: before.databaseName, streamId: alice.streamId, schema: model.schema, requireExisting: true });
        try {
          await database.transaction("readwrite", async tx => {
            const meta = await tx.getInternal<Record<string, unknown>>("meta", ["replica"]);
            assert.ok(meta);
            await tx.putInternal("meta", ["replica"], { ...meta, ...(failure === "client" ? { clientId: "different-client" } : failure === "contract" ? { contractVersion: "different-contract" } : { pendingCount: 0 }) });
          });
        } finally { await database.closeAndDrain(); }
      }
      setup.network(async () => Response.json(await server.snapshot()));
      await assert.rejects(setup.create({ ...alice, deploymentVersion: "new-build" }), /retained|preserved/i);
      const after = await setup.descriptor();
      assert.equal(after.databaseName, before.databaseName); assert.equal(after.clientId, before.clientId); assert.equal(after.deploymentVersion, undefined);
      assert.equal((await setup.indexedDB.databases()).some(database => database.name === before.databaseName), failure !== "missing");
    });
  }
});
