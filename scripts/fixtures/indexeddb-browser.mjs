import { openIndexedDbRecordDatabase } from "../../dist/adapters/indexeddb/index.js";
import { openRecordReplica } from "../../dist/records/index.js";
import { createMemoryRecordDatabase } from "../../dist/adapters/memory/index.js";
import { createRecordSyncAuthority } from "../../dist/server/index.js";
import { createSyncEngine } from "../../dist/client/index.js";
import { schema, initialRows, recordModel, recordPolicy, createRecordIntent } from "../../.tmp/test/fixtures/record-notes.js";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function rejects(run, code) {
  try { await run(); } catch (error) {
    assert(!code || error.code === code, `Expected ${code}; got ${error.code}: ${error.message}`);
    return;
  }
  throw new Error(`Expected rejection ${code ?? ""}`);
}

let watchedTab;
export async function watchTab(name) {
  const database = await openIndexedDbRecordDatabase({ name, streamId: "notes", schema, initialRows });
  const replica = await openRecordReplica({ database, clientId: "browser", model: recordModel });
  let stop;
  const notified = new Promise(resolve => { stop = database.subscribe(resolve); });
  watchedTab = { name, database, replica, notified, stop };
}
export async function enqueueInTab(name) {
  const database = await openIndexedDbRecordDatabase({ name, streamId: "notes", schema, initialRows });
  const replica = await openRecordReplica({ database, clientId: "browser", model: recordModel });
  try {
    await replica.enqueue({ operationId: "other-tab", intent: createRecordIntent("Untitled", "From another tab") });
  } finally {
    await replica.close();
    database.close();
  }
}
export async function verifyWatchedTab() {
  const { name, database, replica, notified, stop } = watchedTab;
  let timer;
  try {
    const revision = await Promise.race([notified, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Another tab's notification did not arrive")), 3_000);
    })]);
    const status = await replica.status();
    assert(status.revision === revision && status.pendingCount === 1 && status.nextClientSequence === 2, "Another tab observed inconsistent metadata");
    assert((await replica.get("notes", ["note-1"])).row.title === "From another tab", "Another tab observed stale domain data");
  } finally {
    clearTimeout(timer);
    stop();
    await replica.close();
    database.close();
    await new Promise((resolve, reject) => {
      const deletion = indexedDB.deleteDatabase(name);
      deletion.onsuccess = () => resolve();
      deletion.onerror = () => reject(deletion.error);
    });
    watchedTab = undefined;
  }
}

export async function run() {
  const passed = [];
  const name = `sync-engine-native-${crypto.randomUUID()}`;
  const options = { name, streamId: "notes", schema, initialRows };
  let first;
  let second;
  let engine;
  try {
    first = await openIndexedDbRecordDatabase(options);
    let replica = await openRecordReplica({ database: first, clientId: "browser", model: recordModel });
    await replica.enqueue({ operationId: "crash-before-send", intent: createRecordIntent("Untitled", "  Canonical  ") });
    await replica.close();
    first.close();
    first = await openIndexedDbRecordDatabase(options);
    replica = await openRecordReplica({ database: first, clientId: "browser", model: recordModel });
    assert((await replica.status()).pendingCount === 1, "Outbox did not survive reopen");
    assert((await replica.get("notes", ["note-1"])).row.title === "  Canonical  ", "Visible preview did not survive reopen");
    passed.push("committed outbox and indexed visible rows survive close/reopen");

    const authority = createRecordSyncAuthority({
      database: createMemoryRecordDatabase({ streamId: "notes", schema, initialRows }),
      model: recordModel, policy: recordPolicy,
    });
    let loseResponse = true;
    const seen = [];
    engine = await createSyncEngine({ replica, transport: { async exchange(request) {
      seen.push(request.proposals.map(proposal => proposal.operationId));
      const response = await authority.synchronize(request, undefined);
      if (loseResponse) { loseResponse = false; throw new Error("simulated lost response after authority commit"); }
      return response;
    } } });
    await rejects(() => engine.sync());
    assert((await replica.status()).pendingCount === 1, "A lost response removed durable pending work");
    await engine.sync();
    assert(seen[0][0] === seen[1][0], "Retry changed durable operation identity");
    assert((await replica.get("notes", ["note-1"])).row.title === "Canonical", "Canonical transform missing");
    assert((await replica.status()).confirmedSequence === 1, "Canonical cursor missing");
    passed.push("coordinator retries the same durable identity after a lost response");
    await engine.close();
    engine = undefined;
    first.close();
    first = await openIndexedDbRecordDatabase(options);
    replica = await openRecordReplica({ database: first, clientId: "browser", model: recordModel });
    assert((await replica.readResolutions()).decisions[0].status === "accepted", "Resolution did not survive reopen");
    passed.push("canonical rows, cursor and resolution notice reopen together");

    second = await openIndexedDbRecordDatabase(options);
    const other = await openRecordReplica({ database: second, clientId: "browser", model: recordModel });
    const identities = await Promise.all([
      replica.enqueue({ operationId: "tab-a", intent: createRecordIntent("Canonical", "Next") }),
      other.enqueue({ operationId: "tab-b", intent: createRecordIntent("Next", "Later") }),
    ]);
    assert(new Set(identities.map(identity => identity.clientSequence)).size === 2, "Concurrent tabs reused client sequence");
    assert((await replica.status()).pendingCount === 2, "Concurrent enqueue lost pending work");
    const requests = await Promise.all([replica.prepareSyncRequest(), other.prepareSyncRequest()]);
    const responses = await Promise.all(requests.map(request => authority.synchronize(request, undefined)));
    await Promise.all([replica.reconcile(responses[0]), other.reconcile(responses[1])]);
    assert((await replica.status()).pendingCount === 0, "Concurrent reconcile lost decisions");
    assert((await replica.status()).confirmedSequence === 3, "Concurrent reconcile lost canonical entries");
    passed.push("independent connections allocate and reconcile atomically");

    const before = await first.transaction("readonly", tx => tx.get("visible", "notes", ["note-1"]));
    await rejects(() => first.transaction("readwrite", async tx => {
      await tx.apply("visible", [{ type: "put", collection: "notes", row: { ...before.value, title: "must roll back" } }]);
      await tx.putInternal("meta", ["must-not-exist"], true);
      throw new Error("abort after row and metadata writes");
    }));
    const after = await first.transaction("readonly", async tx => ({
      row: await tx.get("visible", "notes", ["note-1"]),
      marker: await tx.getInternal("meta", ["must-not-exist"]),
    }));
    assert(after.value.row.title === before.value.title && after.value.marker === undefined, "Abort retained partial writes");
    assert(after.revision === before.revision, "Abort advanced revision");
    passed.push("native abort rolls back rows, protocol records, indexes and revision");

    await first.transaction("readwrite", tx => tx.apply("visible", [
      { type: "put", collection: "notes", row: { id: "n-10", title: "Ten", folder: "sorted", rank: 10 } },
      { type: "put", collection: "notes", row: { id: "n-2", title: "Two", folder: "sorted", rank: 2 } },
      { type: "put", collection: "notes", row: { id: "n-2b", title: "Tie", folder: "sorted", rank: 2 } },
    ]));
    const page = await replica.query({ collection: "notes", index: "byFolder", prefix: ["sorted"], limit: 2 });
    assert(page.rows.map(row => row.id).join() === "n-2,n-2b", "Native index used lexical numeric or unstable tie order");
    const next = await replica.query({ collection: "notes", index: "byFolder", prefix: ["sorted"], limit: 1, cursor: page.nextCursor });
    assert(next.rows[0]?.id === "n-10", "Native keyset page failed");
    passed.push("native compound index uses numeric order and primary-key tie breaks");

    let stopListening;
    let notificationTimer;
    const notification = new Promise((resolve, reject) => {
      notificationTimer = setTimeout(() => reject(new Error("External commit notification did not arrive")), 3_000);
      stopListening = first.subscribe(revision => resolve(revision));
    });
    try {
      const committed = await second.transaction("readwrite", tx => tx.putInternal("meta", ["notification-check"], true));
      const revision = await notification;
      const observed = await first.transaction("readonly", tx => tx.getInternal("meta", ["notification-check"]));
      assert(revision === committed.revision && observed.value === true, "Notification preceded its durable data");
    } finally {
      clearTimeout(notificationTimer);
      stopListening?.();
    }
    passed.push("BroadcastChannel invalidation exposes committed data to another connection");

    const prior = await first.transaction("readonly", tx => tx.getInternal("meta", ["unsupported-await"]));
    await rejects(() => first.transaction("readwrite", async tx => {
      await tx.putInternal("meta", ["unsupported-await"], true);
      await new Promise(resolve => setTimeout(resolve, 20));
    }), "closed");
    const later = await first.transaction("readonly", tx => tx.getInternal("meta", ["unsupported-await"]));
    assert(later.value === undefined && later.revision === prior.revision, "Unrelated async wait committed staged writes");
    passed.push("unsupported asynchronous work cannot partially flush a native transaction");
    await replica.close();
    await other.close();
    return passed;
  } finally {
    await engine?.close();
    first?.close();
    second?.close();
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Native test leaked a database connection"));
    });
  }
}
