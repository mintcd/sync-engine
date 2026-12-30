import { schemaInfo, type Constraint, type Path, type Schema } from '../../core/schema.ts'
import {
  projectSQL, type FieldType, type SQLSchema, type SQLTable,
} from '../../core/projection.ts'

/** Metadata for one compiled entity arrow column inside an `app_*` table. */
export type CompiledArrowColumn = {
  readonly arrow: string
  readonly column: string
  readonly type: FieldType
}

/** Compiled SQL mapping for a single application entity (`app_<Entity>`). */
export type CompiledEntityTable = {
  readonly entity: string
  readonly tableName: string
  readonly revColumn: string
  readonly arrowToColumn: Readonly<Record<string, string>>
  readonly columnToArrow: Readonly<Record<string, string>>
  readonly arrows: readonly CompiledArrowColumn[]
}

/**
 * Compiled SQL invariant check appended inside a D1 `batch()` transaction.
 *
 * Expects `[scope]` as its sole bind parameter; inserts `0` into `"__sync_check__"`
 * (failing `CHECK ("ok" = 1)` and rolling back the batch) whenever any row violates the rule.
 */
export type CompiledConstraintCheck = {
  readonly constraintKind: Constraint['kind']
  readonly entity: string
  readonly sql: string
  readonly left: Path
  readonly right: Path
}

/** Complete compiled Cloudflare D1 plan derived from `projectSQL(schema, { role: 'remote' })`. */
export type D1Plan = {
  readonly plan: SQLSchema
  readonly ddl: readonly string[]
  readonly entities: Readonly<Record<string, CompiledEntityTable>>
  readonly checks: readonly CompiledConstraintCheck[]
}

/** Escape and double-quote a SQLite identifier. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function compileTableDDL(table: SQLTable): string {
  const clauses: string[] = []

  for (const col of table.columns) {
    let def = `${quoteIdent(col.name)} ${col.encoding}`
    if (col.required) def += ' NOT NULL'
    if (col.type === 'Bool') {
      def += ` CHECK (${quoteIdent(col.name)} IN (0, 1))`
    } else if (col.type === 'Int' && col.minimum !== undefined && col.maximum !== undefined) {
      def += ` CHECK (${quoteIdent(col.name)} >= ${col.minimum} AND ${quoteIdent(col.name)} <= ${col.maximum})`
    }
    clauses.push(def)
  }

  clauses.push(`PRIMARY KEY (${table.primaryKey.map(quoteIdent).join(', ')})`)

  for (const rule of table.constraints) {
    if (rule.kind === 'reference') {
      clauses.push(
        `FOREIGN KEY (${rule.fields.map(quoteIdent).join(', ')}) ` +
        `REFERENCES ${quoteIdent(rule.target)} (${rule.targetKey.map(quoteIdent).join(', ')}) ` +
        `DEFERRABLE INITIALLY DEFERRED`,
      )
    } else if (rule.kind === 'oneOf') {
      const list = rule.values.map(quoteLiteral).join(', ')
      clauses.push(`CHECK (${quoteIdent(rule.field)} IN (${list}))`)
    } else if (rule.kind === 'presentIff') {
      const list = rule.values.map(quoteLiteral).join(', ')
      const whenCol = quoteIdent(rule.when)
      const fieldCol = quoteIdent(rule.field)
      clauses.push(
        `CHECK ((${whenCol} IN (${list}) AND ${fieldCol} IS NOT NULL) ` +
        `OR (${whenCol} NOT IN (${list}) AND ${fieldCol} IS NULL))`,
      )
    }
  }

  return `CREATE TABLE IF NOT EXISTS ${quoteIdent(table.name)} (\n  ${clauses.join(',\n  ')}\n)`
}

function compileIndexDDL(table: SQLTable): string[] {
  return table.indexes.map(index =>
    `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${quoteIdent(index.name)} ` +
    `ON ${quoteIdent(table.name)} (${index.fields.map(quoteIdent).join(', ')})`,
  )
}

function compilePathExpr(
  rootTable: SQLTable,
  path: Path,
  tablesByName: ReadonlyMap<string, SQLTable>,
  joins: string[],
): string {
  if (path.arrows.length === 0) return 'root."id"'

  let currentTable = rootTable
  let currentAlias = 'root'
  for (let i = 0; i < path.arrows.length - 1; i++) {
    const col = path.arrows[i]
    const ref = currentTable.constraints.find(
      rule => rule.kind === 'reference' && rule.fields.length === 2 && rule.fields[1] === col,
    )
    if (!ref || ref.kind !== 'reference') {
      throw new Error(`Missing reference constraint for path step "${currentTable.name}.${col}"`)
    }
    const nextAlias = `t${joins.length}`
    joins.push(
      `JOIN ${quoteIdent(ref.target)} AS ${nextAlias} ` +
      `ON ${nextAlias}."scope" = ${currentAlias}."scope" ` +
      `AND ${nextAlias}."id" = ${currentAlias}.${quoteIdent(col)}`,
    )
    currentTable = tablesByName.get(ref.target)!
    currentAlias = nextAlias
  }

  const lastCol = path.arrows[path.arrows.length - 1]
  return `${currentAlias}.${quoteIdent(lastCol)}`
}

function compileCheckSQL(
  rootTable: SQLTable,
  kind: Constraint['kind'],
  left: Path,
  right: Path,
  tablesByName: ReadonlyMap<string, SQLTable>,
): string {
  const joins: string[] = []
  const leftExpr = compilePathExpr(rootTable, left, tablesByName, joins)
  const rightExpr = compilePathExpr(rootTable, right, tablesByName, joins)
  const violation = kind === 'equal'
    ? `${leftExpr} <> ${rightExpr}`
    : `${leftExpr} > ${rightExpr}`
  const joinSql = joins.length > 0 ? ` ${joins.join(' ')}` : ''

  return (
    `INSERT INTO "__sync_check__" ("ok") ` +
    `SELECT 0 FROM ${quoteIdent(rootTable.name)} AS root${joinSql} ` +
    `WHERE root."scope" = ? AND ${violation} LIMIT 1`
  )
}

/**
 * Compile a categorical {@link Schema} into a Cloudflare D1 remote storage plan.
 *
 * Consumes `projectSQL(schema, { role: 'remote' })` directly so physical names, `_rev` bounds,
 * deferred composite foreign keys, and remote `sync_*` tables stay in lockstep with ADR003.
 */
export function compileD1(schema: Schema): D1Plan {
  const plan = projectSQL(schema, { role: 'remote' })
  const tablesByName = new Map(plan.tables.map(table => [table.name, table]))
  const logicalConstraints = schema[schemaInfo].constraints

  const ddl: string[] = [
    'CREATE TABLE IF NOT EXISTS "__sync_check__" ("ok" INTEGER NOT NULL CHECK ("ok" = 1))',
  ]
  for (const table of plan.tables) {
    ddl.push(compileTableDDL(table))
    ddl.push(...compileIndexDDL(table))
  }

  const entities: Record<string, CompiledEntityTable> = {}
  const checks: CompiledConstraintCheck[] = []

  for (const table of plan.tables) {
    if (table.entity === undefined) continue
    const arrowToColumn: Record<string, string> = {}
    const columnToArrow: Record<string, string> = {}
    const arrows: CompiledArrowColumn[] = []

    for (const col of table.columns) {
      if (col.arrow === undefined) continue
      arrowToColumn[col.arrow] = col.name
      columnToArrow[col.name] = col.arrow
      arrows.push({ arrow: col.arrow, column: col.name, type: col.type })
    }

    entities[table.entity] = {
      entity: table.entity,
      tableName: table.name,
      revColumn: '_rev',
      arrowToColumn,
      columnToArrow,
      arrows,
    }

    let logicalIdx = 0
    const entityRules = logicalConstraints.filter(rule => rule.left.from === table.entity)
    for (const rule of table.constraints) {
      if (rule.kind !== 'equal' && rule.kind !== 'lessThanOrEqual') continue
      const logical = entityRules[logicalIdx++]
      checks.push({
        constraintKind: rule.kind,
        entity: table.entity,
        sql: compileCheckSQL(table, rule.kind, rule.left, rule.right, tablesByName),
        left: logical?.left ?? rule.left,
        right: logical?.right ?? rule.right,
      })
    }
  }

  return { plan, ddl, entities, checks }
}
