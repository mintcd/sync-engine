import type { SyncRequest, SyncResponse } from "@mintcd/sync-engine";
import type { NoteIntent, NoteOperation, NoteRejection } from "./fixtures/notes.js";

import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeSyncRequest, decodeSyncResponse, encodeSyncRequest, encodeSyncResponse } from '@mintcd/sync-engine';
import { createMemoryAuthorityStore, createMemoryReplicaStore } from '@mintcd/sync-engine/adapters/memory';
import { createSyncAuthority } from '@mintcd/sync-engine/server';
import { createIntent, initialState, model, policy } from './fixtures/notes.js';

function setup(streamId: string, numberOfClients = 3) {
  const store = createMemoryAuthorityStore({ streamId, initialState, operation: model.operation, rejection: model.rejection });
  const authority = createSyncAuthority({ store, model, policy });
  const clients = Array.from({ length: numberOfClients }, (_, index) => createMemoryReplicaStore({
    streamId, clientId: `browser-${index}`, initialState, model,
  }));
  async function exchange(request: SyncRequest<NoteIntent>) {
    const wireRequest = decodeSyncRequest(encodeSyncRequest(request, model), model);
    const response = await authority.synchronize(wireRequest, undefined);
    return decodeSyncResponse(encodeSyncResponse(response, model), model);
  }
  return { store, authority, clients, exchange };
}

test('package exports compose a locally saved edit, transformed acceptance, and remote rejection', async () => {
  const { store, clients: [alice, bob], exchange } = setup('notes/example', 2);
  const receipt = await alice.enqueue({ operationId: 'rename-alice', intent: createIntent('Untitled', '  Shared title  ') });
  assert.equal(receipt.clientSequence, 1);
  assert.equal((await alice.read()).visibleState.title, '  Shared title  ');
  assert.equal((await store.read({ baseSequence: 0, maximumEntries: 1, identities: [] })).headSequence, 0);

  // Bob's edit was valid locally but races with Alice's eventual acceptance.
  await bob.enqueue({ operationId: 'rename-bob', intent: createIntent('Untitled', 'Another title') });
  await alice.reconcile(await exchange(await alice.prepareSyncRequest()));
  await bob.reconcile(await exchange(await bob.prepareSyncRequest()));
  assert.deepEqual((await alice.read()).confirmedState, { title: 'Shared title' });
  assert.deepEqual((await bob.read()).confirmedState, { title: 'Shared title' });
  assert.equal((await bob.read()).outbox.length, 0);
  assert.equal((await bob.readResolutions())[0].status, 'rejected');
  const accepted = (await alice.readResolutions())[0];
  assert.ok(accepted.status === 'accepted');
  assert.equal(accepted.operation.title, 'Shared title');
});

function randomGenerator(seed: number) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 0x100000000;
  };
}

test('replicas converge after generated loss, duplication, delay, and concurrent local edits', async (t) => {
  for (let seed = 1; seed <= 12; seed++) {
    await t.test(`seed ${seed}`, async () => {
      const { store, clients, exchange } = setup(`notes/random-${seed}`);
      const random = randomGenerator(seed);
      const choose = (array: readonly unknown[]) => Math.floor(random() * array.length);
      const requests: { clientIndex: number; request: SyncRequest<NoteIntent> }[] = [];
      const responses: { clientIndex: number; response: SyncResponse<NoteOperation, NoteRejection> }[] = [];
      const localCounts = clients.map(() => 0);

      async function deliver({ clientIndex, response }: { clientIndex: number; response: SyncResponse<NoteOperation, NoteRejection> }) {
        const before = await clients[clientIndex].read();
        const after = await clients[clientIndex].reconcile(response);
        assert.ok(after.confirmedSequence >= before.confirmedSequence, 'late responses cannot move a cursor backward');
        const canonical = await store.read({ baseSequence: 0, maximumEntries: 256, identities: [] });
        assert.deepEqual(after.entries, canonical.entries.slice(0, after.confirmedSequence), 'every confirmed replica is an exact canonical prefix');
      }

      for (let step = 0; step < 120; step++) {
        const action = random();
        const clientIndex = choose(clients);
        const client = clients[clientIndex];
        if (action < 0.32) {
          const snapshot = await client.read();
          const count = ++localCounts[clientIndex];
          const title = `title-${seed}-${step}`;
          await client.enqueue({
            operationId: `${clientIndex}/${count}`,
            intent: createIntent(snapshot.visibleState.title, random() < 0.2 ? ` ${title} ` : title),
          });
        } else if (action < 0.59) {
          requests.push({ clientIndex, request: await client.prepareSyncRequest({ maximumProposals: 2, maximumEntries: 2 }) });
        } else if (action < 0.81 && requests.length > 0) {
          const job = requests.splice(choose(requests), 1)[0];
          if (random() < 0.2) continue; // Request lost before the authority sees it.
          const response = await exchange(job.request);
          if (random() >= 0.3) responses.push({ clientIndex: job.clientIndex, response }); // Response may be lost after commit.
          if (random() < 0.25) requests.push(job); // Duplicate request, potentially much later.
        } else if (responses.length > 0) {
          const job = responses.splice(choose(responses), 1)[0];
          await deliver(job);
          if (random() < 0.25) responses.push(job);
        }
      }

      // Communication now succeeds. Bound rounds so a stalled protocol fails the test.
      let converged = false;
      for (let round = 0; round < 120; round++) {
        await Promise.all(clients.map(async (client, clientIndex) => {
          const request = await client.prepareSyncRequest({ maximumProposals: 2, maximumEntries: 2 });
          await deliver({ clientIndex, response: await exchange(request) });
        }));
        const head = (await store.read({ baseSequence: 0, maximumEntries: 256, identities: [] })).headSequence;
        const snapshots = await Promise.all(clients.map((client) => client.read()));
        if (snapshots.every((snapshot) => snapshot.outbox.length === 0 && snapshot.confirmedSequence === head)) {
          converged = true;
          break;
        }
      }
      assert.equal(converged, true, 'successful exchanges must eventually settle all work');
      const canonical = await store.read({ baseSequence: 0, maximumEntries: 256, identities: [] });
      assert.equal(new Set(canonical.entries.map((entry) => entry.operationId)).size, canonical.headSequence);
      assert.deepEqual(canonical.entries.reduce((state, entry) => model.applyCommitted(state, entry.operation), initialState), canonical.state);
      for (const [clientIndex, client] of clients.entries()) {
        const snapshot = await client.read();
        assert.deepEqual(snapshot.confirmedState, canonical.state);
        assert.deepEqual(snapshot.visibleState, canonical.state);
        const resolutions = await client.readResolutions();
        assert.equal(resolutions.length, localCounts[clientIndex], 'each local intent has exactly one resolution');
        await client.acknowledgeResolutions(resolutions.map((decision) => decision.operationId));
      }

      // Even very late retry/response traffic cannot append twice or resurrect notices.
      for (const job of requests) responses.push({ clientIndex: job.clientIndex, response: await exchange(job.request) });
      while (responses.length > 0) await deliver(responses.splice(choose(responses), 1)[0]);
      const final = await store.read({ baseSequence: 0, maximumEntries: 256, identities: [] });
      assert.deepEqual(final, canonical);
      for (const client of clients) {
        assert.deepEqual(await client.readResolutions(), []);
        assert.deepEqual((await client.read()).visibleState, final.state);
      }
    });
  }
});
