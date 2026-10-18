import type { Decision, DecisionPolicy, DomainModel, OperationIdentity, ReplicaStore } from "@mintcd/sync-engine";
import { decodeSyncRequest, decodeSyncResponse, encodeSyncRequest, encodeSyncResponse } from "@mintcd/sync-engine";
import { createMemoryAuthorityStore, createMemoryRecordDatabase, createMemoryReplicaStore } from "@mintcd/sync-engine/adapters/memory";
import type { RecordCursor, RecordDatabase, RecordReplica, RecordWrite } from "@mintcd/sync-engine/records";
import { openRecordReplica } from "@mintcd/sync-engine/records";
import { createRecordSyncAuthority, createSyncAuthority } from "@mintcd/sync-engine/server";
import assert from "node:assert/strict";
import test from "node:test";
import type { Note, NoteRejection, RenameIntent, SetTitleOperation } from "./fixtures/record-notes.js";
import { createRecordIntent, createRecordOperation, initialRows, recordModel, recordPolicy, schema } from "./fixtures/record-notes.js";
interface NoteState { notes: Record<string, Note> }
interface Client { database: RecordDatabase<typeof schema>; aggregate: ReplicaStore<NoteState, RenameIntent, SetTitleOperation, NoteRejection>; record: RecordReplica<typeof schema, RenameIntent, SetTitleOperation, NoteRejection> }
interface WireJob { clientIndex: number; wire: string }

// A second independent note lets a stale replica submit valid work beyond the
// first downloaded page while other clients keep editing the first note.
const genesisRows: Extract<RecordWrite<typeof schema>, { type: "put" }>[] = [...initialRows, { type: "put", collection: "notes", row: {
  ...initialRows[0].row, id: "note-2", title: "Other", rank: 2,
} }];
const genesisState: NoteState = { notes: Object.fromEntries(genesisRows.map(({ row }) => [row.id, row])) };

// Deliberately use ordinary immutable state operations for the aggregate oracle,
// independently of the record model's declared views and staged row writes.
const aggregateModel: DomainModel<NoteState, RenameIntent, SetTitleOperation, NoteRejection> = {
  contractVersion: recordModel.contractVersion,
  intent: recordModel.intent, operation: recordModel.operation, rejection: recordModel.rejection,
  applyCommitted(state, operation) {
    const row = state.notes[operation.id];
    if (!row) throw new Error("Canonical note is missing.");
    return { notes: { ...state.notes, [operation.id]: { ...row, title: operation.title } } };
  },
  previewIntent(state, intent) {
    const row = state.notes[intent.id];
    if (!row) return { status: "unavailable", reason: "The note does not exist." };
    if (row.title !== intent.baseTitle) return { status: "unavailable", reason: "The title changed before this edit." };
    return { status: "applied", state: aggregateModel.applyCommitted(state, createRecordOperation(intent.title, intent.id)) };
  },
  previewOperation(state, operation) {
    if (!state.notes[operation.id]) return { status: "unavailable", reason: "The note does not exist." };
    return { status: "applied", state: aggregateModel.applyCommitted(state, operation) };
  },
};

const aggregatePolicy: DecisionPolicy<NoteState, RenameIntent, SetTitleOperation, NoteRejection> = (state, proposal) => {
  const intent = aggregateModel.intent.decode(proposal.intent);
  const row = state.notes[intent.id];
  if (!row) return { status: "rejected", reason: { code: "missing", message: "The note does not exist." } };
  if (row.title !== intent.baseTitle) return { status: "rejected", reason: { code: "conflict", message: "The title changed before this edit." } };
  const title = intent.title.trim();
  return title
    ? { status: "accepted", operation: createRecordOperation(title, intent.id) }
    : { status: "rejected", reason: { code: "empty-title", message: "A title is required." } };
}

function randomGenerator(seed: number) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 0x100000000;
  };
}

const compareStrings = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const byId = (left: Note, right: Note) => compareStrings(left.id, right.id);
const byTitle = (left: Note, right: Note) => compareStrings(left.title, right.title) || byId(left, right);
const byOperation = (left: OperationIdentity, right: OperationIdentity) => compareStrings(left.operationId, right.operationId);
const queryRows = async (database: RecordDatabase<typeof schema>) => (await database.transaction("readonly", tx => tx.query("confirmed", { collection: "notes", limit: 10 }))).value.rows;

async function readRecordResolutions(replica: Client["record"]) {
  const decisions: Decision<SetTitleOperation, NoteRejection>[] = [];
  let after: string | undefined;
  for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
    const page = await replica.readResolutions({ limit: 2, ...(after === undefined ? {} : { after }) });
    decisions.push(...page.decisions);
    if (page.nextAfter === undefined) return decisions;
    assert.ok(page.decisions.length > 0, "Resolution pagination must make progress");
    after = page.nextAfter;
  }
  assert.fail("Resolution pagination did not terminate");
}

async function setup(seed: number) {
  const streamId = `records/convergence-${seed}`;
  const aggregateStore = createMemoryAuthorityStore({ streamId, initialState: genesisState,
    operation: aggregateModel.operation, rejection: aggregateModel.rejection });
  const aggregateAuthority = createSyncAuthority({ store: aggregateStore, model: aggregateModel, policy: aggregatePolicy });
  const recordAuthorityDatabase = createMemoryRecordDatabase({ streamId, schema, initialRows: genesisRows });
  const recordAuthority = createRecordSyncAuthority({ database: recordAuthorityDatabase, model: recordModel, policy: recordPolicy });
  const clients: Client[] = [];
  for (let index = 0; index < 3; index++) {
    const clientId = `browser-${index}`;
    const database = createMemoryRecordDatabase({ streamId, schema, initialRows: genesisRows });
    clients.push({ database,
      aggregate: createMemoryReplicaStore({ streamId, clientId, initialState: genesisState, model: aggregateModel }),
      record: await openRecordReplica({ database, clientId, model: recordModel }),
    });
  }
  return { clients, aggregateStore, aggregateAuthority, recordAuthorityDatabase, recordAuthority };
}

async function compareClient(client: Client, label: string) {
  const snapshot = await client.aggregate.read();
  const status = await client.record.status();
  assert.deepEqual({
    streamId: status.streamId, clientId: status.clientId, nextClientSequence: status.nextClientSequence,
    confirmedSequence: status.confirmedSequence, headSequence: status.headSequence,
    pendingCount: status.pendingCount, acceptedAwaitingCount: status.acceptedAwaitingCount, resolutionCount: status.resolutionCount,
  }, {
    streamId: snapshot.streamId, clientId: snapshot.clientId, nextClientSequence: snapshot.nextClientSequence,
    confirmedSequence: snapshot.confirmedSequence, headSequence: snapshot.headSequence,
    pendingCount: snapshot.outbox.filter(entry => entry.decision === undefined).length,
    acceptedAwaitingCount: snapshot.outbox.filter(entry => entry.decision !== undefined).length,
    resolutionCount: snapshot.resolutions.length,
  }, `${label}: metadata and unresolved work`);
  assert.deepEqual(await queryRows(client.database), Object.values(snapshot.confirmedState.notes).sort(byId), `${label}: confirmed rows`);

  // Compare both direct key reads and paged native-index results with the oracle.
  for (const id of ["note-1", "note-2", "missing"]) {
    assert.deepEqual((await client.record.get("notes", [id])).row, snapshot.visibleState.notes[id], `${label}: visible ${id}`);
  }
  const visible: Note[] = [];
  let cursor: RecordCursor | undefined;
  for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
    const page = await client.record.query({ collection: "notes", index: "byTitle", limit: 1,
      ...(cursor === undefined ? {} : { cursor }) });
    assert.equal(page.revision, status.revision, `${label}: indexed query revision`);
    assert.deepEqual(page.status, status, `${label}: query and status share a revision`);
    visible.push(...page.rows);
    if (page.nextCursor === undefined) break;
    cursor = page.nextCursor;
    if (pageNumber === 9) assert.fail("Visible pagination did not terminate");
  }
  assert.deepEqual(visible, Object.values(snapshot.visibleState.notes).sort(byTitle), `${label}: visible index rows`);
  assert.deepEqual((await readRecordResolutions(client.record)).sort(byOperation), [...snapshot.resolutions].sort(byOperation), `${label}: local receipts`);
  return snapshot;
}

test("record storage matches the aggregate reference under identical delivery schedules", async t => {
  const coverage = { lostRequests: 0, lostResponses: 0, duplicatedRequests: 0, duplicatedResponses: 0, futureAcceptances: 0 };
  for (let seed = 1; seed <= 8; seed++) {
    await t.test(`seed ${seed}`, async () => {
      const { clients, aggregateStore, aggregateAuthority, recordAuthorityDatabase, recordAuthority } = await setup(seed);
      const random = randomGenerator(seed);
      const choose = (array: readonly unknown[]) => Math.floor(random() * array.length);
      const localCounts = [0, 0, 0];
      const requests: WireJob[] = [];
      const responses: WireJob[] = [];
      const retries: WireJob[] = [];
      const lateBootstrapResponses: WireJob[] = [];
      const syncOptions = { maximumProposals: 2, maximumEntries: 2 };
      let phase = "bootstrap";

      async function enqueue(clientIndex: number, id: string, title: string) {
        const client = clients[clientIndex];
        const snapshot = await compareClient(client, `${phase}: before enqueue`);
        const input = { operationId: `${clientIndex}/${++localCounts[clientIndex]}`,
          intent: createRecordIntent(snapshot.visibleState.notes[id]?.title ?? "Absent", title, id) };
        const expected = await client.aggregate.enqueue(input);
        const actual = await client.record.enqueue(input);
        assert.deepEqual(actual, expected, `${phase}: allocated identity`);
        await compareClient(client, `${phase}: after enqueue`);
      }

      async function prepare(clientIndex: number) {
        const client = clients[clientIndex];
        const expected = await client.aggregate.prepareSyncRequest(syncOptions);
        const actual = await client.record.prepareSyncRequest(syncOptions);
        assert.deepEqual(actual, expected, `${phase}: proposals and cursors`);
        const wire = encodeSyncRequest(expected, aggregateModel);
        assert.equal(encodeSyncRequest(actual, recordModel), wire, `${phase}: request bytes`);
        return { clientIndex, wire };
      }

      async function exchange(job: WireJob) {
        const expected = await aggregateAuthority.synchronize(decodeSyncRequest(job.wire, aggregateModel), undefined);
        const actual = await recordAuthority.synchronize(decodeSyncRequest(job.wire, recordModel), undefined);
        assert.deepEqual(actual, expected, `${phase}: authority response`);
        const wire = encodeSyncResponse(expected, aggregateModel);
        assert.equal(encodeSyncResponse(actual, recordModel), wire, `${phase}: response bytes`);
        const canonical = await aggregateStore.read({ baseSequence: 0, maximumEntries: 256, identities: [] });
        assert.deepEqual(await queryRows(recordAuthorityDatabase), Object.values(canonical.state.notes).sort(byId), `${phase}: authority rows`);
        retries.push(job);
        return { clientIndex: job.clientIndex, wire };
      }

      async function deliver(job: WireJob) {
        const client = clients[job.clientIndex];
        const before = await client.record.status();
        const expected = await client.aggregate.reconcile(decodeSyncResponse(job.wire, aggregateModel));
        const actual = await client.record.reconcile(decodeSyncResponse(job.wire, recordModel));
        assert.deepEqual(actual.previews, expected.previews, `${phase}: rebased previews`);
        assert.ok(actual.status.confirmedSequence >= before.confirmedSequence, `${phase}: late responses cannot move cursors backward`);
        if (actual.status.acceptedAwaitingCount > 0) coverage.futureAcceptances++;
        await compareClient(client, `${phase}: after delivery`);
      }

      // Guarantee a transformed future acceptance beyond a bounded two-entry page.
      for (let index = 1; index <= 3; index++) {
        await enqueue(0, "note-1", `bootstrap-${seed}-${index}`);
        const response = await exchange(await prepare(0));
        await deliver(response);
        lateBootstrapResponses.push(response);
      }
      await enqueue(1, "note-2", `  independent-${seed}  `);
      const future = await exchange(await prepare(1));
      await deliver(future);
      assert.equal((await clients[1].record.status()).acceptedAwaitingCount, 1);
      assert.equal((await clients[1].record.status()).confirmedSequence, 2);
      assert.equal((await clients[1].record.get("notes", ["note-2"])).row!.title, `independent-${seed}`);
      lateBootstrapResponses.push(future);
      await enqueue(2, "note-1", `stale-${seed}`);
      const stale = await exchange(await prepare(2));
      assert.equal(decodeSyncResponse(stale.wire, recordModel).decisions[0].status, "rejected");
      await deliver(stale);
      lateBootstrapResponses.push(stale);

      for (let step = 0; step < 100; step++) {
        phase = `seed ${seed}, step ${step}`;
        const action = random();
        const clientIndex = choose(clients);
        if (action < 0.32) {
          const id = random() < 0.08 ? "missing" : random() < 0.5 ? "note-1" : "note-2";
          const title = `title-${seed}-${step}`;
          const variation = random();
          await enqueue(clientIndex, id, variation < 0.12 ? "   " : variation < 0.4 ? `  ${title}  ` : title);
        } else if (action < 0.59) {
          requests.push(await prepare(clientIndex));
        } else if (action < 0.81 && requests.length > 0) {
          const job = requests.splice(choose(requests), 1)[0];
          if (random() < 0.2) { coverage.lostRequests++; continue; }
          const response = await exchange(job);
          if (random() >= 0.3) responses.push(response);
          else coverage.lostResponses++;
          if (random() < 0.25) { requests.push(job); coverage.duplicatedRequests++; }
        } else if (responses.length > 0) {
          const job = responses.splice(choose(responses), 1)[0];
          await deliver(job);
          if (random() < 0.25) { responses.push(job); coverage.duplicatedResponses++; }
        }
      }

      // Successful communication must settle all accepted, rejected, and unavailable
      // previews. A bound makes missing progress fail deterministically.
      let converged = false;
      for (let round = 0; round < 120; round++) {
        phase = `seed ${seed}, drain ${round}`;
        for (let clientIndex = 0; clientIndex < clients.length; clientIndex++) {
          await deliver(await exchange(await prepare(clientIndex)));
        }
        const canonical = await aggregateStore.read({ baseSequence: 0, maximumEntries: 256, identities: [] });
        const snapshots = await Promise.all(clients.map(client => client.aggregate.read()));
        if (snapshots.every(snapshot => snapshot.outbox.length === 0 && snapshot.confirmedSequence === canonical.headSequence)) {
          converged = true;
          break;
        }
      }
      assert.equal(converged, true, `Seed ${seed} failed to settle all work`);
      const canonical = await aggregateStore.read({ baseSequence: 0, maximumEntries: 256, identities: [] });
      assert.equal(new Set(canonical.entries.map(entry => entry.operationId)).size, canonical.headSequence);
      assert.deepEqual(canonical.entries.reduce((state, entry) => aggregateModel.applyCommitted(state, entry.operation), genesisState), canonical.state);
      for (const [clientIndex, client] of clients.entries()) {
        const snapshot = await compareClient(client, `seed ${seed}: converged`);
        assert.deepEqual(snapshot.confirmedState, canonical.state);
        assert.deepEqual(snapshot.visibleState, canonical.state);
        const notices = await readRecordResolutions(client.record);
        assert.equal(notices.length, localCounts[clientIndex], "Every local intent receives exactly one resolution");
        const ids = notices.map(decision => decision.operationId);
        await client.aggregate.acknowledgeResolutions(ids);
        await client.record.acknowledgeResolutions(ids);
      }

      // Drain every old request and out-of-order response after the UI has
      // acknowledged outcomes. Retained identities must prevent repeat notices.
      phase = `seed ${seed}: after acknowledgement`;
      const authorityRevision = (await recordAuthorityDatabase.transaction("readonly", () => undefined)).revision;
      const lateResponses = [...responses, ...lateBootstrapResponses, ...lateBootstrapResponses];
      for (const job of [...requests, ...retries]) lateResponses.push(await exchange(job));
      while (lateResponses.length > 0) await deliver(lateResponses.splice(choose(lateResponses), 1)[0]);
      assert.deepEqual(await aggregateStore.read({ baseSequence: 0, maximumEntries: 256, identities: [] }), canonical);
      assert.equal((await recordAuthorityDatabase.transaction("readonly", () => undefined)).revision, authorityRevision);
      for (const client of clients) {
        const snapshot = await compareClient(client, `seed ${seed}: late traffic settled`);
        assert.deepEqual(snapshot.visibleState, canonical.state);
        assert.deepEqual(await readRecordResolutions(client.record), []);
        assert.deepEqual(snapshot.resolutions, []);
      }
    });
  }
  for (const [name, count] of Object.entries(coverage)) assert.ok(count > 0, `Schedules must exercise ${name}`);
});
