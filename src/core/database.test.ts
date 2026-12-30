import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import {
  createLocalReplicaState, createRemoteState, installSnapshot, pullStreamDeltas, rebase,
  takeStreamSnapshot, commitAuthoritativeBatch,
} from '@mintcd/sync-engine/mutation'
import {
  createLocalDatabase, createQueryBuilder, createRemoteDatabase,
  type Database,
} from '@mintcd/sync-engine/database'

const company = defineSchema({
  Employee: { manager: 'Employee', worksIn: 'Department', salary: Type.Int },
  Department: { secretary: 'Employee', departmentName: Type.String },
}, ({ Employee, Department }) => [
  equal(Employee.manager.worksIn, Employee.worksIn),
  equal(Department.secretary.worksIn, Department),
  lessThanOrEqual(Employee.salary, Employee.manager.salary),
])

// Shared application workflow executed identically against remote AND local databases.
async function runSharedWorkflow(db: Database<typeof company>) {
  // Cyclic creation inside one atomic transaction.
  const seeded = await db.transaction(tx => {
    tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
    tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
    tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
  })
  assert.equal(seeded.ok, true)

  // Filtered select with ordering and pagination.
  const topEarners = await db.from('Employee')
    .select()
    .where('worksIn', '=', 'sales')
    .where('salary', '>=', 70)
    .limit(1)
    .exec()
  assert.equal(topEarners.complete, true)
  assert.deepEqual(topEarners.rows.map(r => r.id), ['ada'])
  assert.equal(topEarners.next, 'ada')

  // Field-guarded update on Sam.
  const raised = await db.from('Employee')
    .update({ salary: 85 })
    .whereId('sam')
    .exec()
  assert.equal(raised.ok, true)
  if (raised.ok) {
    assert.deepEqual(raised.guards, [
      { kind: 'fieldEquals', entity: 'Employee', id: 'sam', arrow: 'salary', value: 70 },
    ])
  }

  // Point lookup verifies updated value with static types.
  const sam = await db.from('Employee').select().whereId('sam').exec()
  assert.equal(sam.rows.length, 1)
  assert.equal(sam.rows[0].values.salary, 85)

  // Predicate-targeted update across multiple rows.
  const cut = await db.from('Employee')
    .update({ salary: 65 })
    .where('salary', '<', 90)
    .exec()
  assert.equal(cut.ok, true)

  const afterCut = await db.from('Employee').select().whereId('sam').exec()
  assert.equal(afterCut.rows[0].values.salary, 65)

  // Invalid salary change (Ada 100 -> 50 < Sam 65) fails atomically.
  const bad = await db.from('Employee').update({ salary: 50 }).whereId('ada').exec()
  assert.equal(bad.ok, false)
  if (!bad.ok) assert.equal(bad.reason.kind, 'invariantViolation')

  // Reassign secretary and delete Sam in one transaction.
  const removed = await db.transaction(tx => {
    tx.from('Department').update({ secretary: 'ada' }).whereId('sales')
    tx.from('Employee').delete().whereId('sam')
  })
  assert.equal(removed.ok, true)
  const gone = await db.from('Employee').select().whereId('sam').exec()
  assert.deepEqual(gone.rows, [])
}

test('the exact same Database QueryBuilder workflow runs on both remote and local stores', async () => {
  let remoteState = createRemoteState('acme')
  const remoteDb = createRemoteDatabase(company, {
    getState: () => remoteState,
    setState: next => { remoteState = next },
  })
  await runSharedWorkflow(remoteDb)
  assert.equal(remoteState.lastSeq, 4)

  let localState = createLocalReplicaState('acme', 'phone', 'complete')
  const localDb = createLocalDatabase(company, {
    getState: () => localState,
    setState: next => { localState = next },
  })
  await runSharedWorkflow(localDb)
  assert.equal(localState.pending.length, 4)
})

test('pure createQueryBuilder builds typed Query, Stream and WriteOperation ASTs', () => {
  const qb = createQueryBuilder(company)
  const salesStream = qb.from('Employee')
    .select()
    .where('worksIn', '=', 'sales')
    .where('salary', '>=', 70)
    .toStream('sales-high')

  assert.deepEqual(salesStream, {
    id: 'sales-high',
    coverageMode: 'predicate',
    entity: 'Employee',
    where: [
      { kind: 'eq', arrow: 'worksIn', value: 'sales' },
      { kind: 'gte', arrow: 'salary', value: 70 },
    ],
  })

  assert.deepEqual(qb.from('Department').select().toStream('all-depts'), {
    id: 'all-depts', coverageMode: 'fullEntity', entity: 'Department',
  })
  assert.deepEqual(qb.from('Employee').select().whereId('sam').toStream('sam-pt'), {
    id: 'sam-pt', coverageMode: 'point', entity: 'Employee', key: 'sam',
  })
  assert.deepEqual(qb.from('Employee').delete().whereId('sam').guard('none').toOperation(), {
    kind: 'delete',
    entity: 'Employee',
    target: { kind: 'id', key: 'sam' },
    guard: 'none',
  })
})

test('local Database emits pending version tokens on chained offline writes and syncs to remote', async () => {
  let remoteState = createRemoteState('acme')
  const remoteDb = createRemoteDatabase(company, {
    getState: () => remoteState,
    setState: next => { remoteState = next },
  })
  await remoteDb.transaction(tx => {
    tx.from('Department').insert('sales', { secretary: 'ada', departmentName: 'Sales' })
    tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
  })

  const qb = createQueryBuilder(company)
  let localState = createLocalReplicaState('acme', 'phone', 'complete')
  localState = installSnapshot(company, localState, takeStreamSnapshot(remoteState, qb.from('Department').select().toStream('d'))).state
  localState = installSnapshot(company, localState, takeStreamSnapshot(remoteState, qb.from('Employee').select().toStream('e'))).state

  const localDb = createLocalDatabase(company, {
    getState: () => localState,
    setState: next => { localState = next },
  })

  const ins = await localDb.from('Employee')
    .insert('eve', { manager: 'ada', worksIn: 'sales', salary: 75 })
    .exec({ txId: 'tx-eve-1' })
  assert.equal(ins.ok, true)

  const upd = await localDb.from('Employee')
    .update({ salary: 90 })
    .whereId('eve')
    .guard('row')
    .exec({ txId: 'tx-eve-2' })
  assert.equal(upd.ok, true)
  if (upd.ok) {
    assert.deepEqual(upd.guards, [
      { kind: 'exists', entity: 'Employee', id: 'eve', version: { kind: 'pending', origin: 'phone', txId: 'tx-eve-1' } },
    ])
  }

  // Push both pending transactions to remote and rebase local replica.
  const pushed = commitAuthoritativeBatch(company, remoteState, localState.pending)
  assert.deepEqual(pushed.outcomes.map(o => o.status), ['accepted', 'accepted'])
  remoteState = pushed.state
  const pulled = pullStreamDeltas(remoteState, localState.streams, localState.confirmedSeq)
  assert.equal(pulled.resyncRequired, false)
  if (!pulled.resyncRequired) {
    localState = rebase(company, localState, {
      throughSeq: pulled.throughSeq,
      streamDeltas: pulled.streamDeltas,
      outcomes: pushed.outcomes,
    }).state
  }
  assert.equal(localState.pending.length, 0)
  const eveRemote = await remoteDb.from('Employee').select().whereId('eve').exec()
  const eveLocal = await localDb.from('Employee').select().whereId('eve').exec()
  assert.deepEqual(eveLocal.rows, eveRemote.rows)
})

test('partial local Database rejects uncovered predicate writes and allows entities with an arrow named id', async () => {
  const qb = createQueryBuilder(company)
  const salesStream = qb.from('Employee').select().where('worksIn', '=', 'sales').toStream('sales')
  let partialState = createLocalReplicaState('acme', 'phone', 'partial', [salesStream])
  const partialDb = createLocalDatabase(company, {
    getState: () => partialState,
    setState: next => { partialState = next },
  })

  // Uncovered predicate update is rejected safely.
  const uncovered = await partialDb.from('Employee').update({ salary: 50 }).where('salary', '>', 10).exec()
  assert.equal(uncovered.ok, false)
  if (!uncovered.ok) assert.equal(uncovered.reason.kind, 'invalidEffect')

  // Entity declaring an arrow literally named `id` has zero collision with primary key `id`.
  const tricky = defineSchema({ Node: { id: Type.String, weight: Type.Int } })
  let rState = createRemoteState('s')
  const rDb = createRemoteDatabase(tricky, {
    getState: () => rState,
    setState: next => { rState = next },
  })
  const created = await rDb.from('Node').insert('pk-1', { id: 'arrow-value', weight: 10 }).exec()
  assert.equal(created.ok, true)
  const found = await rDb.from('Node').select().whereId('pk-1').exec()
  assert.equal(found.rows[0].id, 'pk-1')
  assert.equal(found.rows[0].values.id, 'arrow-value')
})

test('compile-time type checks guard entities, arrows, operators and untargeted writes', () => {
  const qb = createQueryBuilder(company)

  // @ts-expect-error Unknown entity name.
  assert.throws(() => qb.from('Employe'), /Unknown entity/)

  // @ts-expect-error Ordering operator >= is only valid on Int arrows.
  qb.from('Employee').select().where('worksIn', '>=', 5)

  // @ts-expect-error Wrong value type for Int arrow salary.
  qb.from('Employee').select().where('salary', '=', '70')

  // @ts-expect-error Missing required arrow salary in insert.
  qb.from('Employee').insert('x', { manager: 'ada', worksIn: 'sales' })

  const untargetedDelete = qb.from('Employee').delete()
  // @ts-expect-error Untargeted delete has no toOperation/exec until whereId/where/all is called.
  assert.equal(untargetedDelete.toOperation, undefined)
})
