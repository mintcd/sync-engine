# ADR002 - Configuration

* **Status:** Accepted
* **Date:** 2024-12-20

## Context

A schema can contain self-references and cycles. TypeScript should suggest valid targets while the developer declares arrows, then suggest valid paths while they write constraints.

## Decisions

### Default path

The application declares its schema in `./sync.config.ts`.

### Schema representation

Use `defineSchema` with one object. Each top-level key names an entity. Within an entity, each key names an outgoing arrow and its value identifies the target.

- A string names another entity or the entity itself. TypeScript checks the name against the top-level keys, regardless of declaration order.
- A [primitive type](./001-formal-model-specification.md) ends a path. Choose `Type.Bool`, `Type.Int`, `Type.String`, or `Type.Blob`.

This example implements the [Employee and Department model](../2-architecture/1-formal-model.md).

```ts
// sync.config.ts
import { defineSchema, equal, lessThanOrEqual, Type } from 'sync-engine/schema'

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
```

The optional second argument receives the complete set of entities and returns an array of constraints. Omit it when the schema has no constraints. The returned schema exposes the same paths through `schema.Employee` and `schema.Department`.

### Paths and constraints

Each dot follows an arrow on the current entity. For example, after `Employee.worksIn.` the editor suggests `secretary` and `departmentName`. Following `secretary` returns to Employee, where `manager`, `worksIn`, and `salary` are available again. A typo such as `'Departmnt'` or an invalid path such as `Employee.worksIn.salary` is a type error.

A path records the starting entity, the arrows in traversal order, and the final target. A bare entity represents the identity path.

| Expression                     | Start      | Arrows             | Target     |
| ------------------------------ | ---------- | ------------------ | ---------- |
| `Employee.manager.worksIn`     | Employee   | manager, worksIn   | Department |
| `Employee.worksIn`             | Employee   | worksIn            | Department |
| `Department.secretary.worksIn` | Department | secretary, worksIn | Department |
| `Department`                   | Department | none               | Department |

`equal` requires both paths to start at the same entity and end at the same target. `lessThanOrEqual` also requires the target to be `Type.Int`. These predicates record rules for checking data later. Each `defineSchema` call owns its paths and constraints.

Code that consumes the declaration can import `schemaInfo` from `sync-engine/schema` and read `schema[schemaInfo].entities` and `schema[schemaInfo].constraints`. The symbol keeps entity names available for the application.

### Full configuration (proposed)

The following example shows how the engine would use the schema alongside storage options. The engine constructor, CLI, and framework integration are planned separately from schema declaration.

- `framework` selects the application framework for generated endpoints and the service worker.
- `limit` sets the size in MB of the subset of data to sync.

```ts
// Proposed continuation of sync.config.ts

import { createSyncEngine } from 'sync-engine'
import { IndexedDB, D1, R2 } from 'sync-engine/adapters'

const syncEngine = createSyncEngine({
  schema,
  local: {
    databases: [IndexedDB.options({limit: 2048})],
    artifact: IndexedDB
  },
  remote: {
   databases: [
    D1.options({binding: 'DB', framework: 'vinext'}),
    R2.options({bucket: 'my-bucket', framework: 'vinext'}),
    ],
   artifact: D1
  }
})
```

The proposed initialization command would generate the D1 endpoints needed for queries and sync status.

```powershell
npx sync-engine init --schema sync.config.ts
```

### Initialization result (proposed)

```ts
const { database, status, sync } = syncEngine
```

1. `database` queries the database.
2. `status` reports sync status.
3. `sync` asks the service worker to synchronize with the remote database.

## Options considered

### Incremental entity builders

With separate `Entity` and `addArrow` calls, an earlier reference can retain the original shape of its target. Completing both sides of a cycle then requires an explicit linking step and another set of bindings. A single declaration lets TypeScript infer the whole graph together.

### Constraints written as text

An expression such as `'Employee.manager.worksIn = Employee.worksIn'` requires a parser and gives the editor no information about the available arrows. Typed predicates let the editor check each step and both endpoints as the developer writes the constraint.
