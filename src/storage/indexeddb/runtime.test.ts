import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import { createDatabase, createQueryBuilder } from '@mintcd/sync-engine/database'
import {
  D1RemoteStorage, decodePayload, encodePayload, IndexedDBLocalStorage,
} from '@mintcd/sync-engine/storage'
import { createMemoryIDBFactory, MemoryIDBKeyRange } from '../../testing/idb.ts'
import { localWorker } from '../../testing/miniflare.ts'

const company = defineSchema({
  Employee: { manager: 'Employee', worksIn: 'Department', salary: Type.Int },
  Department: { secretary: 'Employee', departmentName: Type.String },
}, ({ Employee, Department }) => [
  equal(Employee.manager.worksIn, Employee.worksIn),
  equal(Department.secretary.worksIn, Department),
  lessThanOrEqual(Employee.salary, Employee.manager.salary),
])

test('versioned binary payload codec round-trips primitives, Uint8Array blobs and nested records', () => {
  const sample = {
    flag: true,
    off: false,
    count: -9007199254740991,
    max: 9007199254740991,
    text: 'héllo 🚀',
    bytes: new Uint8Array([0, 42, 255]),
    nil: null,
    list: [1, 'two', new Uint8Array([7, 8])],
  }
  const encoded = encodePayload(sample)
  assert.ok(encoded instanceof Uint8Array)
  assert.deepEqual(decodePayload(encoded), sample)
  // Also accepts plain number[] as returned by some D1 bindings.
  assert.deepEqual(decodePayload([...encoded]), sample)
})

test('IndexedDBLocalStorage runs unified Database API and persists state across close/reopen', async () => {
  const idb = createMemoryIDBFactory()
  const local1 = new IndexedDBLocalStorage(company, {
    name: 'acme-local',
    replica: 'complete',
    replicaId: 'phone-1',
    indexedDB: idb,
    keyRange: MemoryIDBKeyRange,
  })
  await local1.initialize()
  await local1.setAuth('acme', { issuer: 'https://auth.example', subject: 'u1' })

  const db1 = createDatabase(company, local1.driver('acme'))
  const seeded = await db1.transaction(tx => {
    tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
    tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
    tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
  })
  assert.equal(seeded.ok, true)

  // Invalid salary edit rejected atomically; state remains unchanged.
  const bad = await db1.from('Employee').update({ salary: 60 }).whereId('ada').exec()
  assert.equal(bad.ok, false)
  assert.equal((await db1.from('Employee').select().whereId('ada').exec()).rows[0].values.salary, 100)

  local1.close()

  // Reopen same IndexedDB database and verify durability of rows, pending queue, and scope state.
  const local2 = new IndexedDBLocalStorage(company, {
    name: 'acme-local',
    replica: 'complete',
    indexedDB: idb,
    keyRange: MemoryIDBKeyRange,
  })
  await local2.initialize()
  const db2 = createDatabase(company, local2.driver('acme'))
  const state = await local2.getScopeState('acme')
  assert.equal(state.replica, 'phone-1')
  assert.equal(state.lastOriginSeq, 1)
  assert.equal((await local2.getPending('acme')).length, 1)
  assert.equal((await db2.from('Employee').select().whereId('sam').exec()).rows[0].values.salary, 70)
  local2.close()
})

test('end-to-end real D1 <-> IndexedDB partial sync: crash-resumable bootstrap, K3 rollback, leave, pinning and compaction', async () => {
  const mf = localWorker()
  const idb = createMemoryIDBFactory()
  try {
    const d1 = await mf.getD1Database('DB') as unknown as D1Database
    const remote = new D1RemoteStorage(d1, company)
    await remote.initialize()
    await remote.registerReplica('acme', 'phone', { issuer: 'https://auth.example', subject: 'user-1' })

    const remoteDb = createDatabase(company, remote.driver('acme', { origin: 'admin' }))
    await remoteDb.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
      tx.from('Department').insert('eng', { secretary: 'jo', departmentName: 'Engineering' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
      tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
      tx.from('Employee').insert('jo', { manager: 'jo', worksIn: 'eng', salary: 110 })
    })

    const qb = createQueryBuilder(company)
    const salesStream = qb.from('Employee').select().where('worksIn', '=', 'sales').toStream('sales')
    const highStream = qb.from('Employee').select().where('salary', '>=', 100).toStream('high')

    // 1. Multi-page bootstrap of `sales` (page size = 1) with simulated crash/reopen mid-bootstrap!
    const localA = new IndexedDBLocalStorage(company, {
      name: 'phone-partial',
      replica: 'partial',
      replicaId: 'phone',
      indexedDB: idb,
      keyRange: MemoryIDBKeyRange,
    })
    await localA.initialize()

    const p1 = await remote.snapshotPage('acme', salesStream, { limit: 1 })
    assert.deepEqual(p1.rows.map(r => r.id), ['ada'])
    assert.equal(p1.next, 'ada')
    await localA.stageSnapshotPage('acme', salesStream, p1.snapshotSeq, p1.rows, p1.next)

    // Before activation, staged rows must NOT leak into app_* queries!
    const localDbA = createDatabase(company, localA.driver('acme'))
    const preActivate = await localDbA.from('Employee').select().where('worksIn', '=', 'sales').exec()
    assert.equal(preActivate.complete, false)
    assert.deepEqual(preActivate.rows, [])

    // Simulate crash & reopen mid-bootstrap!
    localA.close()
    const local = new IndexedDBLocalStorage(company, {
      name: 'phone-partial',
      replica: 'partial',
      replicaId: 'phone',
      indexedDB: idb,
      keyRange: MemoryIDBKeyRange,
    })
    await local.initialize()
    const localDb = createDatabase(company, local.driver('acme'))

    // Resume from persisted pageCursor!
    const [boot] = await local.getStreams('acme')
    assert.equal(boot.status, 'bootstrapping')
    assert.equal(boot.pageCursor, 'ada')

    // Meanwhile, remote adds Eve to sales (seq 2) while client is mid-bootstrap!
    await remoteDb.from('Employee').insert('eve', { manager: 'ada', worksIn: 'sales', salary: 80 }).exec()

    // Download remaining page(s) + catch-up deltas from boot.snapshotSeq, then activate atomically!
    let cursor: string | undefined = boot.pageCursor
    while (cursor !== undefined) {
      const page = await remote.snapshotPage('acme', salesStream, { after: cursor, limit: 1 })
      await local.stageSnapshotPage('acme', salesStream, boot.snapshotSeq, page.rows, page.next)
      cursor = page.next
    }
    const catchup = await remote.pullDeltas('acme', [salesStream], boot.snapshotSeq)
    assert.equal(catchup.resyncRequired, false)
    if (!catchup.resyncRequired) {
      await local.activateStagedStream('acme', salesStream.id, catchup.throughSeq, catchup.streamDeltas)
    }

    const salesLoaded = await localDb.from('Employee').select().where('worksIn', '=', 'sales').exec()
    assert.equal(salesLoaded.complete, true)
    assert.deepEqual(salesLoaded.rows.map(r => r.id), ['ada', 'eve', 'sam'])

    // Subscribe to second overlapping stream `high` (salary >= 100 -> Ada & Jo).
    const highPage = await remote.snapshotPage('acme', highStream)
    await local.installSnapshot('acme', {
      stream: highStream,
      throughSeq: highPage.snapshotSeq,
      records: highPage.rows,
    })

    // 2. Partial-replica K3 optimistic write that violates remote-only constraint -> server rejects -> rollback!
    // Unsubscribe from `high` and subscribe only to point stream for `sam`? Easier: raise Eve's salary on a
    // second partial replica that caches only `sam` (without `ada`).
    const samOnly = qb.from('Employee').select().whereId('sam').toStream('sam-pt')
    const localSam = new IndexedDBLocalStorage(company, {
      name: 'sam-device',
      replica: 'partial',
      replicaId: 'tablet',
      indexedDB: idb,
      keyRange: MemoryIDBKeyRange,
    })
    await localSam.initialize()
    const samSnap = await remote.snapshotPage('acme', samOnly)
    await localSam.installSnapshot('acme', { stream: samOnly, throughSeq: samSnap.snapshotSeq, records: samSnap.rows })
    const samDb = createDatabase(company, localSam.driver('acme'))

    // Ada is unknown on tablet -> Sam=120 is admitted locally under K3!
    const badRaise = await samDb.from('Employee').update({ salary: 120 }).whereId('sam').exec()
    assert.equal(badRaise.ok, true)
    assert.equal((await samDb.from('Employee').select().whereId('sam').exec()).rows[0].values.salary, 120)

    // Push to real D1 -> D1 rejects (120 > 100) -> rebase rolls tablet back to 70!
    const badPush = await remote.commitBatch('acme', await localSam.getPending('acme'))
    assert.equal(badPush[0].status, 'rejected')
    const badRebase = await localSam.rebase('acme', {
      throughSeq: (await remote.getScopeState('acme')).lastSeq,
      streamDeltas: [],
      outcomes: badPush,
    })
    assert.equal(badRebase.conflicts.length, 1)
    assert.equal((await samDb.from('Employee').select().whereId('sam').exec()).rows[0].values.salary, 70)
    assert.equal((await localSam.getPending('acme')).length, 0)
    localSam.close()

    // 3. On `phone` (holds `sales` + `high`): move Ada & Sam to `eng` on D1 (leaving Eve as sales secretary).
    await remoteDb.transaction(tx => {
      tx.from('Employee').update({ manager: 'eve' }).whereId('eve')
      tx.from('Department').update({ secretary: 'eve' }).whereId('sales')
      tx.from('Employee').update({ manager: 'jo', worksIn: 'eng' }).whereId('ada')
      tx.from('Employee').update({ manager: 'ada', worksIn: 'eng' }).whereId('sam')
    })

    const activeStreams = (await local.getStreams('acme')).map(s => s.stream)
    const afterMove = await remote.pullDeltas('acme', activeStreams, (await local.getScopeState('acme')).confirmedSeq)
    assert.equal(afterMove.resyncRequired, false)
    if (!afterMove.resyncRequired) {
      await local.rebase('acme', {
        throughSeq: afterMove.throughSeq,
        streamDeltas: afterMove.streamDeltas,
        outcomes: [],
      })
    }

    // Ada left `sales` but remained in `high` -> still cached!
    assert.equal((await localDb.from('Employee').select().whereId('ada').exec()).rows.length, 1)
    // Sam left `sales` (its only stream) -> evicted to unknown (complete: false, 0 rows)!
    const samAfterLeave = await localDb.from('Employee').select().whereId('sam').exec()
    assert.equal(samAfterLeave.complete, false)
    assert.equal(samAfterLeave.rows.length, 0)

    // 4. Pending-pinned eviction: edit Eve offline, unsubscribe from `sales`, push to D1, rebase -> swept!
    const editEve = await localDb.from('Employee').update({ salary: 92 }).whereId('eve').exec()
    assert.equal(editEve.ok, true)
    await local.unsubscribeStream('acme', 'sales')
    // Eve is pinned by pending edit -> still readable!
    assert.equal((await localDb.from('Employee').select().whereId('eve').exec()).rows[0].values.salary, 92)

    const evePush = await remote.commitBatch('acme', await local.getPending('acme'))
    assert.equal(evePush[0].status, 'accepted')
    const eveRebase = await local.rebase('acme', {
      throughSeq: (await remote.getScopeState('acme')).lastSeq,
      streamDeltas: [],
      outcomes: evePush,
    })
    assert.equal(eveRebase.conflicts.length, 0)
    // Now settled and unowned -> cleanly swept to unknown!
    assert.equal((await localDb.from('Employee').select().whereId('eve').exec()).complete, false)
    // Meanwhile D1 holds Eve's committed salary = 92!
    assert.equal((await remoteDb.from('Employee').select().whereId('eve').exec()).rows[0].values.salary, 92)

    local.close()
  } finally {
    await mf.dispose()
  }
})
