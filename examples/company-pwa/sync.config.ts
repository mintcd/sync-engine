import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import { defineSyncConfig } from '@mintcd/sync-engine'

export const schema = defineSchema({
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

export default defineSyncConfig({
  schema,
  framework: 'cloudflare-worker',
  binding: 'DB',
  path: '/sync',
  endpoint: '/sync',
  dbName: 'company-pwa',
  replica: 'partial',
})
