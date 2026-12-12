import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { openPwaReplicaRegistry } from "@mintcd/sync-engine/pwa/registry";
import { openIndexedDbRecordDatabase } from "@mintcd/sync-engine/adapters/indexeddb";
import { openRecordReplica } from "@mintcd/sync-engine/records";
import { schema, recordModel } from "./fixtures/record-notes.js";
import type { TestContext } from "node:test";
import type { OpenPwaReplicaRegistryOptions, PwaRegistryLockManager } from "@mintcd/sync-engine/pwa/registry";

interface LockItem { mode: "shared" | "exclusive"; callback: () => unknown; resolve: (value: unknown) => void; reject: (reason?: unknown) => void; clean: () => void }
interface LockState { active: LockItem[]; waiting: LockItem[] }

// A dependency double for environments without navigator.locks. The browser
// fixture also exercises real cross-context Web Locks and native IndexedDB.
class Locks implements PwaRegistryLockManager {
  entries = new Map<string, LockState>();
  request<Value>(name: string, options: { mode: "shared" | "exclusive"; signal?: AbortSignal }, callback: () => Value | Promise<Value>): Promise<Value> {
    const state: LockState = this.entries.get(name) ?? { active: [], waiting: [] };
    this.entries.set(name, state);
    return new Promise<Value>((resolve, reject) => {
      const item: LockItem = { mode: options.mode, callback, resolve: value => resolve(value as Value), reject, clean() {} };
      const abort = () => {
        const index = state.waiting.indexOf(item);
        if (index >= 0) { state.waiting.splice(index, 1); reject(options.signal!.reason); this.pump(state); }
      };
      item.clean = () => options.signal?.removeEventListener("abort", abort);
      if (options.signal?.aborted) { reject(options.signal!.reason); return; }
      options.signal?.addEventListener("abort", abort, { once: true });
      state.waiting.push(item); this.pump(state);
    });
  }
  pump(state: LockState) {
    while (state.waiting.length) {
      const next = state.waiting[0];
      if (state.active.length && (next.mode === "exclusive" || state.active.some(item => item.mode === "exclusive"))) return;
      state.waiting.shift(); state.active.push(next); next.clean();
      Promise.resolve().then(next.callback).then(next.resolve, next.reject).finally(() => {
        state.active.splice(state.active.indexOf(next), 1); this.pump(state);
      });
      if (next.mode === "exclusive") return;
    }
  }
}
const input = { replicaKey: "main", accountId: "alice", databaseName: "alice-records", streamId: "alice-stream", clientId: "device-a", contractVersion: "notes/1", modelKey: "notes" };
async function setup(t: TestContext, overrides: Partial<Omit<OpenPwaReplicaRegistryOptions, "locks">> & { locks?: Locks } = {}) {
  const options = { name: "pwa-registry-test", indexedDB: new IDBFactory(), locks: new Locks(), broadcastChannel: false as const, ...overrides };
  const registry = await openPwaReplicaRegistry(options);
  t.after(() => registry.close());
  return { registry, options };
}

// Hold delivery of one successful bootstrap read to reproduce close/cancel
// races after a native Web Lock is granted, without arbitrary timing sleeps.
function delayedReads() {
  const indexedDB = new IDBFactory();
  const open = indexedDB.open.bind(indexedDB);
  let pending: { entered: () => void; release: (() => void) | undefined } | undefined;
  indexedDB.open = (...args) => {
    const opening = open(...args);
    opening.addEventListener("success", () => {
      const database = opening.result;
      const transaction = database.transaction.bind(database);
      database.transaction = (...configuration) => {
        const current = transaction(...configuration);
        const objectStore = current.objectStore.bind(current);
        current.objectStore = name => {
          const store = objectStore(name);
          const get = store.get.bind(store);
          store.get = key => {
            const operation = get(key);
            if (current.mode !== "readonly" || !pending) return operation;
            const held = pending; pending = undefined;
            return new Proxy(operation, {
              get(target, field) { return Reflect.get(target, field, target); },
              set(target, field, value) {
                if (field !== "onsuccess") return Reflect.set(target, field, value, target);
                target.onsuccess = event => { held.release = () => value.call(target, event); held.entered(); };
                return true;
              },
            });
          };
          return store;
        };
        return current;
      };
    });
    return opening;
  };
  return {
    indexedDB,
    holdNext() {
      let entered!: () => void;
      const observed = new Promise<void>(resolve => { entered = resolve; });
      const held: { entered: () => void; release: (() => void) | undefined } = { entered, release: undefined };
      pending = held;
      return { observed, release() { assert.ok(held.release, "the native read must have completed"); held.release(); } };
    },
  };
}

async function queued(locks: Locks, count = 1) {
  while ([...locks.entries.values()].reduce((total, state) => total + state.waiting.length, 0) < count) {
    await new Promise(resolve => setImmediate(resolve));
  }
}
test("PWA bootstrap reopens with original identity and rejects credential fields", async t => {
  const { registry, options } = await setup(t);
  const value = await registry.enable(input);
  assert.equal(value.generation, 1);
  registry.close();
  const reopened = await openPwaReplicaRegistry(options); t.after(() => reopened.close());
  assert.deepEqual(await reopened.get("main"), value);
  assert.deepEqual(await reopened.listEnabled(), [value]);
  assert.deepEqual(await reopened.enable(input), value, "idempotent bootstrap must not change generation");
  await assert.rejects(reopened.enable({ ...input, token: "must-not-be-persisted" } as typeof input), { code: "invalid-input" });
});
test("disable persists before waiting and cleanup waits for every storage owner", async t => {
  const { registry } = await setup(t);
  await registry.enable(input);
  const first = await registry.acquire("main");
  const second = await registry.acquire("main");
  let cleaned = false;
  const disabled = registry.disable("main", { cleanup: () => { cleaned = true; } });
  while ((await registry.get("main"))!.enabled) await new Promise(resolve => setImmediate(resolve));
  assert.equal(cleaned, false);
  await assert.rejects(first.assertEnabled());
  await first.release(); assert.equal(cleaned, false);
  await second.release(); await disabled;
  assert.equal(cleaned, true);
  assert.equal((await registry.get("main"))!.enabled, false);
  await assert.rejects(registry.acquire("main"), { code: "disabled" });
});
test("cleanup timeout leaves durable bootstrap disabled and never cleans active writes", async t => {
  const { registry } = await setup(t);
  await registry.enable(input);
  const owner = await registry.acquire("main");
  let cleaned = false;
  await assert.rejects(registry.disable("main", { timeoutMs: 10, cleanup: () => { cleaned = true; } }), { code: "timeout" });
  assert.equal(cleaned, false);
  assert.equal((await registry.get("main"))!.enabled, false);
  await owner.release();
  await registry.disable("main", { cleanup: () => { cleaned = true; } });
  assert.equal(cleaned, true);
});
test("delayed open retains its lease until drained and account switching waits", async t => {
  const { registry } = await setup(t);
  await registry.enable(input);
  const old = await registry.acquire("main");
  const stop = registry.disable("main");
  while ((await registry.get("main"))!.enabled) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(old.assertEnabled());
  let switched = false;
  const next = registry.enable({ ...input, accountId: "bob", databaseName: "bob-records", streamId: "bob-stream", clientId: "device-b" }).then(value => { switched = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(switched, false);
  await old.release();
  await stop;
  const value = await next;
  assert.equal(value.accountId, "bob");
  const fresh = await registry.acquire("main");
  assert.equal(fresh.descriptor.clientId, "device-b");
  await fresh.release();
});
test("two registry connections coordinate through the same lock namespace", async t => {
  const { registry, options } = await setup(t);
  const other = await openPwaReplicaRegistry(options); t.after(() => other.close());
  await registry.enable(input);
  const owner = await other.acquire("main");
  let cleaned = false;
  const disabling = registry.disable("main", { cleanup: () => { cleaned = true; } });
  while ((await registry.get("main"))!.enabled) await new Promise(resolve => setImmediate(resolve));
  assert.equal(cleaned, false);
  await assert.rejects(owner.assertEnabled());
  await owner.release(); await disabling;
  assert.equal(cleaned, true);
});
test("missing Web Locks fails closed before cleanup and still persists disablement", async t => {
  const { registry, options } = await setup(t);
  await registry.enable(input);
  // Explicit injection lets an application represent an unavailable capability.
  const unavailable = { request() { return Promise.reject(new Error("locks unavailable")); } };
  const other = await openPwaReplicaRegistry({ ...options, locks: unavailable }); t.after(() => other.close());
  let cleaned = false;
  await assert.rejects(other.disable("main", { cleanup: () => { cleaned = true; } }));
  assert.equal(cleaned, false);
  assert.equal((await registry.get("main"))!.enabled, false);
});

test("registry close during a granted acquire read cannot expose a fresh lease", async t => {
  const delayed = delayedReads();
  const { registry, options } = await setup(t, { indexedDB: delayed.indexedDB });
  await registry.enable(input);
  const hold = delayed.holdNext();
  const acquiring = registry.acquire("main");
  const rejected = assert.rejects(acquiring, { code: "closed" });
  await hold.observed;
  registry.close();
  hold.release();
  await rejected;
  const reopened = await openPwaReplicaRegistry(options); t.after(() => reopened.close());
  const owner = await reopened.acquire("main", { timeoutMs: 50 });
  await owner.release();
});

test("cancellation during a granted acquire read rejects and releases the native lock", async t => {
  const delayed = delayedReads();
  const { registry } = await setup(t, { indexedDB: delayed.indexedDB });
  await registry.enable(input);
  const hold = delayed.holdNext();
  const controller = new AbortController();
  const reason = new Error("factory cancelled");
  const acquiring = registry.acquire("main", { signal: controller.signal });
  const rejected = assert.rejects(acquiring, error => error === reason);
  await hold.observed;
  controller.abort(reason);
  hold.release();
  await rejected;
  await registry.disable("main", { timeoutMs: 50 });
});

test("registry close aborts queued enable/acquire requests without waiting for another context", async t => {
  const { registry, options } = await setup(t);
  await registry.enable(input);
  const other = await openPwaReplicaRegistry(options); t.after(() => other.close());
  const owner = await other.acquire("main");
  const enabling = registry.enable({ ...input, accountId: "bob", databaseName: "bob-records" });
  const rejectedEnable = assert.rejects(enabling, { code: "closed" });
  await queued(options.locks);
  const acquiring = registry.acquire("main");
  const rejectedAcquire = assert.rejects(acquiring, { code: "closed" });
  await queued(options.locks, 2);
  registry.close();
  await Promise.all([rejectedEnable, rejectedAcquire]);
  assert.equal([...options.locks.entries.values()].reduce((total, state) => total + state.waiting.length, 0), 0);
  assert.equal((await other.get("main"))!.accountId, "alice");
  await owner.release();
});

test("registry close aborts queued cleanup while preserving durable disablement", async t => {
  const { registry, options } = await setup(t);
  await registry.enable(input);
  const other = await openPwaReplicaRegistry(options); t.after(() => other.close());
  const owner = await other.acquire("main");
  let cleaned = false;
  const disabling = registry.disable("main", { cleanup: () => { cleaned = true; } });
  const rejected = assert.rejects(disabling, { code: "closed" });
  await queued(options.locks);
  registry.close();
  await rejected;
  assert.equal(cleaned, false);
  assert.equal((await other.get("main"))!.enabled, false);
  await owner.release();
});

test("lease assertions cannot succeed after release during an awaited bootstrap read", async t => {
  const delayed = delayedReads();
  const { registry } = await setup(t, { indexedDB: delayed.indexedDB });
  await registry.enable(input);
  const owner = await registry.acquire("main");
  const hold = delayed.holdNext();
  const checking = owner.assertEnabled();
  const rejected = assert.rejects(checking, { code: "closed" });
  await hold.observed;
  await owner.release();
  hold.release();
  await rejected;
});

test("mutable registry options cannot change the Web Lock namespace of active leases", async t => {
  const { registry, options } = await setup(t);
  await registry.enable(input);
  const owner = await registry.acquire("main");
  options.name = "different-lock-namespace";
  let cleaned = false;
  await assert.rejects(registry.disable("main", { timeoutMs: 10, cleanup: () => { cleaned = true; } }), { code: "timeout" });
  assert.equal(cleaned, false);
  await owner.release();
  await registry.disable("main", { cleanup: () => { cleaned = true; } });
  assert.equal(cleaned, true);
});
test("closeAndDrain waits for native writes and prevents later transactions", async () => {
  const indexedDB = new IDBFactory();
  const options = { name: "drain-test", streamId: "stream", schema, indexedDB, keyRange: IDBKeyRange, broadcastChannel: false as const };
  const database = await openIndexedDbRecordDatabase(options);
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const writing = database.transaction("readwrite", async tx => {
    await tx.apply("visible", [{ type: "put", collection: "notes", row: { id: "n", title: "saved", folder: "inbox", rank: 1 } }]);
    entered();
  });
  await started;
  await database.closeAndDrain();
  await writing;
  await assert.rejects(database.transaction("readonly", () => undefined), { code: "closed" });
  const reopened = await openIndexedDbRecordDatabase(options);
  try { assert.equal((await reopened.transaction("readonly", tx => tx.get("visible", "notes", ["n"]))).value!.title, "saved"); }
  finally { await reopened.closeAndDrain(); }
});

test("requireExisting does not recreate an evicted database or silently bootstrap a new stream", async () => {
  const indexedDB = new IDBFactory();
  const options = { name: "existing-only", streamId: "stream", schema, indexedDB, keyRange: IDBKeyRange, broadcastChannel: false as const };
  await assert.rejects(openIndexedDbRecordDatabase({ ...options, requireExisting: true }), { code: "corrupt-state" });
  assert.equal((await indexedDB.databases()).some(value => value.name === options.name), false);
  const database = await openIndexedDbRecordDatabase(options); await database.closeAndDrain();
  await assert.rejects(openIndexedDbRecordDatabase({ ...options, streamId: "missing-stream", requireExisting: true }), { code: "corrupt-state" });
  const existing = await openIndexedDbRecordDatabase({ ...options, requireExisting: true }); await existing.closeAndDrain();
});
test("requireExisting replica recovery never allocates fresh client sequence metadata", async () => {
  const indexedDB = new IDBFactory();
  const options = { name: "existing-replica", streamId: "stream", schema, indexedDB, keyRange: IDBKeyRange, broadcastChannel: false as const };
  const database = await openIndexedDbRecordDatabase(options);
  try {
    await assert.rejects(openRecordReplica({ database, clientId: "device", model: recordModel, requireExisting: true }), { code: "corrupt-state" });
    const created = await openRecordReplica({ database, clientId: "device", model: recordModel }); await created.close();
    const reopened = await openRecordReplica({ database, clientId: "device", model: recordModel, requireExisting: true }); await reopened.close();
  } finally { await database.closeAndDrain(); }
});


test("replacement waits for owners to drain and publishes only after preparation succeeds", async t => {
  const { registry } = await setup(t);
  const initial = await registry.enable({ ...input, deploymentVersion: "old" });
  const owner = await registry.acquire("main");
  let prepared = false;
  const replacing = registry.replace("main", retained => {
    prepared = true;
    assert.deepEqual(retained, initial);
    return { ...input, databaseName: "new-database", clientId: "new-client", deploymentVersion: "new" };
  });
  while ((await registry.get("main"))!.enabled) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(owner.assertEnabled());
  assert.equal(prepared, false);
  assert.equal((await registry.get("main"))!.databaseName, initial.databaseName);
  await owner.release();
  const next = await replacing;
  assert.equal(next.deploymentVersion, "new"); assert.equal(next.databaseName, "new-database"); assert.equal(next.enabled, true);
});

test("failed preparation and lease timeout restore the previous descriptor without deleting its data", async t => {
  const { registry } = await setup(t);
  const initial = await registry.enable({ ...input, deploymentVersion: "old" });
  await assert.rejects(registry.replace("main", () => { throw new Error("snapshot failed"); }), /snapshot failed/);
  let restored = await registry.get("main");
  assert.equal(restored!.enabled, true); assert.equal(restored!.clientId, initial.clientId); assert.equal(restored!.deploymentVersion, "old");
  const owner = await registry.acquire("main");
  let prepared = false;
  await assert.rejects(registry.replace("main", () => { prepared = true; return input; }, { timeoutMs: 10 }), { code: "timeout" });
  assert.equal(prepared, false); restored = await registry.get("main");
  assert.equal(restored!.enabled, true); assert.equal(restored!.databaseName, initial.databaseName);
  await owner.release();
});


test("invalid replacement wait budgets cannot disable or invalidate the retained replica", async t => {
  const { registry } = await setup(t);
  const before = await registry.enable({ ...input, deploymentVersion: "old" });
  const owner = await registry.acquire("main");
  for (const timeoutMs of [0, -1, 300_001, NaN]) {
    await assert.rejects(registry.replace("main", () => input, { timeoutMs }), { code: "invalid-input" });
    assert.deepEqual(await registry.get("main"), before);
    await owner.assertEnabled();
    assert.equal(owner.signal.aborted, false);
  }
  await owner.release();
});
