import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import { createDatabase, createQueryBuilder } from '@mintcd/sync-engine/database'
import { createSyncEngine, type ConflictEvent, type SyncStatus } from '@mintcd/sync-engine'
import { DirectSyncTransport, type SyncTransport } from '@mintcd/sync-engine/client'
import { D1RemoteStorage, IndexedDBLocalStorage } from '@mintcd/sync-engine/storage'
import { createMemoryIDBFactory, MemoryIDBKeyRange } from '../testing/idb.ts'
import { localWorker } from '../testing/miniflare.ts'

const company = defineSchema({
  Employee: { manager: 'Employee', worksIn: 'Department', salary: Type.Int },
  Department: { secretary: 'Employee', departmentName: Type.String },
}, ({ Employee, Department }) => [
  equal(Employee.manager.worksIn, Employee.worksIn),
  equal(Department.secretary.worksIn, Department),
  lessThanOrEqual(Employee.salary, Employee.manager.salary),
])

test('SyncEngine handles offline writes, status transitions, conflict notifications, and compaction recovery', async () => {
  const mf = localWorker()
  const idb = createMemoryIDBFactory()
  try {
    const d1 = await mf.getD1Database('DB') as unknown as D1Database
    const remote = new D1RemoteStorage(d1, company)
    await remote.initialize()

    const adminDb = createDatabase(company, remote.driver('acme', { origin: 'admin' }))
    await adminDb.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
      tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
    })

    // Flaky transport wrapper to simulate offline / online transitions.
    let online = true
    const direct = new DirectSyncTransport(remote)
    const flakyTransport: SyncTransport = {
      query: (s, q) => online ? direct.query(s, q) : Promise.reject(new Error('Network offline')),
      push: (s, txs) => online ? direct.push(s, txs) : Promise.reject(new Error('Network offline')),
      pull: (s, st, seq) => online ? direct.pull(s, st, seq) : Promise.reject(new Error('Network offline')),
      snapshot: (s, st, opts) => online ? direct.snapshot(s, st, opts) : Promise.reject(new Error('Network offline')),
    }

    const local = new IndexedDBLocalStorage(company, {
      name: 'engine-test-db',
      replica: 'partial',
      replicaId: 'phone-1',
      indexedDB: idb,
      keyRange: MemoryIDBKeyRange,
    })

    const conflicts: ConflictEvent[] = []
    const statuses: SyncStatus['state'][] = []
    const engine = createSyncEngine({
      schema: company,
      scope: 'acme',
      local,
      remote: flakyTransport,
      snapshotPageSize: 1,
      onConflict: c => conflicts.push(c),
    })
    const unsubStatus = engine.onStatusChange(s => statuses.push(s.state))

    await engine.initialize()
    const qb = createQueryBuilder(company)
    const samOnly = qb.from('Employee').select().whereId('sam').toStream('sam-pt')
    await engine.subscribe(samOnly)

    assert.equal(engine.status().state, 'idle')
    assert.equal(engine.status().confirmedSeq, 1)
    assert.deepEqual(engine.status().activeStreams, ['sam-pt'])

    // Go offline and write an edit (Ada is unknown -> Sam=120 admitted optimistically under K3).
    online = false
    const writeRes = await engine.database.from('Employee').update({ salary: 120 }).whereId('sam').exec()
    assert.equal(writeRes.ok, true)
    assert.equal(engine.status().pendingCount, 1)

    await assert.rejects(() => engine.sync(), /Network offline/)
    assert.equal(engine.status().state, 'offline')
    assert.equal(engine.status().pendingCount, 1)

    // Come back online -> sync pushes Sam=120 -> D1 rejects -> conflict fired & Sam restored to 70!
    online = true
    const summary = await engine.sync()
    assert.equal(summary.conflicts.length, 1)
    assert.equal(conflicts.length, 1)
    assert.equal(engine.status().state, 'idle')
    assert.equal(engine.status().pendingCount, 0)
    assert.equal((await engine.database.from('Employee').select().whereId('sam').exec()).rows[0].values.salary, 70)

    // Advance remote and compact log past engine.confirmedSeq to force snapshot fallback (`resynced: true`)!
    await adminDb.from('Employee').update({ salary: 78 }).whereId('sam').exec()
    await remote.compact('acme', (await remote.getScopeState('acme')).lastSeq)

    const recovered = await engine.sync()
    assert.equal(recovered.resynced, true)
    assert.equal(recovered.confirmedSeq, 2)
    assert.equal((await engine.database.from('Employee').select().whereId('sam').exec()).rows[0].values.salary, 78)
    assert.ok(statuses.includes('syncing'))
    assert.ok(statuses.includes('offline'))

    unsubStatus()
    engine.close()
  } finally {
    await mf.dispose()
  }
})
