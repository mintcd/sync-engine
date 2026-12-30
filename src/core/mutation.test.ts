import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import { type Stream } from '@mintcd/sync-engine/query'
import {
  commitAuthoritativeBatch, commitLocalOptimistic, compactRemoteLog, computeTransactionDigest,
  createLocalReplicaState, createPendingTransaction, createRemoteState, installSnapshot,
  pullStreamDeltas, rebase, sha256, takeStreamSnapshot, unsubscribeStream,
  type Effect, type Guard,
} from '@mintcd/sync-engine/mutation'

const company = defineSchema({
  Employee: { manager: 'Employee', worksIn: 'Department', salary: Type.Int },
  Department: { secretary: 'Employee', departmentName: Type.String },
}, ({ Employee, Department }) => [
  equal(Employee.manager.worksIn, Employee.worksIn),
  equal(Department.secretary.worksIn, Department),
  lessThanOrEqual(Employee.salary, Employee.manager.salary),
])

function seedRemote() {
  const remote0 = createRemoteState('acme')
  const seedTx = createPendingTransaction({
    meta: { scope: 'acme', origin: 'seed', originSeq: 1, txId: 't-seed' },
    guards: [
      { kind: 'absent', entity: 'Department', id: 'sales' },
      { kind: 'absent', entity: 'Employee', id: 'ada' },
      { kind: 'absent', entity: 'Employee', id: 'sam' },
    ],
    effects: [
      { kind: 'insert', entity: 'Department', id: 'sales', values: { secretary: 'sam', departmentName: 'Sales' } },
      { kind: 'insert', entity: 'Department', id: 'eng', values: { secretary: 'jo', departmentName: 'Engineering' } },
      { kind: 'insert', entity: 'Employee', id: 'ada', values: { manager: 'ada', worksIn: 'sales', salary: 100 } },
      { kind: 'insert', entity: 'Employee', id: 'sam', values: { manager: 'ada', worksIn: 'sales', salary: 70 } },
      { kind: 'insert', entity: 'Employee', id: 'jo', values: { manager: 'jo', worksIn: 'eng', salary: 110 } },
    ],
  })
  const res = commitAuthoritativeBatch(company, remote0, [seedTx])
  assert.equal(res.outcomes[0].status, 'accepted')
  return res.state
}

test('pure synchronous sha256 matches node:crypto bit-for-bit across sizes', () => {
  const samples = [
    new Uint8Array([]),
    new TextEncoder().encode('abc'),
    new TextEncoder().encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    new Uint8Array(200).map((_, i) => (i * 31) & 0xff),
  ]
  for (const sample of samples) {
    const expected = new Uint8Array(createHash('sha256').update(sample).digest())
    assert.deepEqual(sha256(sample), expected)
  }
})

test('computeTransactionDigest is key-order independent and sensitive to guards and blobs', () => {
  const g1: Guard[] = [{ kind: 'fieldEquals', entity: 'Employee', id: 'sam', arrow: 'salary', value: 70 }]
  const e1: Effect[] = [{ kind: 'insert', entity: 'Employee', id: 'eve', values: { salary: 80, manager: 'ada', worksIn: 'sales' } }]
  const e2: Effect[] = [{ kind: 'insert', entity: 'Employee', id: 'eve', values: { worksIn: 'sales', salary: 80, manager: 'ada' } }]
  assert.deepEqual(computeTransactionDigest(g1, e1), computeTransactionDigest(g1, e2))

  const g2: Guard[] = [{ kind: 'fieldEquals', entity: 'Employee', id: 'sam', arrow: 'salary', value: 71 }]
  assert.notDeepEqual(computeTransactionDigest(g1, e1), computeTransactionDigest(g2, e1))
})

test('authoritative commit enforces global invariants, idempotent retries, txIdReuse and retry horizons', () => {
  const remote = seedRemote()

  // Violating Sam's salary by lowering Ada from 100 -> 60 rolls back atomically.
  const badSalary = createPendingTransaction({
    meta: { scope: 'acme', origin: 'phone', originSeq: 1, txId: 't-bad' },
    guards: [{ kind: 'fieldEquals', entity: 'Employee', id: 'ada', arrow: 'salary', value: 100 }],
    effects: [{ kind: 'patch', entity: 'Employee', id: 'ada', values: { salary: 60 } }],
  })
  const rejected = commitAuthoritativeBatch(company, remote, [badSalary])
  assert.equal(rejected.outcomes[0].status, 'rejected')
  if (rejected.outcomes[0].status === 'rejected') {
    assert.equal(rejected.outcomes[0].reason.kind, 'invariantViolation')
  }
  assert.equal(rejected.state.lastSeq, 1)

  // Valid raise commits at seq 2 with materialized before/after update.
  const raise = createPendingTransaction({
    meta: { scope: 'acme', origin: 'phone', originSeq: 2, txId: 't-raise' },
    guards: [{ kind: 'fieldEquals', entity: 'Employee', id: 'sam', arrow: 'salary', value: 70 }],
    effects: [{ kind: 'patch', entity: 'Employee', id: 'sam', values: { salary: 80 } }],
  })
  const committed = commitAuthoritativeBatch(company, remote, [raise])
  assert.deepEqual(committed.outcomes, [{ status: 'accepted', txId: 't-raise', seq: 2 }])
  const entry = committed.state.log[committed.state.log.length - 1]
  assert.equal(entry.changes.length, 1)
  assert.equal(entry.changes[0].kind, 'update')
  if (entry.changes[0].kind === 'update') {
    assert.equal(entry.changes[0].before.salary, 70)
    assert.equal(entry.changes[0].after.salary, 80)
  }

  // Exact retry returns deduplicated accepted(2) without re-evaluating guards or bumping seq.
  const retry = commitAuthoritativeBatch(company, committed.state, [raise])
  assert.deepEqual(retry.outcomes, [{ status: 'accepted', txId: 't-raise', seq: 2, deduplicated: true }])
  assert.equal(retry.state.lastSeq, 2)

  // Reusing txId with different content fails with txIdReuse.
  const tamper = createPendingTransaction({
    meta: { scope: 'acme', origin: 'phone', originSeq: 2, txId: 't-raise' },
    guards: [],
    effects: [{ kind: 'patch', entity: 'Employee', id: 'sam', values: { salary: 95 } }],
  })
  const reused = commitAuthoritativeBatch(company, committed.state, [tamper])
  assert.deepEqual(reused.outcomes, [{ status: 'rejected', txId: 't-raise', reason: { kind: 'txIdReuse' } }])

  // Advancing per-replica retry horizon rejects pruned originSeq retries with resyncRequired.
  const compacted = compactRemoteLog(committed.state, 2, new Map([['phone', 5]]))
  const stale = createPendingTransaction({
    meta: { scope: 'acme', origin: 'phone', originSeq: 4, txId: 't-old-unseen' },
    guards: [],
    effects: [{ kind: 'patch', entity: 'Employee', id: 'sam', values: { salary: 85 } }],
  })
  const expired = commitAuthoritativeBatch(company, compacted, [stale])
  assert.deepEqual(expired.outcomes, [{ status: 'rejected', txId: 't-old-unseen', reason: { kind: 'resyncRequired' } }])
})

test('disjoint field-guarded edits commute while overlapping field edits conflict', () => {
  const remote = seedRemote()

  // Replica A updates Sam's salary; Replica B inserts Bob and reassigns Sam's manager to Bob.
  const txA = createPendingTransaction({
    meta: { scope: 'acme', origin: 'devA', originSeq: 1, txId: 'ta1' },
    guards: [{ kind: 'fieldEquals', entity: 'Employee', id: 'sam', arrow: 'salary', value: 70 }],
    effects: [{ kind: 'patch', entity: 'Employee', id: 'sam', values: { salary: 80 } }],
  })
  const txB = createPendingTransaction({
    meta: { scope: 'acme', origin: 'devB', originSeq: 1, txId: 'tb1' },
    guards: [
      { kind: 'absent', entity: 'Employee', id: 'bob' },
      { kind: 'fieldEquals', entity: 'Employee', id: 'sam', arrow: 'manager', value: 'ada' },
    ],
    effects: [
      { kind: 'insert', entity: 'Employee', id: 'bob', values: { manager: 'ada', worksIn: 'sales', salary: 90 } },
      { kind: 'patch', entity: 'Employee', id: 'sam', values: { manager: 'bob' } },
    ],
  })
  const txC = createPendingTransaction({
    meta: { scope: 'acme', origin: 'devC', originSeq: 1, txId: 'tc1' },
    guards: [{ kind: 'fieldEquals', entity: 'Employee', id: 'sam', arrow: 'salary', value: 70 }],
    effects: [{ kind: 'patch', entity: 'Employee', id: 'sam', values: { salary: 85 } }],
  })

  const res = commitAuthoritativeBatch(company, remote, [txA, txB, txC])
  assert.equal(res.outcomes[0].status, 'accepted')
  assert.equal(res.outcomes[1].status, 'accepted')
  assert.equal(res.outcomes[2].status, 'rejected')
  if (res.outcomes[2].status === 'rejected') {
    assert.equal(res.outcomes[2].reason.kind, 'preconditionFailed')
  }

  const sam = res.state.instance.lookup('Employee', 'sam')
  assert.equal(sam.state, 'present')
  if (sam.state === 'present') {
    assert.equal(sam.record.values.salary, 80)
    assert.equal(sam.record.values.manager, 'bob')
  }
})

test('chained offline writes keep immutable digests across split push and rebase', () => {
  let remote = seedRemote()
  const fullEmp: Stream = { id: 'all-emp', coverageMode: 'fullEntity', entity: 'Employee' }
  const fullDept: Stream = { id: 'all-dept', coverageMode: 'fullEntity', entity: 'Department' }

  let phone = createLocalReplicaState('acme', 'phone', 'complete')
  phone = installSnapshot(company, phone, takeStreamSnapshot(remote, fullDept)).state
  phone = installSnapshot(company, phone, takeStreamSnapshot(remote, fullEmp)).state

  // Offline T1 creates Eve; Offline T2 updates Eve guarded by pending(phone, t1).
  const c1 = commitLocalOptimistic(company, phone, {
    txId: 't1',
    guards: [{ kind: 'absent', entity: 'Employee', id: 'eve' }],
    effects: [{ kind: 'insert', entity: 'Employee', id: 'eve', values: { manager: 'ada', worksIn: 'sales', salary: 75 } }],
  })
  assert.equal(c1.ok, true)
  if (!c1.ok) return
  phone = c1.state

  const c2 = commitLocalOptimistic(company, phone, {
    txId: 't2',
    guards: [{ kind: 'exists', entity: 'Employee', id: 'eve', version: { kind: 'pending', origin: 'phone', txId: 't1' } }],
    effects: [{ kind: 'patch', entity: 'Employee', id: 'eve', values: { salary: 85 } }],
  })
  assert.equal(c2.ok, true)
  if (!c2.ok) return
  phone = c2.state
  const originalT2Digest = c2.transaction.digest

  // Push ONLY T1 first, then pull and rebase while T2 is still pending.
  const push1 = commitAuthoritativeBatch(company, remote, [phone.pending[0]])
  remote = push1.state
  assert.deepEqual(push1.outcomes, [{ status: 'accepted', txId: 't1', seq: 2 }])

  const pull1 = pullStreamDeltas(remote, phone.streams, phone.confirmedSeq)
  assert.equal(pull1.resyncRequired, false)
  if (pull1.resyncRequired) return
  const reb1 = rebase(company, phone, {
    throughSeq: pull1.throughSeq,
    streamDeltas: pull1.streamDeltas,
    outcomes: push1.outcomes,
  })
  assert.equal(reb1.conflicts.length, 0)
  phone = reb1.state
  assert.equal(phone.pending.length, 1)
  // T2 kept its exact immutable digest and guard!
  assert.deepEqual(phone.pending[0].digest, originalT2Digest)

  // Now push T2; remote resolves pending(phone, t1) -> rev(2) from receipts and commits at seq 3.
  const push2 = commitAuthoritativeBatch(company, remote, phone.pending)
  remote = push2.state
  assert.deepEqual(push2.outcomes, [{ status: 'accepted', txId: 't2', seq: 3 }])

  // Retrying T2 with the exact same immutable payload deduplicates cleanly.
  const retry2 = commitAuthoritativeBatch(company, remote, phone.pending)
  assert.deepEqual(retry2.outcomes, [{ status: 'accepted', txId: 't2', seq: 3, deduplicated: true }])

  // Final rebase drains pending queue and baseShadows completely.
  const pull2 = pullStreamDeltas(remote, phone.streams, phone.confirmedSeq)
  assert.equal(pull2.resyncRequired, false)
  if (pull2.resyncRequired) return
  const reb2 = rebase(company, phone, {
    throughSeq: pull2.throughSeq,
    streamDeltas: pull2.streamDeltas,
    outcomes: push2.outcomes,
  })
  phone = reb2.state
  assert.equal(phone.pending.length, 0)
  assert.equal(phone.baseShadows.size, 0)
  assert.equal(phone.resolvedPending.size, 0)
  const eve = phone.view.lookup('Employee', 'eve')
  assert.equal(eve.state, 'present')
  if (eve.state === 'present') {
    assert.equal(eve.record.rev, 3)
    assert.equal(eve.record.values.salary, 85)
  }
})

test('partial replica rolls back rejected K3-admitted edit and restores confirmed base shadow', () => {
  const remote = seedRemote()
  const samOnly: Stream = { id: 'sam-pt', coverageMode: 'point', entity: 'Employee', key: 'sam' }
  let phone = createLocalReplicaState('acme', 'phone', 'partial')
  phone = installSnapshot(company, phone, takeStreamSnapshot(remote, samOnly)).state

  // Ada is unknown locally -> raising Sam to 120 evaluates to K3 'unknown' and is admitted optimistically.
  const optimistic = commitLocalOptimistic(company, phone, {
    txId: 't-too-high',
    guards: [{ kind: 'fieldEquals', entity: 'Employee', id: 'sam', arrow: 'salary', value: 70 }],
    effects: [{ kind: 'patch', entity: 'Employee', id: 'sam', values: { salary: 120 } }],
  })
  assert.equal(optimistic.ok, true)
  if (!optimistic.ok) return
  phone = optimistic.state
  assert.equal(phone.baseShadows.size, 1)

  // Server checks complete instance (120 > 100) and rejects.
  const push = commitAuthoritativeBatch(company, remote, phone.pending)
  assert.equal(push.outcomes[0].status, 'rejected')

  // Rebase restores Sam back to confirmed base salary 70 and emits a server conflict.
  const rebased = rebase(company, phone, {
    throughSeq: remote.lastSeq,
    streamDeltas: [],
    outcomes: push.outcomes,
  })
  assert.equal(rebased.conflicts.length, 1)
  assert.equal(rebased.conflicts[0].source, 'server')
  assert.equal(rebased.conflicts[0].reason.kind, 'invariantViolation')
  assert.equal(rebased.state.baseShadows.size, 0)
  const sam = rebased.state.view.lookup('Employee', 'sam')
  assert.equal(sam.state, 'present')
  if (sam.state === 'present') {
    assert.equal(sam.record.values.salary, 70)
    assert.equal(sam.record.rev, 1)
  }
})

test('overlapping partial streams ref-count leave events, respect compaction snapshot fallback and pin eviction', () => {
  let remote = seedRemote()
  const salesStream: Stream = {
    id: 'sales',
    coverageMode: 'predicate',
    entity: 'Employee',
    where: [{ kind: 'eq', arrow: 'worksIn', value: 'sales' }],
  }
  const highEarners: Stream = {
    id: 'high',
    coverageMode: 'predicate',
    entity: 'Employee',
    where: [{ kind: 'gte', arrow: 'salary', value: 100 }],
  }

  let phone = createLocalReplicaState('acme', 'phone', 'partial')
  phone = installSnapshot(company, phone, takeStreamSnapshot(remote, salesStream)).state
  phone = installSnapshot(company, phone, takeStreamSnapshot(remote, highEarners)).state

  // Ada belongs to BOTH streams; Sam belongs ONLY to sales.
  // Move Ada (and Sam) to eng while keeping Ada's salary at 100, and assign sales secretary to new hire Eve.
  const moveTx = createPendingTransaction({
    meta: { scope: 'acme', origin: 'admin', originSeq: 1, txId: 't-move' },
    guards: [],
    effects: [
      { kind: 'insert', entity: 'Employee', id: 'eve', values: { manager: 'eve', worksIn: 'sales', salary: 90 } },
      { kind: 'patch', entity: 'Department', id: 'sales', values: { secretary: 'eve' } },
      { kind: 'patch', entity: 'Employee', id: 'ada', values: { manager: 'jo', worksIn: 'eng' } },
      { kind: 'patch', entity: 'Employee', id: 'sam', values: { manager: 'ada', worksIn: 'eng' } },
    ],
  })
  const moveRes = commitAuthoritativeBatch(company, remote, [moveTx])
  assert.equal(moveRes.outcomes[0].status, 'accepted')
  remote = moveRes.state

  const pull = pullStreamDeltas(remote, phone.streams, phone.confirmedSeq)
  assert.equal(pull.resyncRequired, false)
  if (pull.resyncRequired) return
  phone = rebase(company, phone, {
    throughSeq: pull.throughSeq,
    streamDeltas: pull.streamDeltas,
    outcomes: [],
  }).state

  // Ada left 'sales' but stayed in 'high' -> still present!
  assert.equal(phone.view.lookup('Employee', 'ada').state, 'present')
  // Sam left 'sales' (its only stream) -> evicted to unknown (NOT absent)!
  assert.deepEqual(phone.view.lookup('Employee', 'sam'), { state: 'unknown' })
  // Eve entered 'sales' -> present!
  assert.equal(phone.view.lookup('Employee', 'eve').state, 'present')

  // Queue a local edit on Eve, then unsubscribe from 'sales':
  // Eve is pinned by pending Q so it stays alive until settled; then rebase sweeps it!
  const localEve = commitLocalOptimistic(company, phone, {
    txId: 't-eve-edit',
    guards: [{ kind: 'fieldEquals', entity: 'Employee', id: 'eve', arrow: 'salary', value: 90 }],
    effects: [{ kind: 'patch', entity: 'Employee', id: 'eve', values: { salary: 95 } }],
  })
  assert.equal(localEve.ok, true)
  if (!localEve.ok) return
  phone = unsubscribeStream(localEve.state, 'sales')
  assert.equal(phone.view.lookup('Employee', 'eve').state, 'present') // pinned!
  assert.equal(phone.pending.length, 1) // eviction never generated a delete!

  // Push Eve edit, compact remote log past phone.confirmedSeq, verify resyncRequired, then rebase.
  const pushEve = commitAuthoritativeBatch(company, remote, phone.pending)
  assert.equal(pushEve.outcomes[0].status, 'accepted')
  remote = pushEve.state
  const compactedRemote = compactRemoteLog(remote, remote.lastSeq)
  assert.deepEqual(pullStreamDeltas(compactedRemote, phone.streams, 1), { resyncRequired: true })

  // Once Eve's pending edit settles on rebase, Eve has no owning stream and is swept cleanly to unknown.
  const settled = rebase(company, phone, {
    throughSeq: remote.lastSeq,
    streamDeltas: [],
    outcomes: pushEve.outcomes,
  }).state
  assert.equal(settled.pending.length, 0)
  assert.deepEqual(settled.view.lookup('Employee', 'eve'), { state: 'unknown' })
  assert.equal(settled.view.lookup('Employee', 'ada').state, 'present')
})
