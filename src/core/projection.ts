import type { Schema } from './schema.ts'
import {
  applicationRelations, type Check, type Field, type FieldType, type Index,
  type Reference, type Relation, type ReplicaMode, type SyncRole,
} from './storage-schema.ts'
import {
  localPartialSyncSchema, localSyncSchema, remoteSyncSchema, syncArtifacts,
  type SyncArtifactOptions,
} from './sync-schema.ts'

export { localPartialSyncSchema, localSyncSchema, remoteSyncSchema, syncArtifacts }
export type {
  Check, Field, FieldType, Index, Reference, Relation, ReplicaMode, SyncArtifactOptions, SyncRole,
}

/**
 * Configures how a categorical schema is projected for a specific database role.
 *
 * - `role: 'remote'`: authoritative store; always complete (cannot be partial), injects `_rev >= 1`
 *   on every `app_*` relation, and defaults to {@link remoteSyncSchema}.
 * - `role: 'local'`: optimistic client replica (`replica` defaults to `'complete'`); injects
 *   `_rev >= 0` on every `app_*` relation (`0` for unconfirmed local inserts) and defaults to
 *   {@link localSyncSchema} or {@link localPartialSyncSchema}.
 * - `role: 'none'`: application-only store with no `_rev` field and `artifacts` defaulting to `[]`.
 */
export type ProjectionOptions =
  | {
      readonly role: 'remote'
      /** Override the default remote sync artifacts. */
      readonly artifacts?: readonly Relation[]
    }
  | {
      readonly role: 'local'
      /** A partial cache can retain target UUIDs while referenced records are absent (`whenAvailable`). */
      readonly replica?: ReplicaMode
      /** Override the default local sync artifacts for the chosen replica mode. */
      readonly artifacts?: readonly Relation[]
    }
  | {
      readonly role: 'none'
      /** A partial cache can retain target UUIDs while referenced records are absent (`whenAvailable`). */
      readonly replica?: ReplicaMode
      /** Optional custom auxiliary relations; defaults to `[]` for application-only stores. */
      readonly artifacts?: readonly Relation[]
    }

/**
 * Enforcement mode attached to each projected {@link Reference}.
 *
 * - `deferredForeignKey`: SQL composite foreign key checked at transaction commit (allows cycles).
 * - `lookup`: ordered KV transaction-time existence check against the target store.
 * - `whenAvailable`: partial-replica Kleene $K_3$ check on application references (fail if known absent,
 *   defer to authoritative server if outside local coverage). Sync artifact references remain strict.
 */
export type ReferenceEnforcement = 'deferredForeignKey' | 'lookup' | 'whenAvailable'

/** Constraint attached to a projected SQL table or ordered KV store. */
export type StorageConstraint = Check | (Reference & {
  /** Target relation's primary-key field names in declaration order. */
  readonly targetKey: readonly string[]
  readonly enforcement: ReferenceEnforcement
})

/**
 * Encoded physical field produced by a projection.
 *
 * Replaces `optional` with explicit {@link required} and normalizes integer and SQL boolean
 * bounds (`minimum`/`maximum`) to the common JavaScript safe integer range.
 */
export type StorageField<Encoding extends string> = Omit<Field, 'optional'> & {
  readonly encoding: Encoding
  readonly required: boolean
  readonly maximum?: number
}

/** SQL column type encodings targeted at SQLite / Cloudflare D1. */
export type SQLEncoding = 'TEXT' | 'INTEGER' | 'BLOB'

/** Value encodings targeted at structured-clone ordered key-value stores such as IndexedDB. */
export type KVEncoding = 'string' | 'number' | 'boolean' | 'bytes'

/** Shared metadata for a projected SQL table or ordered KV store. */
type Collection = {
  readonly name: string
  /** Original logical entity name for `app_*` collections; omitted for `sync_*` and index stores. */
  readonly entity?: string
  readonly indexes: readonly Index[]
  readonly constraints: readonly StorageConstraint[]
}

/** Projected SQL table with composite primary key and typed columns. */
export type SQLTable = Collection & {
  readonly primaryKey: readonly string[]
  readonly columns: readonly StorageField<SQLEncoding>[]
}

/**
 * Projected ordered KV store separating ordered key components from value properties.
 *
 * Secondary indexes become explicit companion stores with {@link indexOf} naming the primary store
 * whose writes must maintain them atomically.
 */
export type OrderedKVStore = Collection & {
  readonly key: readonly StorageField<KVEncoding>[]
  readonly properties: readonly StorageField<KVEncoding>[]
  /** For a materialized index store, the primary store whose writes maintain it. */
  readonly indexOf?: string
}

/** Complete, serializable SQL projection plan consumed by SQL adapters such as Cloudflare D1. */
export type SQLSchema = {
  readonly kind: 'sql'
  readonly role: SyncRole
  readonly replica: ReplicaMode
  readonly tables: readonly SQLTable[]
}

/** Complete, serializable ordered KV projection plan consumed by adapters such as IndexedDB. */
export type OrderedKVSchema = {
  readonly kind: 'ordered-kv'
  readonly role: SyncRole
  readonly replica: ReplicaMode
  readonly stores: readonly OrderedKVStore[]
}

const sqlEncoding = {
  String: 'TEXT', UUID: 'TEXT', Int: 'INTEGER', Bool: 'INTEGER', Blob: 'BLOB',
} as const satisfies Record<FieldType, SQLEncoding>

const kvEncoding = {
  String: 'string', UUID: 'string', Int: 'number', Bool: 'boolean', Blob: 'bytes',
} as const satisfies Record<FieldType, KVEncoding>

function encode<Encoding extends string>(
  { optional, ...field }: Field, encoding: Record<FieldType, Encoding>,
): StorageField<Encoding> {
  const result = { ...field, encoding: encoding[field.type], required: !optional }
  if (field.type === 'Int') {
    return { ...result, minimum: field.minimum ?? Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }
  }
  if (field.type === 'Bool' && result.encoding === 'INTEGER') {
    return { ...result, minimum: 0, maximum: 1 }
  }
  return result
}

function fieldNames(fields: readonly Field[]) {
  return fields.map(field => field.name)
}

function resolveReplica(options: ProjectionOptions): ReplicaMode {
  if (options.role === 'remote') {
    // Reject partial remote configurations even when called from untyped JavaScript.
    if ('replica' in options && (options as { replica?: unknown }).replica === 'partial') {
      throw new Error('Remote projections must be complete replicas')
    }
    return 'complete'
  }
  return options.replica ?? 'complete'
}

function resolveArtifacts(options: ProjectionOptions, replica: ReplicaMode): readonly Relation[] {
  if (options.artifacts !== undefined) return options.artifacts
  if (options.role === 'none') return []
  return options.role === 'remote'
    ? syncArtifacts({ role: 'remote' })
    : syncArtifacts({ role: 'local', replica })
}

function layout(schema: Schema, options: ProjectionOptions, model: 'sql' | 'ordered-kv') {
  const replica = resolveReplica(options)
  const artifacts = resolveArtifacts(options, replica)
  const relations: Relation[] = [
    ...applicationRelations(schema, { role: options.role }),
    ...structuredClone(artifacts),
  ]
  const byName = new Map(relations.map(relation => [relation.name, relation]))
  const used = new Set<string>()
  for (const relation of relations) {
    for (const { name } of [relation, ...(relation.indexes ?? [])]) {
      const folded = name.toLowerCase()
      if (used.has(folded)) throw new Error(`Duplicate storage name "${name}"`)
      used.add(folded)
    }
  }

  const entries = relations.map(relation => {
    const { name, entity, key, properties, indexes = [] } = relation
    const fields = new Map([...key, ...properties].map(field => [field.name, field]))
    if (!key.length || key.some(field => field.optional)) {
      throw new Error(`Expected a required key for "${name}"`)
    }
    if (new Set([...fields.keys()].map(k => k.toLowerCase())).size !== key.length + properties.length) {
      throw new Error(`Duplicate field in "${name}"`)
    }
    for (const index of indexes) {
      if (!index.fields.length || new Set(index.fields).size !== index.fields.length ||
          index.fields.some(field => !fields.has(field) || fields.get(field)?.optional)) {
        throw new Error(`Invalid index "${index.name}" on "${name}"`)
      }
    }

    const constraints = (relation.constraints ?? []).map((rule): StorageConstraint => {
      if (rule.kind === 'oneOf' && (!rule.values.length || fields.get(rule.field)?.type !== 'String')) {
        throw new Error(`Invalid allowed values for "${name}.${rule.field}"`)
      }
      if (rule.kind === 'presentIff' &&
          (!rule.values.length || !fields.get(rule.field)?.optional || fields.get(rule.when)?.type !== 'String')) {
        throw new Error(`Invalid conditional property "${name}.${rule.field}"`)
      }
      if (rule.kind !== 'reference') return rule
      const target = byName.get(rule.target)
      if (!target || target.key.length !== rule.fields.length ||
          target.key.some((part, i) => fields.get(rule.fields[i])?.type !== part.type)) {
        throw new Error(`Invalid reference from "${name}" to "${rule.target}"`)
      }
      const partial = replica === 'partial' && target.entity !== undefined
      return {
        ...rule, targetKey: fieldNames(target.key),
        enforcement: partial ? 'whenAvailable' : model === 'sql' ? 'deferredForeignKey' : 'lookup',
      }
    })
    const collection = { name, ...(entity === undefined ? {} : { entity }), indexes, constraints }
    return { collection, key, properties, fields }
  })

  return { replica, entries }
}

/** Project a schema and role-specific sync artifacts into a serializable SQL plan. */
export function projectSQL(schema: Schema, options: ProjectionOptions): SQLSchema {
  const { replica, entries } = layout(schema, options, 'sql')
  const tables = entries.map(({ collection, key, properties }) => ({
    ...collection,
    primaryKey: fieldNames(key),
    columns: [...key, ...properties].map(field => encode(field, sqlEncoding)),
  }))
  return { kind: 'sql', role: options.role, replica, tables }
}

/** Project a schema and role-specific sync artifacts into an ordered KV plan with explicit index stores. */
export function projectOrderedKV(schema: Schema, options: ProjectionOptions): OrderedKVSchema {
  const { replica, entries } = layout(schema, options, 'ordered-kv')
  const stores: OrderedKVStore[] = []
  const encodeKV = (field: Field) => encode(field, kvEncoding)
  for (const { collection, key, properties, fields } of entries) {
    stores.push({ ...collection, key: key.map(encodeKV), properties: properties.map(encodeKV) })
    for (const index of collection.indexes) {
      const parts = index.fields.map(name => fields.get(name)!)
      const remaining = key.filter(part => !index.fields.includes(part.name))
      // A unique lookup returns the remaining primary key. For non-unique
      // indexes those fields break ties in the ordered key instead.
      stores.push({
        name: index.name, indexOf: collection.name,
        key: (index.unique ? parts : [...parts, ...remaining]).map(encodeKV),
        properties: index.unique ? remaining.map(encodeKV) : [],
        indexes: [], constraints: [],
      })
    }
  }
  return { kind: 'ordered-kv', role: options.role, replica, stores }
}
