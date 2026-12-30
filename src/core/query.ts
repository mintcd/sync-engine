import { schemaInfo, Type, type Constraint, type Path, type Schema } from './schema.ts'
import type { ReplicaMode } from './storage-schema.ts'

/**
 * Runtime representation of a logical field value in a categorical instance.
 *
 * - `Type.Bool` → `boolean`
 * - `Type.Int` → safe integer `number`
 * - `Type.String` / entity reference (UUID) → `string`
 * - `Type.Blob` → `Uint8Array`
 */
export type Value = boolean | number | string | Uint8Array

/**
 * Complete outgoing arrow values for one live entity record, keyed by logical arrow name.
 * Engine-managed fields (`scope`, `id`, `_rev`) stay outside {@link RecordData}.
 */
export type RecordData = Readonly<Record<string, Value>>

/**
 * A live record paired with its confirmed authoritative revision (`_rev`).
 * Locally inserted records not yet confirmed by the remote store carry `rev = 0`.
 */
export type VersionedRecord = {
  readonly rev: number
  readonly values: RecordData
}

/** Query result row pairing a typed key `(entity, id)` with its revision and logical values. */
export type Row = {
  readonly entity: string
  readonly id: string
  readonly rev: number
  readonly values: RecordData
}

/**
 * Kleene's strong three-valued truth domain $K_3 = \{\mathbf{T}, \mathbf{F}, \mathbf{U}\}$.
 *
 * Partial replicas admit local transactions whenever every guard and constraint evaluates
 * to `'true'` or `'unknown'` (never `'false'`), deferring `'unknown'` checks to the server.
 */
export type TruthValue = 'true' | 'false' | 'unknown'

/**
 * Open-world three-valued lookup result for a typed record key `(entity, id)`.
 *
 * - `present`: key exists with complete record values and revision.
 * - `absent`: key is known not to exist (covered by a complete-domain stream or deleted by tombstone).
 * - `unknown`: key lies outside local coverage; its existence is indeterminate until synced.
 */
export type Knowledge =
  | { readonly state: 'present', readonly record: VersionedRecord }
  | { readonly state: 'absent' }
  | { readonly state: 'unknown' }

/**
 * Atomic single-entity predicate over one declared arrow of an entity.
 * Ordering predicates (`gt`, `gte`, `lt`, `lte`) are valid only on `Type.Int` arrows.
 */
export type FieldPredicate =
  | { readonly kind: 'eq', readonly arrow: string, readonly value: Value }
  | { readonly kind: 'gt', readonly arrow: string, readonly value: number }
  | { readonly kind: 'gte', readonly arrow: string, readonly value: number }
  | { readonly kind: 'lt', readonly arrow: string, readonly value: number }
  | { readonly kind: 'lte', readonly arrow: string, readonly value: number }
  | { readonly kind: 'in', readonly arrow: string, readonly values: readonly Value[] }

/**
 * Declarative, serializable stream (shape) specification matching `sync_stream.coverageMode`.
 *
 * - `fullEntity`: covers every key of {@link entity}; missing keys are globally `absent`.
 * - `point`: covers one key `(entity, key)`; a missing key is globally `absent`.
 * - `predicate`: covers records of {@link entity} satisfying every predicate in `where` (`AND`);
 *   complete for contained queries, while missing keys remain globally `unknown`.
 */
export type Stream =
  | { readonly id: string, readonly coverageMode: 'fullEntity', readonly entity: string }
  | { readonly id: string, readonly coverageMode: 'point', readonly entity: string, readonly key: string }
  | { readonly id: string, readonly coverageMode: 'predicate', readonly entity: string, readonly where: readonly FieldPredicate[] }

/**
 * Authoritative replication event delivered on a stream across a sequence range `(s, s']`.
 *
 * - `upsert`: record created, updated in-view, or updated so it entered the stream.
 * - `delete`: record globally deleted from the authoritative instance (`absent`).
 * - `leave`: record still exists globally, but no longer satisfies this stream's predicate
 *   (evicted to `unknown` only if no other active stream holds it and no pending tx pins it).
 */
export type StreamEvent =
  | { readonly kind: 'upsert', readonly entity: string, readonly id: string, readonly rev: number, readonly values: RecordData }
  | { readonly kind: 'delete', readonly entity: string, readonly id: string, readonly rev: number }
  | { readonly kind: 'leave', readonly entity: string, readonly id: string }

/**
 * Read query over a single entity.
 *
 * - `get`: point lookup by key.
 * - `select`: optional conjunction filter ordered by `id` with cursor pagination (`after`, `limit`).
 */
export type Query =
  | { readonly kind: 'get', readonly entity: string, readonly key: string }
  | {
      readonly kind: 'select'
      readonly entity: string
      readonly where?: readonly FieldPredicate[]
      /** Exclusive key cursor returning rows with `id > after` in UTF-16 code-unit order. */
      readonly after?: string
      /** Positive integer page size; omit to return all matching rows. */
      readonly limit?: number
    }

/**
 * Result of evaluating a {@link Query} against an {@link InstanceView}.
 *
 * When {@link complete} is `false`, the replica's active coverage cannot guarantee that all
 * matching remote records are cached locally; the caller should subscribe to a covering stream
 * or query the remote store.
 */
export type QueryResult = {
  readonly complete: boolean
  readonly rows: readonly Row[]
  /** Present when `select` truncated results at `limit`; pass as `after` to fetch the next page. */
  readonly next?: string
}

/**
 * Storage-agnostic read-only view over a complete or partial instance in one scope.
 * Both in-memory evaluation (`MemoryInstance`) and future database adapters share this contract.
 */
export type InstanceView = {
  readonly mode: ReplicaMode
  /** Active streams defining coverage when `mode === 'partial'`. */
  readonly streams: readonly Stream[]
  /** Three-valued lookup for a single typed record key. */
  lookup(entity: string, id: string): Knowledge
  /** Iterate all currently present `(id, VersionedRecord)` pairs for an entity. */
  entries(entity: string): Iterable<readonly [id: string, record: VersionedRecord]>
  /** True when missing keys of `entity` are definitively globally `absent`. */
  hasFullCoverage(entity: string): boolean
}

/**
 * Result of traversing a categorical {@link Path} from a starting record key under $K_3$ semantics.
 *
 * - `value`: every intermediate step resolved to a live record and yielded a concrete target value.
 * - `broken`: traversal hit a definitively `absent` target (definite referential violation, $\mathbf{F}$).
 * - `unknown`: traversal hit an uncached `unknown` target outside local coverage ($\mathbf{U}$).
 */
export type PathResult =
  | { readonly status: 'value', readonly value: Value }
  | { readonly status: 'broken', readonly missingEntity: string, readonly missingId: string }
  | { readonly status: 'unknown', readonly unknownEntity: string, readonly unknownId: string }

/** Concrete violation explaining why {@link evaluateConstraints} returned `'false'`. */
export type ConstraintViolation =
  | { readonly kind: 'invalidRecord', readonly entity: string, readonly id: string, readonly detail: string }
  | {
      readonly kind: 'danglingReference'
      readonly entity: string
      readonly id: string
      readonly arrow: string
      readonly targetEntity: string
      readonly targetId: string
    }
  | {
      readonly kind: 'constraintFailed'
      readonly constraintKind: Constraint['kind']
      readonly entity: string
      readonly id: string
      readonly left: Path
      readonly right: Path
    }

/** Overall Kleene $K_3$ schema validation verdict over an {@link InstanceView}. */
export type ValidationResult = {
  readonly status: TruthValue
  readonly violations: readonly ConstraintViolation[]
}

/** Initialization options for an in-memory {@link MemoryInstance}. */
export type MemoryInstanceInit = {
  readonly mode?: ReplicaMode
  readonly streams?: readonly Stream[]
  readonly records?: ReadonlyMap<string, ReadonlyMap<string, VersionedRecord>>
  readonly tombstones?: ReadonlyMap<string, ReadonlySet<string>>
}

/** Kleene $K_3$ conjunction: false dominates unknown; true requires both true. */
export function k3And(a: TruthValue, b: TruthValue): TruthValue {
  if (a === 'false' || b === 'false') return 'false'
  if (a === 'true' && b === 'true') return 'true'
  return 'unknown'
}

/** Kleene $K_3$ disjunction: true dominates unknown; false requires both false. */
export function k3Or(a: TruthValue, b: TruthValue): TruthValue {
  if (a === 'true' || b === 'true') return 'true'
  if (a === 'false' && b === 'false') return 'false'
  return 'unknown'
}

/** Kleene $K_3$ negation: swaps true/false and preserves unknown. */
export function k3Not(a: TruthValue): TruthValue {
  if (a === 'true') return 'false'
  if (a === 'false') return 'true'
  return 'unknown'
}

/** Value equality supporting byte-by-byte comparison for `Uint8Array` blobs. */
export function valuesEqual(a: Value, b: Value): boolean {
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false
    for (let i = 0; i < a.byteLength; i++) {
      if (a[i] !== b[i]) return false
    }
    return true
  }
  return a === b
}

/** Deep-copy a single logical value (defensively copying `Uint8Array` buffers). */
export function cloneValue(value: Value): Value {
  return value instanceof Uint8Array ? new Uint8Array(value) : value
}

/** Deep-copy a complete logical record so external byte mutations cannot corrupt stored state. */
export function cloneRecord(record: RecordData): RecordData {
  const copy: Record<string, Value> = {}
  for (const [key, value] of Object.entries(record)) {
    copy[key] = cloneValue(value)
  }
  return copy
}

/** Check whether a value matches a declared arrow target (entity UUID or primitive marker). */
export function isValidArrowValue(target: string | { readonly type: string }, value: unknown): value is Value {
  if (typeof target === 'string') return typeof value === 'string' && value.length > 0
  switch (target.type) {
    case 'Bool': return typeof value === 'boolean'
    case 'Int': return typeof value === 'number' && Number.isSafeInteger(value)
    case 'String': return typeof value === 'string'
    case 'Blob': return value instanceof Uint8Array
    default: return false
  }
}

/**
 * Validate that `values` supplies every declared arrow of `entity` with the right type
 * and contains no undeclared properties. Returns an error description, or `undefined` if valid.
 */
export function validateRecord(schema: Schema, entity: string, values: RecordData): string | undefined {
  const entities = schema[schemaInfo].entities
  if (!Object.hasOwn(entities, entity)) return `Unknown entity "${entity}"`
  const arrows = entities[entity]
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(arrows, key)) return `Unexpected arrow "${key}" on "${entity}"`
  }
  for (const [arrow, target] of Object.entries(arrows)) {
    if (!Object.hasOwn(values, arrow)) return `Missing required arrow "${entity}.${arrow}"`
    if (!isValidArrowValue(target, values[arrow])) {
      return `Invalid value for "${entity}.${arrow}"`
    }
  }
  return undefined
}

function validatePredicate(schema: Schema, entity: string, predicate: FieldPredicate): void {
  const arrows = schema[schemaInfo].entities[entity]
  if (!Object.hasOwn(arrows, predicate.arrow)) {
    throw new TypeError(`Unknown arrow "${entity}.${predicate.arrow}" in predicate`)
  }
  const target = arrows[predicate.arrow]
  if (predicate.kind === 'eq') {
    if (!isValidArrowValue(target, predicate.value)) {
      throw new TypeError(`Invalid eq value for "${entity}.${predicate.arrow}"`)
    }
    return
  }
  if (predicate.kind === 'in') {
    for (const item of predicate.values) {
      if (!isValidArrowValue(target, item)) {
        throw new TypeError(`Invalid in value for "${entity}.${predicate.arrow}"`)
      }
    }
    return
  }
  if (target !== Type.Int || !Number.isSafeInteger(predicate.value)) {
    throw new TypeError(`Ordering predicate "${predicate.kind}" requires an Int arrow and safe integer on "${entity}.${predicate.arrow}"`)
  }
}

/** Validate a {@link Stream} definition against `schema`, throwing `TypeError` on invalid shapes. */
export function validateStream(schema: Schema, stream: Stream): void {
  if (!stream.id) throw new TypeError('Stream id must be non-empty')
  const entities = schema[schemaInfo].entities
  if (!Object.hasOwn(entities, stream.entity)) {
    throw new TypeError(`Unknown entity "${stream.entity}" in stream "${stream.id}"`)
  }
  if (stream.coverageMode === 'point') {
    if (!stream.key) throw new TypeError(`Point stream "${stream.id}" requires a non-empty key`)
    return
  }
  if (stream.coverageMode === 'predicate') {
    for (const predicate of stream.where) validatePredicate(schema, stream.entity, predicate)
  }
}

/** Evaluate one atomic {@link FieldPredicate} against a complete logical record. */
export function matchesPredicate(record: RecordData, predicate: FieldPredicate): boolean {
  const value = record[predicate.arrow]
  if (value === undefined) return false
  switch (predicate.kind) {
    case 'eq': return valuesEqual(value, predicate.value)
    case 'gt': return typeof value === 'number' && value > predicate.value
    case 'gte': return typeof value === 'number' && value >= predicate.value
    case 'lt': return typeof value === 'number' && value < predicate.value
    case 'lte': return typeof value === 'number' && value <= predicate.value
    case 'in': return predicate.values.some(item => valuesEqual(value, item))
  }
}

/** Evaluate a conjunction of predicates (`AND`) against a complete logical record. */
export function matchesWhere(record: RecordData, where: readonly FieldPredicate[] = []): boolean {
  return where.every(predicate => matchesPredicate(record, predicate))
}

/** Test whether `(entity, id, record)` belongs to `stream`. */
export function matchesStream(stream: Stream, entity: string, id: string, record: RecordData): boolean {
  if (stream.entity !== entity) return false
  if (stream.coverageMode === 'fullEntity') return true
  if (stream.coverageMode === 'point') return stream.key === id
  return matchesWhere(record, stream.where)
}

/**
 * Compute the stream event emitted on `stream` for a committed change at sequence `seq`
 * transitioning `(entity, id)` from `before` to `after`.
 *
 * Returns `undefined` when the record neither entered, stayed in, nor left the stream.
 */
export function streamTransition(
  stream: Stream,
  entity: string,
  id: string,
  before: RecordData | undefined,
  after: RecordData | undefined,
  seq: number,
): StreamEvent | undefined {
  const inOld = before !== undefined && matchesStream(stream, entity, id, before)
  const inNew = after !== undefined && matchesStream(stream, entity, id, after)
  if (!inOld && !inNew) return undefined
  if (inNew) return { kind: 'upsert', entity, id, rev: seq, values: cloneRecord(after) }
  if (after === undefined) return { kind: 'delete', entity, id, rev: seq }
  return { kind: 'leave', entity, id }
}

// Compute tightest inclusive integer bounds implied by `where` on a single arrow.
function intBounds(where: readonly FieldPredicate[], arrow: string): { min?: number, max?: number, empty?: boolean } {
  let min: number | undefined
  let max: number | undefined
  const raiseMin = (v: number) => { min = min === undefined ? v : Math.max(min, v) }
  const lowerMax = (v: number) => { max = max === undefined ? v : Math.min(max, v) }

  for (const pred of where) {
    if (pred.arrow !== arrow) continue
    if (pred.kind === 'eq' && typeof pred.value === 'number') {
      raiseMin(pred.value)
      lowerMax(pred.value)
    } else if (pred.kind === 'gte') {
      raiseMin(pred.value)
    } else if (pred.kind === 'gt') {
      raiseMin(pred.value + 1)
    } else if (pred.kind === 'lte') {
      lowerMax(pred.value)
    } else if (pred.kind === 'lt') {
      lowerMax(pred.value - 1)
    } else if (pred.kind === 'in') {
      if (pred.values.length === 0) return { empty: true }
      if (pred.values.every((v): v is number => typeof v === 'number')) {
        raiseMin(Math.min(...pred.values))
        lowerMax(Math.max(...pred.values))
      }
    }
  }
  if (min !== undefined && max !== undefined && min > max) return { empty: true }
  return { min, max }
}

// Sound syntactic check: does `where` (conjunction) logically imply `target`?
function whereImplies(where: readonly FieldPredicate[], target: FieldPredicate): boolean {
  // An unsatisfiable clause (empty `in`) vacuously implies any predicate.
  if (where.some(p => p.kind === 'in' && p.values.length === 0)) return true

  const bounds = intBounds(where, target.arrow)
  if (bounds.empty) return true

  switch (target.kind) {
    case 'gte':
      return bounds.min !== undefined && bounds.min >= target.value
    case 'gt':
      return bounds.min !== undefined && bounds.min > target.value
    case 'lte':
      return bounds.max !== undefined && bounds.max <= target.value
    case 'lt':
      return bounds.max !== undefined && bounds.max < target.value
    case 'eq':
      if (where.some(p => p.arrow === target.arrow && (
        (p.kind === 'eq' && valuesEqual(p.value, target.value)) ||
        (p.kind === 'in' && p.values.length === 1 && valuesEqual(p.values[0], target.value))
      ))) return true
      return typeof target.value === 'number' &&
        bounds.min !== undefined && bounds.max !== undefined &&
        bounds.min === bounds.max && bounds.min === target.value
    case 'in':
      return where.some(p => p.arrow === target.arrow && (
        (p.kind === 'eq' && target.values.some(v => valuesEqual(v, p.value))) ||
        (p.kind === 'in' && p.values.every(v => target.values.some(tv => valuesEqual(tv, v))))
      ))
  }
}

/**
 * Sound coverage check: returns `true` only when `streams` provably covers the entire result
 * domain of `query`. A `false` result means the replica cannot prove completeness locally.
 */
export function isQueryCovered(query: Query, streams: readonly Stream[]): boolean {
  if (query.kind === 'get') {
    return streams.some(s =>
      s.entity === query.entity && (
        s.coverageMode === 'fullEntity' ||
        (s.coverageMode === 'point' && s.key === query.key)
      )
    )
  }
  const where = query.where ?? []
  return streams.some(s => {
    if (s.entity !== query.entity) return false
    if (s.coverageMode === 'fullEntity') return true
    if (s.coverageMode === 'point') return false
    return s.where.every(clause => whereImplies(where, clause))
  })
}

/**
 * Evaluate a categorical {@link Path} starting at `(path.from, startId)` under Kleene $K_3$ semantics.
 *
 * Empty paths (`arrows.length === 0`) return `startId` whenever `(path.from, startId)` is present.
 * Intermediate steps stop with `'broken'` on an `absent` target or `'unknown'` on an uncached target.
 */
export function evaluatePath(
  schema: Schema,
  instance: InstanceView,
  path: Path,
  startId: string,
): PathResult {
  const entities = schema[schemaInfo].entities
  const start = instance.lookup(path.from, startId)
  if (start.state === 'absent') {
    return { status: 'broken', missingEntity: path.from, missingId: startId }
  }
  if (start.state === 'unknown') {
    return { status: 'unknown', unknownEntity: path.from, unknownId: startId }
  }
  if (path.arrows.length === 0) return { status: 'value', value: startId }

  let currentEntity = path.from
  let currentRecord = start.record.values
  for (let i = 0; i < path.arrows.length; i++) {
    const arrow = path.arrows[i]
    const nextValue = currentRecord[arrow]
    const target = entities[currentEntity][arrow]
    if (i === path.arrows.length - 1) return { status: 'value', value: nextValue }

    const targetEntity = target as string
    const targetId = nextValue as string
    const next = instance.lookup(targetEntity, targetId)
    if (next.state === 'absent') {
      return { status: 'broken', missingEntity: targetEntity, missingId: targetId }
    }
    if (next.state === 'unknown') {
      return { status: 'unknown', unknownEntity: targetEntity, unknownId: targetId }
    }
    currentEntity = targetEntity
    currentRecord = next.record.values
  }
  // Unreachable because the loop returns on the final index.
  return { status: 'value', value: startId }
}

/**
 * Evaluate record shapes, referential totality, path equations, and scalar inequalities
 * across `instance` under Kleene $K_3$ semantics.
 *
 * On a complete instance (`mode === 'complete'`), `status` is strictly `'true'` or `'false'`.
 * On a partial instance, `status === 'false'` means a definite violation (reject locally),
 * while `'unknown'` means locally admissible pending authoritative verification.
 */
export function evaluateConstraints(schema: Schema, instance: InstanceView): ValidationResult {
  const { entities, constraints } = schema[schemaInfo]
  const violations: ConstraintViolation[] = []
  let status: TruthValue = 'true'
  const combine = (value: TruthValue) => { status = k3And(status, value) }

  for (const [entity, arrows] of Object.entries(entities)) {
    const full = instance.hasFullCoverage(entity)
    if (!full) combine('unknown')

    for (const [id, record] of instance.entries(entity)) {
      const shapeError = validateRecord(schema, entity, record.values)
      if (shapeError !== undefined) {
        violations.push({ kind: 'invalidRecord', entity, id, detail: shapeError })
        combine('false')
        continue
      }

      // 1. Referential totality for every internal arrow.
      for (const [arrow, target] of Object.entries(arrows)) {
        if (typeof target !== 'string') continue
        const targetId = record.values[arrow] as string
        const hit = instance.lookup(target, targetId)
        if (hit.state === 'absent') {
          violations.push({
            kind: 'danglingReference', entity, id, arrow, targetEntity: target, targetId,
          })
          combine('false')
        } else if (hit.state === 'unknown') {
          combine('unknown')
        }
      }
    }
  }

  // 2. Declared path equations and scalar inequalities.
  for (const rule of constraints) {
    const entity = rule.left.from
    if (!instance.hasFullCoverage(entity)) combine('unknown')

    for (const [id] of instance.entries(entity)) {
      const left = evaluatePath(schema, instance, rule.left, id)
      const right = evaluatePath(schema, instance, rule.right, id)

      if (left.status === 'broken' || right.status === 'broken') {
        violations.push({
          kind: 'constraintFailed',
          constraintKind: rule.kind,
          entity,
          id,
          left: rule.left,
          right: rule.right,
        })
        combine('false')
        continue
      }
      if (left.status === 'unknown' || right.status === 'unknown') {
        combine('unknown')
        continue
      }
      const passed = rule.kind === 'equal'
        ? valuesEqual(left.value, right.value)
        : (left.value as number) <= (right.value as number)
      if (!passed) {
        violations.push({
          kind: 'constraintFailed',
          constraintKind: rule.kind,
          entity,
          id,
          left: rule.left,
          right: rule.right,
        })
        combine('false')
      }
    }
  }

  return { status, violations }
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Validate and execute a {@link Query} against an {@link InstanceView}, reporting coverage completeness. */
export function executeQuery(schema: Schema, instance: InstanceView, query: Query): QueryResult {
  const entities = schema[schemaInfo].entities
  if (!Object.hasOwn(entities, query.entity)) {
    throw new TypeError(`Unknown entity "${query.entity}" in query`)
  }

  if (query.kind === 'get') {
    if (!query.key) throw new TypeError('Query get requires a non-empty key')
    const hit = instance.lookup(query.entity, query.key)
    if (hit.state === 'present') {
      return {
        complete: true,
        rows: [{
          entity: query.entity,
          id: query.key,
          rev: hit.record.rev,
          values: cloneRecord(hit.record.values),
        }],
      }
    }
    return { complete: hit.state === 'absent', rows: [] }
  }

  const where = query.where ?? []
  for (const predicate of where) validatePredicate(schema, query.entity, predicate)
  if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1)) {
    throw new TypeError('Query limit must be a positive safe integer')
  }

  const complete = instance.mode === 'complete' || isQueryCovered(query, instance.streams)
  const matched: Row[] = []
  for (const [id, record] of instance.entries(query.entity)) {
    if (query.after !== undefined && compareStrings(id, query.after) <= 0) continue
    if (!matchesWhere(record.values, where)) continue
    matched.push({ entity: query.entity, id, rev: record.rev, values: cloneRecord(record.values) })
  }
  matched.sort((a, b) => compareStrings(a.id, b.id))

  if (query.limit !== undefined && matched.length > query.limit) {
    const rows = matched.slice(0, query.limit)
    return { complete, rows, next: rows[rows.length - 1].id }
  }
  return { complete, rows: matched }
}

/**
 * Pure in-memory {@link InstanceView} supporting both complete authoritative instances
 * and partial stream-covered caches with explicit deletion tombstones.
 */
export class MemoryInstance implements InstanceView {
  readonly mode: ReplicaMode
  readonly streams: readonly Stream[]
  private readonly records: Map<string, Map<string, VersionedRecord>>
  private readonly tombstones: Map<string, Set<string>>

  constructor(init: MemoryInstanceInit = {}) {
    this.mode = init.mode ?? 'complete'
    this.streams = init.streams ? [...init.streams] : []
    this.records = new Map()
    this.tombstones = new Map()
    if (init.records) {
      for (const [entity, table] of init.records) {
        const copy = new Map<string, VersionedRecord>()
        for (const [id, record] of table) {
          copy.set(id, { rev: record.rev, values: cloneRecord(record.values) })
        }
        this.records.set(entity, copy)
      }
    }
    if (init.tombstones) {
      for (const [entity, ids] of init.tombstones) {
        this.tombstones.set(entity, new Set(ids))
      }
    }
  }

  hasFullCoverage(entity: string): boolean {
    if (this.mode === 'complete') return true
    return this.streams.some(s => s.coverageMode === 'fullEntity' && s.entity === entity)
  }

  lookup(entity: string, id: string): Knowledge {
    const record = this.records.get(entity)?.get(id)
    if (record !== undefined) {
      return { state: 'present', record: { rev: record.rev, values: cloneRecord(record.values) } }
    }
    if (this.mode === 'complete') return { state: 'absent' }
    if (this.tombstones.get(entity)?.has(id)) return { state: 'absent' }
    if (this.streams.some(s =>
      s.entity === entity && (s.coverageMode === 'fullEntity' || (s.coverageMode === 'point' && s.key === id))
    )) {
      return { state: 'absent' }
    }
    return { state: 'unknown' }
  }

  *entries(entity: string): Iterable<readonly [id: string, record: VersionedRecord]> {
    const table = this.records.get(entity)
    if (!table) return
    for (const [id, record] of table) {
      yield [id, { rev: record.rev, values: cloneRecord(record.values) }] as const
    }
  }

  /** Insert or replace a live record and clear any tombstone on `(entity, id)`. */
  set(entity: string, id: string, record: VersionedRecord): void {
    let table = this.records.get(entity)
    if (!table) {
      table = new Map()
      this.records.set(entity, table)
    }
    table.set(id, { rev: record.rev, values: cloneRecord(record.values) })
    this.tombstones.get(entity)?.delete(id)
  }

  /** Mark `(entity, id)` as deleted (`absent`), recording a tombstone on partial replicas. */
  delete(entity: string, id: string): void {
    this.records.get(entity)?.delete(id)
    if (this.mode === 'partial') {
      let set = this.tombstones.get(entity)
      if (!set) {
        set = new Set()
        this.tombstones.set(entity, set)
      }
      set.add(id)
    }
  }

  /**
   * Evict `(entity, id)` from local cache without recording a deletion tombstone.
   * Transitions a partial replica from `present` to `unknown` (or `absent` if still covered).
   */
  evict(entity: string, id: string): void {
    this.records.get(entity)?.delete(id)
    this.tombstones.get(entity)?.delete(id)
  }

  /** Return an independent deep copy of this instance, optionally updating its active streams. */
  clone(streams: readonly Stream[] = this.streams): MemoryInstance {
    return new MemoryInstance({
      mode: this.mode,
      streams,
      records: this.records,
      tombstones: this.tombstones,
    })
  }
}
