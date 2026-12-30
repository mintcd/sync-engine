import { schemaInfo, type Path, type Schema, type Type } from './schema.ts'

/**
 * Storage role of a projected database.
 *
 * - `remote`: authoritative source of truth; enforces complete coverage and `_rev >= 1`.
 * - `local`: optimistic client replica; allows partial coverage and `_rev >= 0` (`0` = unconfirmed).
 * - `none`: application-only store with no `_rev` system field and no default sync artifacts.
 */
export type SyncRole = 'remote' | 'local' | 'none'

/**
 * Whether a replica holds every record in a scope (`complete`) or a stream-defined subset (`partial`).
 * In a partial replica, application references may point outside the local cache (`whenAvailable`).
 */
export type ReplicaMode = 'complete' | 'partial'

/** Logical field types shared across SQL and ordered key-value projections. */
export type FieldType = 'UUID' | (typeof Type)[keyof typeof Type]['type']

/**
 * A single key component or value property in a storage-agnostic {@link Relation}.
 *
 * Application arrows carry their original logical name in {@link arrow}; engine-managed fields
 * (`scope`, `id`, `_rev`, and all `sync_*` fields) leave `arrow` undefined so decoders can
 * strip synchronization metadata when recovering a logical instance.
 */
export type Field = {
  /** Physical column or property name after collision resolution. */
  readonly name: string
  /** Logical value type mapped to a physical encoding by each projection. */
  readonly type: FieldType
  /** Original declared arrow name for application fields; omitted for engine-managed fields. */
  readonly arrow?: string
  /** When true, the field may be SQL NULL or omitted from an ordered KV value. */
  readonly optional?: boolean
  /** Inclusive lower bound enforced on integer fields (for example `seq >= 1` or `_rev >= 0`). */
  readonly minimum?: number
}

/**
 * Secondary index over non-optional fields of a {@link Relation}.
 *
 * In SQL this becomes a table index; in ordered KV it becomes a companion lookup store
 * keyed by {@link fields} (with remaining primary-key fields appended to break ties when non-unique).
 */
export type Index = {
  /** Globally unique physical index name (or lookup store name in ordered KV). */
  readonly name: string
  /** Ordered field names belonging to the parent relation's key or required properties. */
  readonly fields: readonly string[]
  /** Enforces uniqueness across {@link fields} when true. */
  readonly unique: boolean
}

/** Path comparison lifted from the categorical schema into physical table and column names. */
type Comparison<K extends string> = {
  readonly kind: K
  readonly left: Path
  readonly right: Path
}

/**
 * Declarative invariant attached to a {@link Relation}.
 *
 * - `equal` / `lessThanOrEqual`: schema path equations and scalar orderings checked globally on commit
 *   (or under Kleene three-valued logic $K_3$ on a partial replica).
 * - `oneOf`: restricts a string field to a closed set of allowed tag values.
 * - `presentIff`: requires an optional {@link field} to be present if and only if {@link when}
 *   equals one of {@link values} (and absent/NULL otherwise).
 */
export type Check =
  | Comparison<'equal'>
  | Comparison<'lessThanOrEqual'>
  | { readonly kind: 'oneOf', readonly field: string, readonly values: readonly string[] }
  | { readonly kind: 'presentIff', readonly field: string, readonly when: string, readonly values: readonly string[] }

/**
 * Scoped referential integrity constraint from a relation to another relation's primary key.
 * Source {@link fields} correspond positionally to the {@link target} relation's `key`.
 */
export type Reference = {
  readonly kind: 'reference'
  readonly fields: readonly string[]
  readonly target: string
}

/**
 * Storage-agnostic description of one logical collection (a SQL table or an ordered KV store).
 *
 * Both application entities (`app_*`, with {@link entity} set) and protocol sync artifacts
 * (`sync_*`, with {@link entity} omitted) share this representation so projections stay uniform.
 */
export type Relation = {
  /** Physical collection name (`app_*` for entities, `sync_*` for engine artifacts). */
  readonly name: string
  /** Original logical entity name when derived from the application schema; omitted for sync artifacts. */
  readonly entity?: string
  /** Non-empty, required primary-key fields in key order. */
  readonly key: readonly Field[]
  /** Non-key value fields (system fields such as `_rev` followed by declared arrows or sync properties). */
  readonly properties: readonly Field[]
  /** Secondary indexes maintained atomically alongside writes to this relation. */
  readonly indexes?: readonly Index[]
  /** Referential and declarative checks enforced on writes to this relation. */
  readonly constraints?: readonly (Reference | Check)[]
}

/** Controls whether {@link applicationRelations} attaches engine-managed version metadata (`_rev`). */
export type ApplicationRelationOptions = {
  /** Defaults to `'none'` (no `_rev` field). Synced roles add `_rev` (`>= 1` remote, `>= 0` local). */
  readonly role?: SyncRole
}

// Allocate names before following references, including cycles. Sorting makes
// collision resolution independent of declaration order on case-folding stores.
function physicalNames(names: string[], reserved: string[] = []) {
  const used = new Set(reserved.map(name => name.toLowerCase()))
  const mapping = new Map<string, string>()
  for (const logical of names.sort()) {
    const base = logical.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^(?=\d|$)/, '_')
    let name = base
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}_${i}`
    used.add(name.toLowerCase())
    mapping.set(logical, name)
  }
  return mapping
}

/** Lower the declared schema generators once, independently of any storage adapter. */
export function applicationRelations(
  schema: Schema,
  options: ApplicationRelationOptions = {},
): Relation[] {
  const { role = 'none' } = options
  const versioned = role !== 'none'
  const reserved = versioned ? ['scope', 'id', '_rev'] : ['scope', 'id']

  const { entities, constraints } = schema[schemaInfo]
  const names = physicalNames(Object.keys(entities))
  const table = (name: string) => `app_${names.get(name)!}`
  const fields = new Map(Object.entries(entities).map(([name, arrows]) =>
    [name, physicalNames(Object.keys(arrows), reserved)]
  ))

  // Translate each step in its own entity's namespace. The empty path
  // represents the starting key and must stay distinct from a self-reference.
  function path({ from, arrows, to }: Path): Path {
    let current = from
    const steps = arrows.map(arrow => {
      const field = fields.get(current)!.get(arrow)!
      const target = entities[current][arrow]
      if (typeof target === 'string') current = target
      return field
    })
    return { from: table(from), arrows: steps, to: typeof to === 'string' ? table(to) : to }
  }

  return Object.entries(entities).map(([entity, arrows]) => {
    const rules: (Reference | Check)[] = []
    const arrowProperties = Object.entries(arrows).map(([arrow, target]): Field => {
      const name = fields.get(entity)!.get(arrow)!
      if (typeof target !== 'string') return { name, arrow, type: target.type }

      rules.push({ kind: 'reference', fields: ['scope', name], target: table(target) })
      return { name, arrow, type: 'UUID' }
    })

    const properties: Field[] = versioned
      ? [{ name: '_rev', type: 'Int', minimum: role === 'remote' ? 1 : 0 }, ...arrowProperties]
      : arrowProperties

    for (const { kind, left, right } of constraints) {
      if (left.from === entity) rules.push({ kind, left: path(left), right: path(right) })
    }

    return {
      name: table(entity),
      entity,
      key: [{ name: 'scope', type: 'String' }, { name: 'id', type: 'UUID' }],
      properties,
      constraints: rules,
    }
  })
}
