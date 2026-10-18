import type { SyncRequest } from "@mintcd/sync-engine";
import { createMemoryRecordDatabase } from '@mintcd/sync-engine/adapters/memory';
import { openRecordReplica } from '@mintcd/sync-engine/records';
import { createRecordSyncAuthority } from '@mintcd/sync-engine/server';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { RenameIntent } from "./fixtures/record-notes.js";
import { initialRows, recordModel, recordPolicy, schema } from './fixtures/record-notes.js';

const database = () => createMemoryRecordDatabase({ streamId: 'notes/roles', schema, initialRows });
const pull: SyncRequest<RenameIntent> = { protocolVersion: 1, streamId: 'notes/roles', contractVersion: recordModel.contractVersion, baseSequence: 0, maximumEntries: 10, proposals: [] };
const mismatch = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'contract-mismatch';

test('a stream database cannot mix replica and authority protocol tables', async () => {
  const serverDatabase = database();
  const server = createRecordSyncAuthority({ database: serverDatabase, model: recordModel, policy: recordPolicy });
  await server.synchronize(pull, undefined);
  await assert.rejects(openRecordReplica({ database: serverDatabase, clientId: 'browser', model: recordModel }), mismatch);
  assert.equal((await serverDatabase.transaction('readonly', tx => tx.getInternal('meta', ['replica']))).value, undefined);

  const clientDatabase = database();
  await openRecordReplica({ database: clientDatabase, clientId: 'browser', model: recordModel });
  const invalid = createRecordSyncAuthority({ database: clientDatabase, model: recordModel, policy: recordPolicy });
  await assert.rejects(invalid.synchronize(pull, undefined), mismatch);
  assert.equal((await clientDatabase.transaction('readonly', tx => tx.getInternal('meta', ['authority']))).value, undefined);
});

test('async authority read declarations abort before retaining rows or protocol state', async () => {
  const store = database();
  const authority = createRecordSyncAuthority({ database: store,
    model: { ...recordModel, intentReads: async () => { throw new Error('Async declarations are not supported.'); } } as unknown as typeof recordModel, policy: recordPolicy });
  const client = await openRecordReplica({ database: database(), clientId: 'browser', model: recordModel });
  await client.enqueue({ operationId: 'rename', intent: { kind: 'rename', id: 'note-1', baseTitle: 'Untitled', title: 'New title' } });
  await assert.rejects(authority.synchronize(await client.prepareSyncRequest(), undefined), error => error instanceof Error && 'code' in error && error.code === 'invalid-input');
  const snapshot = await store.transaction('readonly', async tx => ({ meta: await tx.getInternal('meta', ['authority']), row: await tx.get('confirmed', 'notes', ['note-1']) }));
  assert.equal(snapshot.revision, 0);
  assert.equal(snapshot.value.meta, undefined);
  assert.equal(snapshot.value.row!.title, 'Untitled');
});
