import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import {
  projectOrderedKV, projectSQL, syncArtifacts, type Relation,
} from '@mintcd/sync-engine/projection'

const company = defineSchema({
  Employee: { manager: 'Employee', worksIn: 'Department', salary: Type.Int },
  Department: { secretary: 'Employee', departmentName: Type.String },
}, ({ Employee, Department }) => [
  equal(Employee.manager.worksIn, Employee.worksIn),
  equal(Department.secretary.worksIn, Department),
  lessThanOrEqual(Employee.salary, Employee.manager.salary),
])

function named<T extends { name: string }>(items: readonly T[], name: string): T {
  const item = items.find(item => item.name === name)
  assert.ok(item, `Missing ${name}`)
  return item
}

const names = (fields: readonly { name: string }[]) => fields.map(field => field.name)

test('remote SQL projection adds _rev >= 1, deferred foreign keys and authoritative sync tables', () => {
  const plan = projectSQL(company, { role: 'remote' })
  assert.equal(plan.role, 'remote')
  assert.equal(plan.replica, 'complete')

  const employees = named(plan.tables, 'app_Employee')
  assert.deepEqual(employees.primaryKey, ['scope', 'id'])
  assert.deepEqual(names(employees.columns), ['scope', 'id', '_rev', 'manager', 'worksIn', 'salary'])
  assert.ok(employees.columns.every(field => field.required))

  const rev = named(employees.columns, '_rev')
  assert.equal(rev.type, 'Int')
  assert.equal(rev.encoding, 'INTEGER')
  assert.equal(rev.minimum, 1)
  assert.equal(rev.arrow, undefined)
  assert.equal(named(employees.columns, 'worksIn').type, 'UUID')
  assert.equal(named(employees.columns, 'worksIn').arrow, 'worksIn')

  assert.deepEqual(employees.constraints.filter(c => c.kind === 'reference'), [
    {
      kind: 'reference', fields: ['scope', 'manager'], target: 'app_Employee',
      targetKey: ['scope', 'id'], enforcement: 'deferredForeignKey',
    },
    {
      kind: 'reference', fields: ['scope', 'worksIn'], target: 'app_Department',
      targetKey: ['scope', 'id'], enforcement: 'deferredForeignKey',
    },
  ])

  const state = named(plan.tables, 'sync_state')
  assert.deepEqual(state.primaryKey, ['scope'])
  assert.deepEqual(names(state.columns), ['scope', 'lastSeq', 'minRetainedSeq'])

  const auth = named(plan.tables, 'sync_auth')
  assert.deepEqual(auth.primaryKey, ['scope', 'replica'])
  assert.deepEqual(names(auth.columns), ['scope', 'replica', 'issuer', 'subject', 'state', 'minRetainedOriginSeq'])

  const log = named(plan.tables, 'sync_log')
  assert.deepEqual(log.primaryKey, ['scope', 'seq'])
  assert.deepEqual(names(log.columns), ['scope', 'seq', 'origin', 'originSeq', 'txId', 'digest'])
  assert.deepEqual(log.indexes, [{ name: 'sync_by_tx', fields: ['scope', 'origin', 'txId'], unique: true }])

  const changes = named(plan.tables, 'sync_change')
  assert.deepEqual(changes.primaryKey, ['scope', 'seq', 'position'])
  assert.equal(named(changes.columns, 'seq').minimum, 1)
  assert.equal(named(changes.columns, 'position').minimum, 0)
  assert.equal(named(changes.columns, 'beforePayload').required, false)
  assert.equal(named(changes.columns, 'afterPayload').required, false)
  assert.deepEqual(changes.constraints, [
    {
      kind: 'reference', fields: ['scope', 'seq'], target: 'sync_log',
      targetKey: ['scope', 'seq'], enforcement: 'deferredForeignKey',
    },
    { kind: 'oneOf', field: 'kind', values: ['insert', 'update', 'delete'] },
    { kind: 'presentIff', field: 'beforePayload', when: 'kind', values: ['update', 'delete'] },
    { kind: 'presentIff', field: 'afterPayload', when: 'kind', values: ['insert', 'update'] },
  ])
})

test('local complete ordered KV uses _rev >= 0, pending queue, base shadow and bootstrap staging', () => {
  const plan = projectOrderedKV(company, { role: 'local' })
  assert.equal(plan.role, 'local')
  assert.equal(plan.replica, 'complete')

  const employees = named(plan.stores, 'app_Employee')
  assert.deepEqual(names(employees.key), ['scope', 'id'])
  assert.deepEqual(names(employees.properties), ['_rev', 'manager', 'worksIn', 'salary'])
  assert.equal(named(employees.properties, '_rev').minimum, 0)
  assert.equal(named(employees.properties, '_rev').arrow, undefined)

  const reference = named(plan.stores, 'app_Department').constraints.find(c => c.kind === 'reference')
  assert.deepEqual(reference, {
    kind: 'reference', fields: ['scope', 'secretary'], target: 'app_Employee',
    targetKey: ['scope', 'id'], enforcement: 'lookup',
  })

  const state = named(plan.stores, 'sync_state')
  assert.deepEqual(names(state.properties), [
    'replica', 'lastOriginSeq', 'confirmedSeq', 'acknowledgedOriginSeq',
  ])

  const pending = named(plan.stores, 'sync_pending_tx')
  assert.deepEqual(names(pending.key), ['scope', 'originSeq'])
  assert.deepEqual(names(pending.properties), ['txId', 'digest', 'guards', 'effects'])
  const pendingLookup = named(plan.stores, 'sync_pending_by_tx')
  assert.equal(pendingLookup.indexOf, 'sync_pending_tx')
  assert.deepEqual(names(pendingLookup.key), ['scope', 'txId'])
  assert.deepEqual(names(pendingLookup.properties), ['originSeq'])

  const base = named(plan.stores, 'sync_base')
  assert.deepEqual(names(base.key), ['scope', 'entity', 'id'])
  assert.deepEqual(names(base.properties), ['state', 'rev', 'payload', 'pendingTxId'])
  assert.equal(named(base.properties, 'payload').required, false)
  assert.deepEqual(base.constraints, [
    { kind: 'oneOf', field: 'state', values: ['present', 'absent'] },
    { kind: 'presentIff', field: 'payload', when: 'state', values: ['present'] },
  ])

  const stream = named(plan.stores, 'sync_stream')
  assert.deepEqual(names(stream.key), ['scope', 'stream'])
  assert.equal(named(stream.properties, 'pageCursor').required, false)

  const stage = named(plan.stores, 'sync_bootstrap_stage')
  assert.deepEqual(names(stage.key), ['scope', 'stream', 'entity', 'id'])
  assert.equal(stage.constraints.find(c => c.kind === 'reference')?.enforcement, 'lookup')

  assert.ok(!plan.stores.some(s => s.name === 'sync_membership' || s.name === 'sync_by_stream'))
  assert.ok(!plan.stores.some(s => s.name === 'sync_log' || s.name === 'sync_change'))
})

test('local partial ordered KV relaxes app references and adds ref-counted stream membership', () => {
  const plan = projectOrderedKV(company, { role: 'local', replica: 'partial' })
  assert.equal(plan.role, 'local')
  assert.equal(plan.replica, 'partial')

  const employee = named(plan.stores, 'app_Employee')
  assert.equal(employee.constraints.find(c => c.kind === 'reference')?.enforcement, 'whenAvailable')
  assert.equal(named(employee.properties, 'manager').required, true)

  const membership = named(plan.stores, 'sync_membership')
  assert.deepEqual(names(membership.key), ['scope', 'entity', 'id', 'stream'])
  assert.deepEqual(membership.properties, [])
  assert.equal(membership.constraints.find(c => c.kind === 'reference')?.enforcement, 'lookup')

  const byStream = named(plan.stores, 'sync_by_stream')
  assert.equal(byStream.indexOf, 'sync_membership')
  assert.deepEqual(names(byStream.key), ['scope', 'stream', 'entity', 'id'])
  assert.deepEqual(byStream.properties, [])

  const stage = named(plan.stores, 'sync_bootstrap_stage')
  assert.equal(stage.constraints.find(c => c.kind === 'reference')?.enforcement, 'lookup')
})

test('application-only projection omits _rev and sync artifacts', () => {
  const sql = projectSQL(company, { role: 'none' })
  const kv = projectOrderedKV(company, { role: 'none' })
  assert.equal(sql.role, 'none')
  assert.equal(kv.role, 'none')
  assert.deepEqual(names(sql.tables), ['app_Employee', 'app_Department'])
  assert.deepEqual(names(kv.stores), ['app_Employee', 'app_Department'])
  assert.deepEqual(names(sql.tables[0].columns), ['scope', 'id', 'manager', 'worksIn', 'salary'])
  assert.deepEqual(names(kv.stores[0].properties), ['manager', 'worksIn', 'salary'])
})

test('both projections preserve identity, ordered steps and scalar comparisons as plain data', () => {
  const sql = projectSQL(company, { role: 'remote' })
  const kv = projectOrderedKV(company, { role: 'local', replica: 'partial' })
  for (const plan of [sql, kv]) {
    assert.deepEqual(JSON.parse(JSON.stringify(plan)), plan)
    assert.deepEqual(structuredClone(plan), plan)
    const collections = plan.kind === 'sql' ? plan.tables : plan.stores
    const employees = collections.find(c => c.entity === 'Employee')!
    const department = collections.find(c => c.entity === 'Department')!
    const sameDepartment = employees.constraints.find(c => c.kind === 'equal')!
    assert.deepEqual(sameDepartment.left, {
      from: 'app_Employee', arrows: ['manager', 'worksIn'], to: 'app_Department',
    })
    assert.deepEqual(sameDepartment.right.arrows, ['worksIn'])
    const identity = department.constraints.find(c => c.kind === 'equal')!
    assert.deepEqual(identity.right, { from: 'app_Department', arrows: [], to: 'app_Department' })
    const salary = employees.constraints.find(c => c.kind === 'lessThanOrEqual')!
    assert.deepEqual(salary.left.arrows, ['salary'])
    assert.deepEqual(salary.right.arrows, ['manager', 'salary'])
    assert.deepEqual(salary.right.to, Type.Int)
  }
})

test('primitive encodings preserve the common safe integer range and distinguish booleans', () => {
  const schema = defineSchema({ Record: { b: Type.Bool, i: Type.Int, s: Type.String, bytes: Type.Blob } })
  const { columns } = projectSQL(schema, { role: 'none' }).tables[0]
  const { properties } = projectOrderedKV(schema, { role: 'none' }).stores[0]
  assert.deepEqual(columns.map(c => c.encoding), ['TEXT', 'TEXT', 'INTEGER', 'INTEGER', 'TEXT', 'BLOB'])
  assert.deepEqual(properties.map(p => p.encoding), ['boolean', 'number', 'string', 'bytes'])
  assert.equal(named(columns, 'b').minimum, 0)
  assert.equal(named(columns, 'b').maximum, 1)
  for (const fields of [columns, properties]) {
    const integer = fields.find(f => f.name === 'i')!
    assert.equal(integer.minimum, Number.MIN_SAFE_INTEGER)
    assert.equal(integer.maximum, Number.MAX_SAFE_INTEGER)
  }
})

test('renaming preserves paths through reserved system names including _rev', () => {
  const schema = defineSchema({
    Team: { id: 'team', ID: 'team', scope: Type.Int, SCOPE: Type.String, _rev: Type.Int, _REV: Type.String },
    team: { id: Type.Int, id_2: Type.Int },
  }, ({ Team }) => [equal(Team.id.id, Team.scope), equal(Team._rev, Team.scope)])

  const remote = projectSQL(schema, { role: 'remote', artifacts: [] })
  const source = remote.tables.find(t => t.entity === 'Team')!
  const target = remote.tables.find(t => t.entity === 'team')!
  assert.notEqual(source.name.toLowerCase(), target.name.toLowerCase())
  for (const { columns } of remote.tables) {
    assert.equal(new Set(names(columns).map(n => n.toLowerCase())).size, columns.length)
  }
  const sysRev = source.columns.find(f => f.name === '_rev')!
  const userRev = source.columns.find(f => f.arrow === '_rev')!
  assert.equal(sysRev.arrow, undefined)
  assert.notEqual(userRev.name, '_rev')
  const revCheck = source.constraints.filter(c => c.kind === 'equal')[1]
  assert.deepEqual(revCheck.left.arrows, [userRev.name])
  assert.deepEqual(revCheck.right.arrows, [source.columns.find(f => f.arrow === 'scope')!.name])

  const plain = projectSQL(schema, { role: 'none' }).tables.find(t => t.entity === 'Team')!
  assert.equal(plain.columns.find(f => f.arrow === '_REV')!.name, '_REV')
  assert.equal(plain.columns.find(f => f.arrow === '_rev')!.name, '_rev_2')

  // Without a case-folded sibling, an arrow literally named _rev stays _rev only when unsynced.
  const single = defineSchema({ Item: { _rev: Type.Int } })
  assert.equal(projectSQL(single, { role: 'none' }).tables[0].columns.find(f => f.arrow === '_rev')!.name, '_rev')
  assert.equal(projectSQL(single, { role: 'remote' }).tables[0].columns.find(f => f.arrow === '_rev')!.name, '_rev_2')
})

test('syncArtifacts helper returns role-specific relation sets and custom overrides work', () => {
  assert.deepEqual(names(syncArtifacts({ role: 'remote' })), [
    'sync_state', 'sync_auth', 'sync_log', 'sync_change',
  ])
  assert.deepEqual(names(syncArtifacts({ role: 'local' })), [
    'sync_state', 'sync_auth', 'sync_pending_tx', 'sync_base', 'sync_stream', 'sync_bootstrap_stage',
  ])
  assert.deepEqual(names(syncArtifacts({ role: 'local', replica: 'partial' })), [
    'sync_state', 'sync_auth', 'sync_pending_tx', 'sync_base', 'sync_stream', 'sync_bootstrap_stage',
    'sync_membership',
  ])

  const history: Relation = {
    name: 'history', key: [{ name: 'id', type: 'UUID' }],
    properties: [{ name: 'revision', type: 'Int' }],
    indexes: [{ name: 'by_revision', fields: ['revision'], unique: false }],
  }
  const { stores } = projectOrderedKV(company, { role: 'none', artifacts: [history] })
  assert.deepEqual(names(stores), ['app_Employee', 'app_Department', 'history', 'by_revision'])
  assert.deepEqual(names(named(stores, 'by_revision').key), ['revision', 'id'])
  assert.throws(
    () => projectSQL(company, { role: 'none', artifacts: [{ ...history, name: 'APP_employee' }] }),
    /Duplicate/,
  )
})

test('invalid roles, keys, indexes, references and conditional checks fail before reaching an adapter', () => {
  assert.throws(
    // @ts-expect-error Authoritative remote stores must always be complete replicas.
    () => projectSQL(company, { role: 'remote', replica: 'partial' }),
    /complete/,
  )

  const project = (overrides: Partial<Relation>) => projectOrderedKV(company, {
    role: 'none',
    artifacts: [{ name: 'events', key: [{ name: 'seq', type: 'Int' }], properties: [], ...overrides }],
  })
  assert.throws(() => project({ key: [] }), /required key/)
  assert.throws(() => project({ properties: [{ name: 'SEQ', type: 'Int' }] }), /Duplicate field/)
  assert.throws(() => project({
    indexes: [{ name: 'by_id', fields: ['id'], unique: true }],
  }), /Invalid index/)
  assert.throws(() => project({
    constraints: [{ kind: 'reference', fields: ['seq'], target: 'missing' }],
  }), /Invalid reference/)
  assert.throws(() => project({
    properties: [{ name: 'kind', type: 'String' }, { name: 'payload', type: 'Blob', optional: true }],
    constraints: [{ kind: 'presentIff', field: 'payload', when: 'kind', values: [] }],
  }), /Invalid conditional property/)
})
