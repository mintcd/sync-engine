import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineSchema, equal, lessThanOrEqual, schemaInfo, Type } from '@mintcd/sync-engine/schema'

function company() {
  return defineSchema({
    Employee: {
      manager: 'Employee',
      worksIn: 'Department',
      salary: Type.Int,
    },
    Department: {
      secretary: 'Employee',
      departmentName: Type.String,
    },
  }, ({ Employee, Department }) => [
    equal(Employee.manager.worksIn, Employee.worksIn),
    equal(Department.secretary.worksIn, Department),
    lessThanOrEqual(Employee.salary, Employee.manager.salary),
  ])
}

test('constraints preserve ordered arrows and the identity path', () => {
  const { entities, constraints } = company()[schemaInfo]

  console.log('entities', entities)
  console.log('constraints', constraints)

  assert.equal(entities.Employee.worksIn, 'Department')
  assert.equal(entities.Employee.salary, Type.Int)
  assert.deepEqual(constraints.map(rule => rule.kind), ['equal', 'equal', 'lessThanOrEqual'])

  const [manager, secretary, salary] = constraints
  assert.deepEqual(manager.left, { from: 'Employee', arrows: ['manager', 'worksIn'], to: 'Department' })
  assert.deepEqual(manager.right, { from: 'Employee', arrows: ['worksIn'], to: 'Department' })
  assert.deepEqual(secretary.left.arrows, ['secretary', 'worksIn'])
  assert.deepEqual(secretary.right, { from: 'Department', arrows: [], to: 'Department' })
  assert.deepEqual(salary.left.arrows, ['salary'])
  assert.deepEqual(salary.right, { from: 'Employee', arrows: ['manager', 'salary'], to: Type.Int })
})

test('paths can follow forward references, cycles and self references repeatedly', () => {
  const { Employee, Department } = company()
  const rule = equal(Employee.manager.manager.worksIn.secretary.worksIn, Employee.worksIn)
  assert.deepEqual(rule.left.arrows, ['manager', 'manager', 'worksIn', 'secretary', 'worksIn'])
  assert.equal(equal(Department.secretary.worksIn, Department).left.to, 'Department')

  // @ts-expect-error Only departments have a secretary.
  assert.equal(Department.secretary.secretary, undefined)
  // @ts-expect-error Only employees have a salary.
  assert.equal(Employee.worksIn.salary, undefined)
  // @ts-expect-error A scalar ends the path.
  assert.equal(Employee.salary.manager, undefined)
})

test('constraints are optional and primitive types are distinct from entity names', () => {
  const schema = defineSchema({
    Item: { active: Type.Bool, data: Type.Blob, title: Type.String, other: 'String' },
    String: {},
  })
  const { Item } = schema
  assert.deepEqual(schema[schemaInfo].constraints, [])
  assert.equal(equal(Item.active, Item.active).left.to, Type.Bool)
  assert.equal(equal(Item.data, Item.data).left.to, Type.Blob)
  assert.equal(equal(Item.title, Item.title).left.to, Type.String)
  assert.equal(equal(Item.other, Item.other).left.to, 'String')
  // @ts-expect-error The entity String and the primitive Type.String are different targets.
  assert.throws(() => equal(Item.other, Item.title), /same source and target/)
})

test('unknown targets are rejected when declaring the schema', () => {
  // @ts-expect-error The target must be one of the declared entity names.
  assert.throws(() => defineSchema({ Employee: { worksIn: 'Departmnt' }, Department: {} }), /Employee.worksIn.*Departmnt/)
  // @ts-expect-error Inherited object properties are not entities.
  assert.throws(() => defineSchema({ Employee: { manager: 'constructor' } }), /Employee.manager/)
})

test('comparisons check both endpoints and require integers for ordering', () => {
  const { Employee, Department } = company()
  // @ts-expect-error The two paths have different sources.
  assert.throws(() => equal(Employee.worksIn, Department), /same source and target/)
  // @ts-expect-error The two paths have different targets.
  assert.throws(() => equal(Employee.worksIn, Employee.manager), /same source and target/)
  // @ts-expect-error Strings cannot be ordered by this predicate.
  assert.throws(() => lessThanOrEqual(Department.departmentName, Department.departmentName), /Int/)
  // @ts-expect-error Integer paths must also start at the same entity.
  assert.throws(() => lessThanOrEqual(Employee.salary, Department.secretary.salary), /same source and target/)
})

test('schemas with identical names cannot share paths or constraints', () => {
  const first = company()
  const second = company()
  assert.throws(() => equal(first.Employee, second.Employee), /same schema/)
  assert.throws(() => defineSchema({ Employee: {} }, () => first[schemaInfo].constraints), /this schema/)
})
