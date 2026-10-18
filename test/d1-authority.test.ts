import type { Proposal, SyncRequest, AcceptedDecision as TypedAcceptedDecision, Decision as TypedDecision, RejectedDecision as TypedRejectedDecision } from "@mintcd/sync-engine";
import { createIntentHash, SyncError } from "@mintcd/sync-engine";
import type { D1Binding, D1RecordDatabaseOptions } from "@mintcd/sync-engine/adapters/d1";
import { createD1RecordMigration, openD1RecordDatabase } from "@mintcd/sync-engine/adapters/d1";
import { createMemoryRecordReplica } from "@mintcd/sync-engine/adapters/memory";
import type { RecordDatabase, RecordWrite } from "@mintcd/sync-engine/records";
import type { RecordSyncAuthorityOptions } from "@mintcd/sync-engine/server";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import test from "node:test";
import { noteCollections } from "./fixtures/d1-notes.js";
import type { FixtureBinding } from "./fixtures/d1-runtime.js";
import { createD1Fixture, deferred, interceptBinding } from "./fixtures/d1-runtime.js";
import type { NoteRejection, RenameIntent, SetTitleOperation } from "./fixtures/record-notes.js";
import {
createRecordIntent,createRecordOperation,
initialRows,recordModel,recordPolicy,
schema,
} from "./fixtures/record-notes.js";
type AuthorityOptions = Partial<RecordSyncAuthorityOptions<typeof schema, RenameIntent, SetTitleOperation, NoteRejection, unknown>>;

const streamId = "d1-authority-notes";
const isCode = (code: string) => (error: unknown): error is SyncError => error instanceof SyncError && error.code === code;

function request(proposals: readonly Proposal<RenameIntent>[] = [], options: Partial<SyncRequest<RenameIntent>> = {}): SyncRequest<RenameIntent> {
  return { protocolVersion: 1, contractVersion: recordModel.contractVersion, streamId,
    baseSequence: 0, maximumEntries: 100, proposals, ...options };
}
async function proposal(baseTitle: string, title: string, sequence = 1, clientId = "client", operationId = `${clientId}-${sequence}`) {
  const intent = createRecordIntent(baseTitle, title);
  return { operationId, clientId, clientSequence: sequence,
    intentHash: await createIntentHash(recordModel.intent.encode(intent)), intent };
}
const open = (database: D1Binding, options: Partial<D1RecordDatabaseOptions<typeof schema, RenameIntent, SetTitleOperation, NoteRejection>> = {}) => openD1RecordDatabase({
  database, streamId, model: recordModel, collections: noteCollections, initialRows, ...options,
});
const authority = (database: RecordDatabase<typeof schema>, options: AuthorityOptions = {}) => createRecordSyncAuthority({
  database, model: recordModel, policy: recordPolicy, ...options,
});
const client = (clientId = "client") => createMemoryRecordReplica({ streamId, clientId, model: recordModel, initialRows });

async function fixture(t: TestContext) {
  const { database } = await createD1Fixture(t);
  await database.exec(createD1RecordMigration({ schema, collections: noteCollections }));
  return database;
}
async function snapshot(database: RecordDatabase<typeof schema>) {
  const result = await database.transaction("readonly", async transaction => ({
    row: await transaction.get("confirmed", "notes", ["note-1"]),
    metadata: await transaction.getInternal<{ headSequence: number }>("meta", ["authority"]),
    entries: await transaction.scanInternal("canonical", { limit: 100 }),
    decisions: await transaction.scanInternal("decisions", { limit: 100 }),
    identities: await transaction.scanInternal("identities", { limit: 100 }),
    positions: await transaction.scanInternal("positions", { limit: 100 }),
    accepted: await transaction.scanInternal("accepted", { limit: 100 }),
  }));
  return { revision: result.revision, ...result.value };
}

// Pausing immediately before D1 executes the whole batch guarantees that the
// competing writer wins after this plan's final primary revision check.
function pausedBinding(t: TestContext, database: FixtureBinding) {
  const entered = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  let armed = false;
  let paused = false;
  let failures = 0;
  return {
    entered, release,
    arm() { armed = true; },
    failures: () => failures,
    binding: interceptBinding(database, {
      async batch(statements) {
        if (armed && !paused) {
          paused = true;
          entered.resolve();
          await release.promise;
        }
        try { return await database.batch(statements); }
        catch (cause) {
          failures += 1;
          // A fresh primary revision, rather than native message matching,
          // must distinguish this genuine failed guard from storage failure.
          throw new Error("An intentionally opaque native batch failure", { cause });
        }
      },
    }),
  };
}

test("native D1 authority transforms and rejects in proposal order against current records", { timeout: 20_000 }, async t => {
  const binding = await fixture(t);
  const database = await open(binding);
  const observed: string[] = [];
  const server = authority(database, {
    policy(view, proposed, context) {
      assert.ok(context && typeof context === "object" && "actor" in context);
    assert.equal(context.actor, "trusted-server-user");
      observed.push(view.get("notes", ["note-1"])!.title);
      return recordPolicy(view, proposed);
    },
  });
  const response = await server.synchronize(request(await Promise.all([
    proposal("Untitled", "  First  ", 1),
    proposal("First", "Second", 2),
    proposal("First", "Stale", 3),
  ]), { maximumEntries: 1 }), { actor: "trusted-server-user" });
  assert.deepEqual(observed, ["Untitled", "First", "Second"]);
  assert.deepEqual(response.decisions.map(decision => decision.status), ["accepted", "accepted", "rejected"]);
  assert.deepEqual(acceptedDecision(response.decisions[0]).operation, createRecordOperation("First"));
  assert.equal(acceptedDecision(response.decisions[1]).sequence, 2);
  assert.equal(rejectedDecision(response.decisions[2]).reason.code, "conflict");
  assert.equal(response.throughSequence, 1);
  assert.equal(response.headSequence, 2);
  const state = await snapshot(database);
  assert.equal(state.row!.title, "Second");
  assert.equal(state.revision, 1);
  assert.equal(state.metadata!.headSequence, 2);
  assert.equal(state.entries.length, 2);
  assert.equal(state.decisions.length, 3);
  assert.equal(state.identities.length, 3);
  assert.equal(state.positions.length, 3);
  const sql = await binding.prepare("SELECT title, folder, rank FROM notes WHERE __sync_stream = ?").bind(streamId).all();
  assert.deepEqual(sql.results, [{ title: "Second", folder: "inbox", rank: 1 }]);
});

test("native D1 retries a lost accepted response without applying or deciding twice", { timeout: 20_000 }, async t => {
  const binding = await fixture(t);
  const database = await open(binding);
  const local = await client();
  await local.enqueue({ operationId: "rename", intent: createRecordIntent("Untitled", "  First  ") });
  const input = await local.prepareSyncRequest();
  let calls = 0;
  const server = authority(database, { policy(view, proposed) { calls += 1; return recordPolicy(view, proposed); } });
  const lost = await server.synchronize(input, undefined);
  const committed = await snapshot(database);
  assert.equal((await local.status()).pendingCount, 1);
  // A different process can reopen the same stream with genesis rows present;
  // those rows are never reapplied over the current materialized state.
  const reopened = await open(binding);
  const retrying = authority(reopened, { policy() { throw new Error("A known intent must not be decided again"); } });
  const recovered = await retrying.synchronize(input, undefined);
  assert.deepEqual(recovered, lost);
  assert.equal(calls, 1);
  assert.deepEqual(await snapshot(reopened), committed);
  await local.reconcile(recovered);
  assert.equal((await local.status()).pendingCount, 0);
  assert.equal((await local.get("notes", ["note-1"])).row!.title, "First");
  assert.equal((await local.readResolutions()).decisions.length, 1);
});

test("native D1 rejected decisions remain permanent when later accepted edits change policy inputs", { timeout: 20_000 }, async t => {
  const binding = await fixture(t);
  const database = await open(binding);
  const server = authority(database);
  const rejectedInput = request([await proposal("Untitled", "   ", 1, "rejected")]);
  const first = await server.synchronize(rejectedInput, undefined);
  assert.equal(rejectedDecision(first.decisions[0]).reason.code, "empty-title");
  await server.synchronize(request([await proposal("Untitled", "Changed", 1, "other")]), undefined);
  const before = await snapshot(database);
  const repeated = await server.synchronize(rejectedInput, undefined);
  assert.deepEqual(repeated.decisions, first.decisions);
  assert.equal(repeated.entries[0].operation.title, "Changed");
  assert.equal(repeated.headSequence, 1);
  assert.deepEqual(await snapshot(database), before);
  assert.equal(before.revision, 2);
  assert.equal(before.decisions.length, 2);
  assert.equal(before.entries.length, 1);
});

test("native D1 bounded pages preserve an accepted future receipt while the replica catches up", { timeout: 20_000 }, async t => {
  const binding = await fixture(t);
  const database = await open(binding);
  const server = authority(database);
  await server.synchronize(request(await Promise.all([
    proposal("Untitled", "One", 1, "writer"), proposal("One", "Two", 2, "writer"),
  ])), undefined);
  const local = await client("reader");
  // An unavailable local preview can still carry a valid intent for the
  // authority's newer current state. Its accepted operation becomes previewable.
  await local.enqueue({ operationId: "future", intent: createRecordIntent("Two", "  Three  ") });
  const initial = await server.synchronize(await local.prepareSyncRequest({ maximumEntries: 1 }), undefined);
  assert.equal(initial.throughSequence, 1);
  assert.equal(initial.headSequence, 3);
  assert.equal(acceptedDecision(initial.decisions[0]).sequence, 3);
  await local.reconcile(initial);
  let status = await local.status();
  assert.equal(status.confirmedSequence, 1);
  assert.equal(status.pendingCount, 0);
  assert.equal(status.acceptedAwaitingCount, 1);
  assert.equal((await local.get("notes", ["note-1"])).row!.title, "Three");
  for (const sequence of [2, 3]) {
    const next = await local.prepareSyncRequest({ maximumProposals: 0, maximumEntries: 1 });
    assert.deepEqual(next.proposals, []);
    const response = await server.synchronize(next, undefined);
    assert.equal(response.entries.length, 1);
    assert.equal(response.entries[0].sequence, sequence);
    await local.reconcile(response);
    assert.equal((await local.get("notes", ["note-1"])).row!.title, "Three");
  }
  status = await local.status();
  assert.equal(status.confirmedSequence, 3);
  assert.equal(status.headSequence, 3);
  assert.equal(status.acceptedAwaitingCount, 0);
  assert.equal(status.resolutionCount, 1);
  assert.equal((await snapshot(database)).entries.length, 3);
});

test("native D1 concurrent stream creation retains one complete genesis without overwriting it", { timeout: 20_000 }, async t => {
  const binding = await fixture(t);
  const ready = deferred();
  t.after(() => ready.resolve());
  let entered = 0;
  let failures = 0;
  const racing = interceptBinding(binding, {
    async batch(statements) {
      entered += 1;
      if (entered === 2) ready.resolve();
      await ready.promise;
      try { return await binding.batch(statements); }
      catch (cause) { failures += 1; throw new Error("Opaque genesis race", { cause }); }
    },
  });
  const rows = (title: string): RecordWrite<typeof schema>[] => [
    { ...initialRows[0], row: { ...initialRows[0].row, title } },
    { type: "put", collection: "notes", row: { ...initialRows[0].row, id: "note-2", title: `${title} second`, rank: 2 } },
  ];
  const [first, second] = await Promise.all([
    open(racing, { initialRows: rows("First genesis") }),
    open(racing, { initialRows: rows("Second genesis") }),
  ]);
  assert.equal(entered, 2);
  assert.equal(failures, 1);
  const a = await snapshot(first);
  const b = await snapshot(second);
  assert.deepEqual(a, b);
  assert.ok(["First genesis", "Second genesis"].includes(a.row!.title));
  const materialized = await first.transaction("readonly", tx => tx.query("confirmed", { collection: "notes", limit: 10 }));
  assert.deepEqual(materialized.value.rows.map(row => row.title), [a.row!.title, `${a.row!.title} second`]);
  assert.equal(a.revision, 0);
  assert.equal(a.metadata, undefined);
  assert.equal(a.entries.length, 0);
  assert.equal(a.identities.length, 0);
});

test("native D1 stale guarded commits retry policy against the winning current records", { timeout: 20_000 }, async t => {
  const binding = await fixture(t);
  const winnerDatabase = await open(binding);
  const winner = authority(winnerDatabase);
  await winner.synchronize(request(), undefined);
  const paused = pausedBinding(t, binding);
  const loserDatabase = await open(paused.binding);
  const observed: string[] = [];
  const loser = authority(loserDatabase, { policy(view, proposed) {
    observed.push(view.get("notes", ["note-1"])!.title);
    return recordPolicy(view, proposed);
  } });
  paused.arm();
  const stale = loser.synchronize(request([await proposal("Untitled", "Stale", 1, "loser")]), undefined);
  await paused.entered.promise;
  let winning;
  try { winning = await winner.synchronize(request([await proposal("Untitled", "Winner", 1, "winner")]), undefined); }
  finally { paused.release.resolve(); }
  const retried = await stale;
  assert.equal(winning.decisions[0].status, "accepted");
  assert.equal(retried.decisions[0].status, "rejected");
  assert.equal(retried.decisions[0].reason.code, "conflict");
  assert.deepEqual(observed, ["Untitled", "Winner"]);
  assert.equal(paused.failures(), 1);
  const state = await snapshot(winnerDatabase);
  assert.equal(state.row!.title, "Winner");
  assert.equal(state.revision, 3);
  assert.equal(state.metadata!.headSequence, 1);
  assert.equal(state.entries.length, 1);
  assert.equal(state.decisions.length, 2);
});

test("native D1 rejection-only races use revision guards and retain exactly one retry receipt", { timeout: 20_000 }, async t => {
  const binding = await fixture(t);
  const winnerDatabase = await open(binding);
  const winner = authority(winnerDatabase);
  await winner.synchronize(request(), undefined);
  const paused = pausedBinding(t, binding);
  const loserDatabase = await open(paused.binding);
  let calls = 0;
  const rejectingPolicy: typeof recordPolicy = (view, proposed) => { calls += 1; return recordPolicy(view, proposed); };
  const one = authority(winnerDatabase, { policy: rejectingPolicy });
  const two = authority(loserDatabase, { policy: rejectingPolicy });
  const input = request([await proposal("Untitled", "   ")]);
  paused.arm();
  const stale = two.synchronize(input, undefined);
  await paused.entered.promise;
  let winning;
  try { winning = await one.synchronize(input, undefined); }
  finally { paused.release.resolve(); }
  const repeated = await stale;
  assert.deepEqual(repeated, winning);
  assert.equal(calls, 2);
  assert.equal(paused.failures(), 1);
  const state = await snapshot(winnerDatabase);
  assert.equal(state.revision, 2);
  assert.equal(state.metadata!.headSequence, 0);
  assert.equal(state.row!.title, "Untitled");
  assert.equal(state.decisions.length, 1);
  assert.equal(state.identities.length, 1);
  assert.equal(state.positions.length, 1);
  assert.equal(state.entries.length, 0);
});

test("native D1 mid-batch SQL failure rolls back rows, history, identity bindings, and authority metadata", { timeout: 20_000 }, async t => {
  const binding = await fixture(t);
  await binding.exec("CREATE TABLE forced_authority_failure (valid INTEGER NOT NULL CHECK (valid = 1));");
  let armed = false;
  let failedBatches = 0;
  const failing = interceptBinding(binding, {
    async batch(statements) {
      if (!armed) return binding.batch(statements);
      armed = false;
      failedBatches += 1;
      // Execute all staged rows and receipts first, then fail before the final
      // revision update. This exercises SQLite rollback after real mutations.
      const injected = statements.slice();
      injected.splice(injected.length - 1, 0, binding.prepare("INSERT INTO forced_authority_failure (valid) VALUES (0)"));
      try { return await binding.batch(injected); }
      catch (cause) { throw new Error("Opaque native storage failure", { cause }); }
    },
  });
  const database = await open(failing);
  let calls = 0;
  const server = authority(database, { policy(view, proposed) { calls += 1; return recordPolicy(view, proposed); } });
  await server.synchronize(request(), undefined);
  const local = await client();
  await local.enqueue({ operationId: "accepted-first", intent: createRecordIntent("Untitled", "First") });
  await local.enqueue({ operationId: "rejected-next", intent: createRecordIntent("Untitled", "Stale") });
  const input = await local.prepareSyncRequest();
  const before = await snapshot(database);
  const localBefore = await local.status();
  armed = true;
  await assert.rejects(server.synchronize(input, undefined), error => {
    assert.ok(isCode("corrupt-state")(error));
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(failedBatches, 1);
  assert.equal(calls, 2);
  assert.deepEqual(await snapshot(database), before);
  assert.deepEqual(await local.status(), localBefore);
  assert.deepEqual(await local.prepareSyncRequest(), input);
  const raw = await binding.prepare("SELECT title FROM notes WHERE __sync_stream = ?").bind(streamId).all();
  assert.deepEqual(raw.results, [{ title: "Untitled" }]);
  const recovered = await server.synchronize(input, undefined);
  assert.deepEqual(recovered.decisions.map(decision => decision.status), ["accepted", "rejected"]);
  assert.equal(acceptedDecision(recovered.decisions[0]).sequence, 1);
  await local.reconcile(recovered);
  assert.equal((await local.status()).pendingCount, 0);
  const after = await snapshot(database);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.row!.title, "First");
  assert.equal(after.entries.length, 1);
  assert.equal(after.decisions.length, 2);
  assert.equal(after.identities.length, 2);
});

function acceptedDecision<Operation, Rejection>(decision: TypedDecision<Operation, Rejection>): TypedAcceptedDecision<Operation> {
  assert.ok(decision.status === "accepted");
  return decision;
}

function rejectedDecision<Operation, Rejection>(decision: TypedDecision<Operation, Rejection>): TypedRejectedDecision<Rejection> {
  assert.ok(decision.status === "rejected");
  return decision;
}
