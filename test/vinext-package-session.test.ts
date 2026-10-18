import { resolve } from "node:path";
import { SyncError } from "@mintcd/sync-engine";
import type { VinextClientOptions } from "@mintcd/sync-engine-vinext/client";
import type { PwaReplicaRegistration } from "@mintcd/sync-engine/pwa/registry";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { defineCrudModel } from "@mintcd/sync-engine/records";
import { createVinextSyncEngine, logoutVinextSync } from "@mintcd/sync-engine-vinext/client";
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
  const replacements = { indexedDB, IDBKeyRange, navigator: { locks }, location: { origin: "https://app.example" }, BroadcastChannel: undefined,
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
  return { indexedDB, locks, opened, config, create, descriptor };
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
