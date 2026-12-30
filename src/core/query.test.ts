import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineSchema, equal, lessThanOrEqual, schemaInfo, Type } from '@mintcd/sync-engine/schema'
import {
  cloneRecord, evaluateConstraints, evaluatePath, executeQuery, isQueryCovered,
  k3And, k3Not, k3Or, matchesStream, MemoryInstance, streamTransition, validateStream,
  valuesEqual, type Stream,
} from '@mintcd/sync-engine/query'

const company = defineSchema({
  Employee: { manager: 'Employee', worksIn: 'Department', salary: Type.Int },
  Department: { secretary: 'Employee', departmentName: Type.String },
}, ({ Employee, Department }) => [
  equal(Employee.manager.worksIn, Employee.worksIn),
  equal(Department.secretary.worksIn, Department),
  lessThanOrEqual(Employee.salary, Employee.manager.salary),
])

function validCompleteInstance(): MemoryInstance {
  const inst = new MemoryInstance({ mode: 'complete' })
  inst.set('Department', 'sales', { rev: 1, values: { secretary: 'sam', departmentName: 'Sales' } })
  inst.set('Employee', 'ada', { rev: 1, values: { manager: 'ada', worksIn: 'sales', salary: 100 } })
  inst.set('Employee', 'sam', { rev: 1, values: { manager: 'ada', worksIn: 'sales', salary: 70 } })
  return inst
}

test('valuesEqual and cloneRecord compare and isolate Uint8Array blobs', () => {
  const raw = new Uint8Array([1, 2, 3])
  const copy = cloneRecord({ data: raw, label: 'a' })
  assert.ok(valuesEqual(copy.data, new Uint8Array([1, 2, 3])))
  assert.ok(!valuesEqual(copy.data, new Uint8Array([1, 2, 4])))
  raw[0] = 99
  assert.ok(valuesEqual(copy.data, new Uint8Array([1, 2, 3])))
})

test('Kleene K3 operators obey strong three-valued truth tables', () => {
  assert.equal(k3And('false', 'unknown'), 'false')
  assert.equal(k3And('true', 'unknown'), 'unknown')
  assert.equal(k3And('true', 'true'), 'true')
  assert.equal(k3Or('true', 'unknown'), 'true')
  assert.equal(k3Or('false', 'unknown'), 'unknown')
  assert.equal(k3Or('false', 'false'), 'false')
  assert.equal(k3Not('true'), 'false')
  assert.equal(k3Not('false'), 'true')
  assert.equal(k3Not('unknown'), 'unknown')
})

test('streamTransition distinguishes upsert (enter/update), delete, leave and unaffected changes', () => {
  const salesStream: Stream = {
    id: 'sales-team',
    coverageMode: 'predicate',
    entity: 'Employee',
    where: [{ kind: 'eq', arrow: 'worksIn', value: 'sales' }],
  }
  validateStream(company, salesStream)

  const inSales = { manager: 'ada', worksIn: 'sales', salary: 70 }
  const updatedSales = { manager: 'ada', worksIn: 'sales', salary: 80 }
  const inEng = { manager: 'jo', worksIn: 'eng', salary: 80 }
  const inSupport = { manager: 'jo', worksIn: 'support', salary: 80 }

  // Enter view (created or moved into sales) -> upsert
  assert.deepEqual(
    streamTransition(salesStream, 'Employee', 'sam', undefined, inSales, 2),
    { kind: 'upsert', entity: 'Employee', id: 'sam', rev: 2, values: inSales },
  )
  assert.deepEqual(
    streamTransition(salesStream, 'Employee', 'sam', inEng, inSales, 3),
    { kind: 'upsert', entity: 'Employee', id: 'sam', rev: 3, values: inSales },
  )
  // In-view update -> upsert
  assert.deepEqual(
    streamTransition(salesStream, 'Employee', 'sam', inSales, updatedSales, 4),
    { kind: 'upsert', entity: 'Employee', id: 'sam', rev: 4, values: updatedSales },
  )
  // Global deletion -> delete
  assert.deepEqual(
    streamTransition(salesStream, 'Employee', 'sam', inSales, undefined, 5),
    { kind: 'delete', entity: 'Employee', id: 'sam', rev: 5 },
  )
  // Moved out of sales -> leave (NOT delete!)
  assert.deepEqual(
    streamTransition(salesStream, 'Employee', 'sam', inSales, inEng, 6),
    { kind: 'leave', entity: 'Employee', id: 'sam' },
  )
  // Never in sales -> undefined
  assert.equal(streamTransition(salesStream, 'Employee', 'jo', inEng, inSupport, 7), undefined)
  assert.ok(matchesStream(salesStream, 'Employee', 'sam', inSales))
  assert.ok(!matchesStream(salesStream, 'Employee', 'jo', inEng))

  assert.throws(
    () => validateStream(company, {
      id: 'bad',
      coverageMode: 'predicate',
      entity: 'Employee',
      where: [{ kind: 'gte', arrow: 'worksIn', value: 5 }],
    }),
    /Int arrow/,
  )
})

test('isQueryCovered performs sound syntactic query containment', () => {
  const salesStream: Stream = {
    id: 'sales',
    coverageMode: 'predicate',
    entity: 'Employee',
    where: [
      { kind: 'eq', arrow: 'worksIn', value: 'sales' },
      { kind: 'gte', arrow: 'salary', value: 50 },
    ],
  }
  const samPoint: Stream = { id: 'sam', coverageMode: 'point', entity: 'Employee', key: 'sam' }
  const allDepts: Stream = { id: 'depts', coverageMode: 'fullEntity', entity: 'Department' }

  // Tighter predicates are covered.
  assert.equal(isQueryCovered({
    kind: 'select',
    entity: 'Employee',
    where: [
      { kind: 'eq', arrow: 'worksIn', value: 'sales' },
      { kind: 'gte', arrow: 'salary', value: 70 },
    ],
  }, [salesStream]), true)

  assert.equal(isQueryCovered({
    kind: 'select',
    entity: 'Employee',
    where: [
      { kind: 'eq', arrow: 'worksIn', value: 'sales' },
      { kind: 'gt', arrow: 'salary', value: 49 },
    ],
  }, [salesStream]), true)

  // Looser or unrelated predicates are NOT covered.
  assert.equal(isQueryCovered({
    kind: 'select',
    entity: 'Employee',
    where: [
      { kind: 'eq', arrow: 'worksIn', value: 'sales' },
      { kind: 'gte', arrow: 'salary', value: 30 },
    ],
  }, [salesStream]), false)

  assert.equal(isQueryCovered({
    kind: 'select',
    entity: 'Employee',
    where: [{ kind: 'gte', arrow: 'salary', value: 70 }],
  }, [salesStream]), false)

  // Point get covered by point or fullEntity, NOT by filtered predicate stream.
  assert.equal(isQueryCovered({ kind: 'get', entity: 'Employee', key: 'sam' }, [salesStream]), false)
  assert.equal(isQueryCovered({ kind: 'get', entity: 'Employee', key: 'sam' }, [samPoint]), true)
  assert.equal(isQueryCovered({ kind: 'get', entity: 'Department', key: 'sales' }, [allDepts]), true)

  // Full entity covers any select on that entity.
  assert.equal(isQueryCovered({ kind: 'select', entity: 'Department' }, [allDepts]), true)
})

test('evaluatePath and evaluateConstraints enforce global invariants strictly on complete instances', () => {
  const inst = validCompleteInstance()
  const [sameDept, secDept, salaryRule] = company[schemaInfo].constraints

  assert.deepEqual(evaluatePath(company, inst, sameDept.left, 'sam'), { status: 'value', value: 'sales' })
  assert.deepEqual(evaluatePath(company, inst, secDept.right, 'sales'), { status: 'value', value: 'sales' })
  assert.deepEqual(evaluatePath(company, inst, salaryRule.right, 'sam'), { status: 'value', value: 100 })

  assert.deepEqual(evaluateConstraints(company, inst), { status: 'true', violations: [] })

  // Lowering Ada's salary to 60 breaks Sam's salary <= manager.salary even though Sam is unchanged.
  const brokenSalary = inst.clone()
  brokenSalary.set('Employee', 'ada', { rev: 2, values: { manager: 'ada', worksIn: 'sales', salary: 60 } })
  const salaryCheck = evaluateConstraints(company, brokenSalary)
  assert.equal(salaryCheck.status, 'false')
  assert.ok(salaryCheck.violations.some(v => v.kind === 'constraintFailed' && v.entity === 'Employee' && v.id === 'sam'))

  // Deleting Department 'sales' creates dangling references and broken paths.
  const dangling = inst.clone()
  dangling.delete('Department', 'sales')
  const danglingCheck = evaluateConstraints(company, dangling)
  assert.equal(danglingCheck.status, 'false')
  assert.ok(danglingCheck.violations.some(v => v.kind === 'danglingReference' && v.targetEntity === 'Department'))
})

test('evaluateConstraints uses Kleene K3 on partial instances (unknown vs absent)', () => {
  const salesStream: Stream = {
    id: 'sales',
    coverageMode: 'predicate',
    entity: 'Employee',
    where: [{ kind: 'eq', arrow: 'worksIn', value: 'sales' }],
  }

  // Only Sam is cached; Ada and sales are outside coverage (unknown).
  const partial = new MemoryInstance({ mode: 'partial', streams: [salesStream] })
  partial.set('Employee', 'sam', { rev: 1, values: { manager: 'ada', worksIn: 'sales', salary: 120 } })
  assert.deepEqual(partial.lookup('Employee', 'ada'), { state: 'unknown' })
  assert.deepEqual(evaluateConstraints(company, partial), { status: 'unknown', violations: [] })

  // Caching Ada (salary = 100) makes Sam's salary = 120 immediately evaluate to false.
  const withAda = partial.clone()
  withAda.set('Employee', 'ada', { rev: 1, values: { manager: 'ada', worksIn: 'sales', salary: 100 } })
  const knownFail = evaluateConstraints(company, withAda)
  assert.equal(knownFail.status, 'false')
  assert.ok(knownFail.violations.some(v => v.kind === 'constraintFailed' && v.id === 'sam'))

  // Marking Ada deleted (tombstone -> absent) makes Sam's manager a definite dangling reference.
  const deletedAda = partial.clone()
  deletedAda.delete('Employee', 'ada')
  assert.deepEqual(deletedAda.lookup('Employee', 'ada'), { state: 'absent' })
  const broken = evaluateConstraints(company, deletedAda)
  assert.equal(broken.status, 'false')
  assert.ok(broken.violations.some(v => v.kind === 'danglingReference' && v.targetId === 'ada'))
})

test('executeQuery supports get, filtered select, pagination and reports completeness', () => {
  const inst = validCompleteInstance()
  inst.set('Employee', 'zoe', { rev: 1, values: { manager: 'ada', worksIn: 'sales', salary: 85 } })

  const page1 = executeQuery(company, inst, {
    kind: 'select',
    entity: 'Employee',
    where: [{ kind: 'gte', arrow: 'salary', value: 70 }],
    limit: 2,
  })
  assert.equal(page1.complete, true)
  assert.deepEqual(page1.rows.map(r => r.id), ['ada', 'sam'])
  assert.equal(page1.next, 'sam')

  const page2 = executeQuery(company, inst, {
    kind: 'select',
    entity: 'Employee',
    where: [{ kind: 'gte', arrow: 'salary', value: 70 }],
    after: page1.next,
    limit: 2,
  })
  assert.deepEqual(page2.rows.map(r => r.id), ['zoe'])
  assert.equal(page2.next, undefined)

  // Partial replica: get on unknown key reports complete: false; covered miss reports complete: true.
  const partial = new MemoryInstance({
    mode: 'partial',
    streams: [{ id: 'sam-pt', coverageMode: 'point', entity: 'Employee', key: 'sam' }],
  })
  assert.deepEqual(executeQuery(company, partial, { kind: 'get', entity: 'Employee', key: 'sam' }), {
    complete: true, rows: [],
  })
  assert.deepEqual(executeQuery(company, partial, { kind: 'get', entity: 'Employee', key: 'ada' }), {
    complete: false, rows: [],
  })
})
