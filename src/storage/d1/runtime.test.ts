import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import { createDatabase, createQueryBuilder } from '@mintcd/sync-engine/database'
import { createPendingTransaction } from '@mintcd/sync-engine/mutation'
import { D1RemoteStorage } from '@mintcd/sync-engine/storage'
import { localWorker } from '../../testing/miniflare.ts'

const company = defineSchema({
  Employee: { manager: 'Employee', worksIn: 'Department', salary: Type.Int },
  Department: { secretary: 'Employee', departmentName: Type.String },
}, ({ Employee, Department }) => [
  equal(Employee.manager.worksIn, Employee.worksIn),
  equal(Department.secretary.worksIn, Department),
  lessThanOrEqual(Employee.salary, Employee.manager.salary),
])

async function withD1(run: (db: D1Database) => Promise<void>): Promise<void> {
  const mf = localWorker()
  try {
    const db = await mf.getD1Database('DB') as unknown as D1Database
    await run(db)
  } finally {
    await mf.dispose()
  }
}

test('D1RemoteStorage enforces cyclic deferred FKs and cross-row SQL checks atomically', async () => {
  await withD1(async d1 => {
    const storage = new D1RemoteStorage(d1, company)
    await storage.initialize()
    const db = createDatabase(company, storage.driver('acme'))

    // Cyclic creation in one transaction succeeds.
    const seed = await db.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
      tx.from('Department').insert('support', { secretary: 'jo', departmentName: 'Support' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
      tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
      tx.from('Employee').insert('jo', { manager: 'jo', worksIn: 'support', salary: 90 })
    })
    assert.equal(seed.ok, true)
    assert.equal((await storage.getScopeState('acme')).lastSeq, 1)

    // Raising Jo to 110 AND lowering Ada to 60 in one batch fails via Sam (70 > 60) and rolls back Jo too!
    const failed = await db.transaction(tx => {
      tx.from('Employee').update({ salary: 110 }).whereId('jo')
      tx.from('Employee').update({ salary: 60 }).whereId('ada')
    })
    assert.equal(failed.ok, false)
    if (!failed.ok) assert.equal(failed.reason.kind, 'invariantViolation')

    assert.equal((await storage.getScopeState('acme')).lastSeq, 1)
    assert.equal((await db.from('Employee').select().whereId('jo').exec()).rows[0].values.salary, 90)
    assert.equal((await db.from('Employee').select().whereId('ada').exec()).rows[0].values.salary, 100)

    // Deleting referenced Department 'sales' fails deferred FK and rolls back.
    const badDel = await db.from('Department').delete().whereId('sales').exec()
    assert.equal(badDel.ok, false)
    assert.equal((await db.from('Department').select().whereId('sales').exec()).rows.length, 1)
  })
})

test('D1RemoteStorage round-trips Bool, Int, String and Blob values through D1 bindings', async () => {
  const media = defineSchema({
    Asset: { active: Type.Bool, size: Type.Int, title: Type.String, bytes: Type.Blob },
  })
  await withD1(async d1 => {
    const storage = new D1RemoteStorage(d1, media)
    await storage.initialize()
    const db = createDatabase(media, storage.driver('s1'))

    const raw = new Uint8Array([0, 1, 127, 128, 255])
    const res = await db.from('Asset').insert('a1', {
      active: true,
      size: -42,
      title: 'hello',
      bytes: raw,
    }).exec()
    assert.equal(res.ok, true)

    const loaded = await db.from('Asset').select().whereId('a1').exec()
    assert.equal(loaded.rows.length, 1)
    assert.strictEqual(loaded.rows[0].values.active, true)
    assert.strictEqual(loaded.rows[0].values.size, -42)
    assert.strictEqual(loaded.rows[0].values.title, 'hello')
    assert.ok(loaded.rows[0].values.bytes instanceof Uint8Array)
    assert.deepEqual(loaded.rows[0].values.bytes, raw)

    // Verify blob survives sync_change codec round-trip in pullDeltas too.
    const stream = createQueryBuilder(media).from('Asset').select().toStream('all-assets')
    const deltas = await storage.pullDeltas('s1', [stream], 0)
    assert.equal(deltas.resyncRequired, false)
    if (!deltas.resyncRequired) {
      assert.equal(deltas.streamDeltas.length, 1)
      const ev = deltas.streamDeltas[0].event
      assert.equal(ev.kind, 'upsert')
      if (ev.kind === 'upsert') {
        assert.deepEqual(ev.values.bytes, raw)
        assert.strictEqual(ev.values.active, true)
      }
    }
  })
})

test('D1RemoteStorage handles retries, txIdReuse, chained pending tokens, revocation, deltas and compaction', async () => {
  await withD1(async d1 => {
    const storage = new D1RemoteStorage(d1, company)
    await storage.initialize()
    await storage.registerReplica('acme', 'phone', { issuer: 'https://auth.example', subject: 'user-1' })

    const db = createDatabase(company, storage.driver('acme', { origin: 'seed' }))
    await db.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
      tx.from('Department').insert('eng', { secretary: 'jo', departmentName: 'Engineering' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
      tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
      tx.from('Employee').insert('jo', { manager: 'jo', worksIn: 'eng', salary: 110 })
    })

    // Chained offline T1 (insert eve) -> T2 (patch eve guarded by pending(phone, t1)), pushed separately!
    const t1 = createPendingTransaction({
      meta: { scope: 'acme', origin: 'phone', originSeq: 1, txId: 't1' },
      guards: [{ kind: 'absent', entity: 'Employee', id: 'eve' }],
      effects: [{ kind: 'insert', entity: 'Employee', id: 'eve', values: { manager: 'ada', worksIn: 'sales', salary: 75 } }],
    })
    const t2 = createPendingTransaction({
      meta: { scope: 'acme', origin: 'phone', originSeq: 2, txId: 't2' },
      guards: [{ kind: 'exists', entity: 'Employee', id: 'eve', version: { kind: 'pending', origin: 'phone', txId: 't1' } }],
      effects: [{ kind: 'patch', entity: 'Employee', id: 'eve', values: { salary: 85 } }],
    })

    const out1 = await storage.commitBatch('acme', [t1])
    assert.deepEqual(out1, [{ status: 'accepted', txId: 't1', seq: 2 }])

    // Retry T1 idempotently.
    const retry1 = await storage.commitBatch('acme', [t1])
    assert.deepEqual(retry1, [{ status: 'accepted', txId: 't1', seq: 2, deduplicated: true }])

    // Tampered T1 with same txId -> txIdReuse.
    const tamper = createPendingTransaction({
      meta: { scope: 'acme', origin: 'phone', originSeq: 1, txId: 't1' },
      guards: [],
      effects: [{ kind: 'patch', entity: 'Employee', id: 'sam', values: { salary: 99 } }],
    })
    assert.deepEqual(await storage.commitBatch('acme', [tamper]), [
      { status: 'rejected', txId: 't1', reason: { kind: 'txIdReuse' } },
    ])

    // Push T2 in a separate call -> D1 resolves pending(phone, t1) from sync_log!
    const out2 = await storage.commitBatch('acme', [t2])
    assert.deepEqual(out2, [{ status: 'accepted', txId: 't2', seq: 3 }])

    // Move eve from sales -> eng: pullDeltas on sales stream must emit `leave` (not `delete`)!
    const qb = createQueryBuilder(company)
    const salesStream = qb.from('Employee').select().where('worksIn', '=', 'sales').toStream('sales')
    await db.from('Employee').update({ manager: 'jo', worksIn: 'eng' }).whereId('eve').exec()

    const pulled = await storage.pullDeltas('acme', [salesStream], 3)
    assert.equal(pulled.resyncRequired, false)
    if (!pulled.resyncRequired) {
      assert.equal(pulled.throughSeq, 4)
      assert.deepEqual(pulled.streamDeltas, [
        { streamId: 'sales', event: { kind: 'leave', entity: 'Employee', id: 'eve' } },
      ])
    }

    // Paginated snapshotPage orders deterministically by id.
    const page1 = await storage.snapshotPage('acme', salesStream, { limit: 1 })
    assert.equal(page1.snapshotSeq, 4)
    assert.deepEqual(page1.rows.map(r => r.id), ['ada'])
    assert.equal(page1.next, 'ada')
    const page2 = await storage.snapshotPage('acme', salesStream, { after: page1.next, limit: 1 })
    assert.deepEqual(page2.rows.map(r => r.id), ['sam'])
    assert.equal(page2.next, undefined)

    // Compaction advances minRetainedSeq and per-replica minRetainedOriginSeq.
    await storage.compact('acme', 4, new Map([['phone', 2]]))
    assert.deepEqual(await storage.pullDeltas('acme', [salesStream], 3), { resyncRequired: true })

    // Stale unseen originSeq <= 2 is rejected with resyncRequired.
    const stale = createPendingTransaction({
      meta: { scope: 'acme', origin: 'phone', originSeq: 2, txId: 't-unseen-old' },
      guards: [],
      effects: [{ kind: 'patch', entity: 'Employee', id: 'sam', values: { salary: 72 } }],
    })
    assert.deepEqual(await storage.commitBatch('acme', [stale]), [
      { status: 'rejected', txId: 't-unseen-old', reason: { kind: 'resyncRequired' } },
    ])

    // Revoking replica blocks further commits.
    await storage.revokeReplica('acme', 'phone')
    assert.equal((await storage.getReplicaAuth('acme', 'phone'))?.state, 'revoked')
    const afterRevoke = createPendingTransaction({
      meta: { scope: 'acme', origin: 'phone', originSeq: 3, txId: 't-after-revoke' },
      guards: [],
      effects: [{ kind: 'patch', entity: 'Employee', id: 'sam', values: { salary: 73 } }],
    })
    assert.deepEqual(await storage.commitBatch('acme', [afterRevoke]), [
      { status: 'rejected', txId: 't-after-revoke', reason: { kind: 'resyncRequired' } },
    ])
  })
})

test('D1RemoteStorage isolates scopes within the same database', async () => {
  await withD1(async d1 => {
    const storage = new D1RemoteStorage(d1, company)
    await storage.initialize()
    const acme = createDatabase(company, storage.driver('acme'))
    const beta = createDatabase(company, storage.driver('beta'))

    await acme.transaction(tx => {
      tx.from('Department').insert('d1', { secretary: 'e1', departmentName: 'Acme Sales' })
      tx.from('Employee').insert('e1', { manager: 'e1', worksIn: 'd1', salary: 100 })
    })
    assert.equal((await beta.from('Employee').select().exec()).rows.length, 0)
    assert.equal((await storage.getScopeState('acme')).lastSeq, 1)
    assert.equal((await storage.getScopeState('beta')).lastSeq, 0)
  })
})
