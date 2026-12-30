import { schemaInfo, type Definition, type Schema } from './schema.ts'
import {
  executeQuery, isQueryCovered, validateStream,
  type FieldPredicate, type Query, type QueryResult, type RecordData, type Stream, type Value,
} from './query.ts'
import {
  commitAuthoritativeBatch, commitLocalOptimistic, createPendingTransaction,
  type Effect, type Guard, type LocalReplicaState, type RejectionReason, type RemoteState,
  type VersionToken,
} from './mutation.ts'

/** Extract the literal entity/arrow definition `S` from a `Schema<S>` or pass through a raw `Definition`. */
export type SchemaDef<T> = T extends Schema<infer S> ? S : T extends Definition ? T : never

/** Declared entity names of schema `S`. */
export type EntityName<S extends Definition> = keyof S & string

/** Declared outgoing arrow names on entity `E` of schema `S`. */
export type ArrowName<S extends Definition, E extends EntityName<S>> = keyof S[E] & string

/** Runtime TypeScript value type corresponding to arrow `A` of entity `E` in schema `S`. */
export type ArrowValue<
  S extends Definition,
  E extends EntityName<S>,
  A extends ArrowName<S, E>,
> = S[E][A] extends string ? string
  : S[E][A] extends { readonly type: 'Bool' } ? boolean
  : S[E][A] extends { readonly type: 'Int' } ? number
  : S[E][A] extends { readonly type: 'String' } ? string
  : S[E][A] extends { readonly type: 'Blob' } ? Uint8Array
  : Value

/** Arrow names on entity `E` whose target is `Type.Int` (eligible for `<`, `<=`, `>`, `>=`). */
export type IntArrowName<S extends Definition, E extends EntityName<S>> = {
  [A in ArrowName<S, E>]: S[E][A] extends { readonly type: 'Int' } ? A : never
}[ArrowName<S, E>]

/** Complete logical record shape for entity `E` (all declared outgoing arrows). */
export type EntityRecord<S extends Definition, E extends EntityName<S>> = {
  readonly [A in ArrowName<S, E>]: ArrowValue<S, E, A>
}

/** Partial arrow patch shape accepted by `.update(...)` on entity `E`. */
export type EntityPatch<S extends Definition, E extends EntityName<S>> = {
  readonly [A in ArrowName<S, E>]?: ArrowValue<S, E, A>
}

/** Strongly-typed query row for entity `E`. */
export type TypedRow<S extends Definition, E extends EntityName<S>> = {
  readonly entity: E
  readonly id: string
  readonly rev: number
  readonly values: EntityRecord<S, E>
}

/** Strongly-typed result returned by `.select()...exec()`. */
export type TypedQueryResult<S extends Definition, E extends EntityName<S>> = {
  readonly complete: boolean
  readonly rows: readonly TypedRow<S, E>[]
  readonly next?: string
}

/** Target selector required on every `update` and `delete` write operation. */
export type WriteTarget =
  | { readonly kind: 'id', readonly key: string }
  | { readonly kind: 'where', readonly where: readonly FieldPredicate[] }
  | { readonly kind: 'all' }

/**
 * Automatic OCC guard policy attached when lowering a fluent write into a guarded transaction.
 *
 * - `absent` (default for `insert`): emits `absent(entity, id)`.
 * - `field` (default for `update`): emits `fieldEquals` on each patched arrow so disjoint edits commute.
 * - `row` (default for `delete`): emits `exists(entity, id, rev | pending)` for strict row-level OCC.
 * - `none`: emits no extra guards (global schema invariants are still enforced).
 */
export type GuardPolicy = 'absent' | 'field' | 'row' | 'none'

/** Storage-agnostic write operation built by `insert`, `update`, or `delete` builders. */
export type WriteOperation =
  | { readonly kind: 'insert', readonly entity: string, readonly id: string, readonly values: RecordData, readonly guard: 'absent' | 'none' }
  | { readonly kind: 'update', readonly entity: string, readonly values: Readonly<Record<string, Value>>, readonly target: WriteTarget, readonly guard: 'field' | 'row' | 'none' }
  | { readonly kind: 'delete', readonly entity: string, readonly target: WriteTarget, readonly guard: 'row' | 'none' }

/** Optional per-write execution metadata (override `txId` for deterministic tests or retries). */
export type WriteOptions = {
  readonly txId?: string
}

/**
 * Uniform outcome returned by single writes and `database.transaction(...)` across
 * application, local, and remote drivers.
 */
export type WriteResult =
  | {
      readonly ok: true
      readonly txId: string
      /** Assigned authoritative sequence when committed directly on a remote driver. */
      readonly seq?: number
      readonly guards: readonly Guard[]
      readonly effects: readonly Effect[]
    }
  | {
      readonly ok: false
      readonly txId: string
      readonly reason: RejectionReason
    }

/**
 * Minimal async execution backend shared by application (`SyncEngine`), local replicas
 * (`createLocalDatabase`, IndexedDB), and remote stores (`createRemoteDatabase`, D1).
 */
export type DatabaseDriver = {
  query(query: Query): Promise<QueryResult>
  write(operations: readonly WriteOperation[], options?: WriteOptions): Promise<WriteResult>
}

declare const selectEntity: unique symbol

/** Pure (driverless) `select` builder producing validated {@link Query} and {@link Stream} ASTs. */
export type PureSelectBuilder<S extends Definition, E extends EntityName<S>> = {
  /** Erased type-only carrier preserving `E` for `engine.watch(...)` and `useLiveQuery(...)`. */
  readonly [selectEntity]?: E
  where<A extends ArrowName<S, E>>(arrow: A, op: '=', value: ArrowValue<S, E, A>): PureSelectBuilder<S, E>
  where<A extends ArrowName<S, E>>(arrow: A, op: 'in', values: readonly ArrowValue<S, E, A>[]): PureSelectBuilder<S, E>
  where<A extends IntArrowName<S, E>>(arrow: A, op: '>' | '>=' | '<' | '<=', value: number): PureSelectBuilder<S, E>
  /** Narrow this query or stream to a single record key `(entity, key)`. */
  whereId(key: string): PureSelectBuilder<S, E>
  /** Exclusive key cursor returning rows with `id > key` in code-unit order. */
  after(key: string): PureSelectBuilder<S, E>
  /** Cap the number of returned rows; results beyond `limit` populate `next`. */
  limit(count: number): PureSelectBuilder<S, E>
  /** Materialize the underlying storage-agnostic {@link Query} AST. */
  toQuery(): Query
  /** Materialize a validated {@link Stream} subscription matching this selection. */
  toStream(streamId: string): Stream
}

/** Executable `select` builder bound to a {@link DatabaseDriver}. */
export type SelectBuilder<S extends Definition, E extends EntityName<S>> = {
  /** Erased type-only carrier preserving `E` for live query inference. */
  readonly [selectEntity]?: E
  where<A extends ArrowName<S, E>>(arrow: A, op: '=', value: ArrowValue<S, E, A>): SelectBuilder<S, E>
  where<A extends ArrowName<S, E>>(arrow: A, op: 'in', values: readonly ArrowValue<S, E, A>[]): SelectBuilder<S, E>
  where<A extends IntArrowName<S, E>>(arrow: A, op: '>' | '>=' | '<' | '<=', value: number): SelectBuilder<S, E>
  whereId(key: string): SelectBuilder<S, E>
  after(key: string): SelectBuilder<S, E>
  limit(count: number): SelectBuilder<S, E>
  toQuery(): Query
  toStream(streamId: string): Stream
  exec(): Promise<TypedQueryResult<S, E>>
}

/** Pure `insert` builder producing a {@link WriteOperation}. */
export type PureInsertBuilder = {
  guard(policy: 'absent' | 'none'): PureInsertBuilder
  toOperation(): WriteOperation
}

/** Executable `insert` builder bound to a {@link DatabaseDriver}. */
export type InsertBuilder = {
  guard(policy: 'absent' | 'none'): InsertBuilder
  toOperation(): WriteOperation
  exec(options?: WriteOptions): Promise<WriteResult>
}

/** Targeted `update` builder (ready to convert via `.toOperation()` or execute). */
export type PureReadyUpdateBuilder<S extends Definition, E extends EntityName<S>> = {
  where<A extends ArrowName<S, E>>(arrow: A, op: '=', value: ArrowValue<S, E, A>): PureReadyUpdateBuilder<S, E>
  where<A extends ArrowName<S, E>>(arrow: A, op: 'in', values: readonly ArrowValue<S, E, A>[]): PureReadyUpdateBuilder<S, E>
  where<A extends IntArrowName<S, E>>(arrow: A, op: '>' | '>=' | '<' | '<=', value: number): PureReadyUpdateBuilder<S, E>
  guard(policy: 'field' | 'row' | 'none'): PureReadyUpdateBuilder<S, E>
  toOperation(): WriteOperation
}

/** Executable targeted `update` builder bound to a {@link DatabaseDriver}. */
export type ReadyUpdateBuilder<S extends Definition, E extends EntityName<S>> = {
  where<A extends ArrowName<S, E>>(arrow: A, op: '=', value: ArrowValue<S, E, A>): ReadyUpdateBuilder<S, E>
  where<A extends ArrowName<S, E>>(arrow: A, op: 'in', values: readonly ArrowValue<S, E, A>[]): ReadyUpdateBuilder<S, E>
  where<A extends IntArrowName<S, E>>(arrow: A, op: '>' | '>=' | '<' | '<=', value: number): ReadyUpdateBuilder<S, E>
  guard(policy: 'field' | 'row' | 'none'): ReadyUpdateBuilder<S, E>
  toOperation(): WriteOperation
  exec(options?: WriteOptions): Promise<WriteResult>
}

/** Untargeted `update` builder: requires `.whereId()`, `.where()`, or `.all()` before execution. */
export type UntargetedUpdateBuilder<S extends Definition, E extends EntityName<S>, Ready> = {
  whereId(key: string): Ready
  where<A extends ArrowName<S, E>>(arrow: A, op: '=', value: ArrowValue<S, E, A>): Ready
  where<A extends ArrowName<S, E>>(arrow: A, op: 'in', values: readonly ArrowValue<S, E, A>[]): Ready
  where<A extends IntArrowName<S, E>>(arrow: A, op: '>' | '>=' | '<' | '<=', value: number): Ready
  /** Explicitly target every row of this entity. */
  all(): Ready
}

/** Targeted `delete` builder (ready to convert via `.toOperation()` or execute). */
export type PureReadyDeleteBuilder<S extends Definition, E extends EntityName<S>> = {
  where<A extends ArrowName<S, E>>(arrow: A, op: '=', value: ArrowValue<S, E, A>): PureReadyDeleteBuilder<S, E>
  where<A extends ArrowName<S, E>>(arrow: A, op: 'in', values: readonly ArrowValue<S, E, A>[]): PureReadyDeleteBuilder<S, E>
  where<A extends IntArrowName<S, E>>(arrow: A, op: '>' | '>=' | '<' | '<=', value: number): PureReadyDeleteBuilder<S, E>
  guard(policy: 'row' | 'none'): PureReadyDeleteBuilder<S, E>
  toOperation(): WriteOperation
}

/** Executable targeted `delete` builder bound to a {@link DatabaseDriver}. */
export type ReadyDeleteBuilder<S extends Definition, E extends EntityName<S>> = {
  where<A extends ArrowName<S, E>>(arrow: A, op: '=', value: ArrowValue<S, E, A>): ReadyDeleteBuilder<S, E>
  where<A extends ArrowName<S, E>>(arrow: A, op: 'in', values: readonly ArrowValue<S, E, A>[]): ReadyDeleteBuilder<S, E>
  where<A extends IntArrowName<S, E>>(arrow: A, op: '>' | '>=' | '<' | '<=', value: number): ReadyDeleteBuilder<S, E>
  guard(policy: 'row' | 'none'): ReadyDeleteBuilder<S, E>
  toOperation(): WriteOperation
  exec(options?: WriteOptions): Promise<WriteResult>
}

/** Untargeted `delete` builder: requires `.whereId()`, `.where()`, or `.all()` before execution. */
export type UntargetedDeleteBuilder<S extends Definition, E extends EntityName<S>, Ready> = {
  whereId(key: string): Ready
  where<A extends ArrowName<S, E>>(arrow: A, op: '=', value: ArrowValue<S, E, A>): Ready
  where<A extends ArrowName<S, E>>(arrow: A, op: 'in', values: readonly ArrowValue<S, E, A>[]): Ready
  where<A extends IntArrowName<S, E>>(arrow: A, op: '>' | '>=' | '<' | '<=', value: number): Ready
  /** Explicitly target every row of this entity. */
  all(): Ready
}

/** Pure entity-scoped fluent builder exposed by `createQueryBuilder(schema).from(entity)`. */
export type PureTableBuilder<S extends Definition, E extends EntityName<S>> = {
  select(): PureSelectBuilder<S, E>
  insert(id: string, values: EntityRecord<S, E>): PureInsertBuilder
  update(values: EntityPatch<S, E>): UntargetedUpdateBuilder<S, E, PureReadyUpdateBuilder<S, E>>
  delete(): UntargetedDeleteBuilder<S, E, PureReadyDeleteBuilder<S, E>>
}

/** Executable entity-scoped fluent builder exposed by `database.from(entity)`. */
export type TableBuilder<S extends Definition, E extends EntityName<S>> = {
  select(): SelectBuilder<S, E>
  insert(id: string, values: EntityRecord<S, E>): InsertBuilder
  update(values: EntityPatch<S, E>): UntargetedUpdateBuilder<S, E, ReadyUpdateBuilder<S, E>>
  delete(): UntargetedDeleteBuilder<S, E, ReadyDeleteBuilder<S, E>>
}

/** Entity-scoped staging builder exposed inside `database.transaction(tx => { ... })`. */
export type TransactionTableBuilder<S extends Definition, E extends EntityName<S>> = {
  insert(id: string, values: EntityRecord<S, E>): PureInsertBuilder
  update(values: EntityPatch<S, E>): UntargetedUpdateBuilder<S, E, PureReadyUpdateBuilder<S, E>>
  delete(): UntargetedDeleteBuilder<S, E, PureReadyDeleteBuilder<S, E>>
}

/** Multi-entity atomic transaction builder supporting cyclic inserts and updates. */
export type TransactionBuilder<S extends Definition> = {
  from<E extends EntityName<S>>(entity: E): TransactionTableBuilder<S, E>
}

/** Concrete pure driverless query/write builder parameterized directly by a raw `Definition`. */
export type QueryBuilderOf<S extends Definition> = {
  from<E extends EntityName<S>>(entity: E): PureTableBuilder<S, E>
}

/** Pure driverless query/write builder bound to a `Schema<S>` (accepts `typeof schema` or a `Definition`). */
export type QueryBuilder<T extends Schema | Definition> = QueryBuilderOf<SchemaDef<T>>

/** Concrete typed database facade parameterized directly by a raw `Definition`. */
export type DatabaseOf<S extends Definition> = {
  from<E extends EntityName<S>>(entity: E): TableBuilder<S, E>
  /** Stage one or more write operations across any entities and commit them atomically. */
  transaction(build: (tx: TransactionBuilder<S>) => void, options?: WriteOptions): Promise<WriteResult>
}

/** Unified typed database facade shared across application, local, and remote backends (accepts `typeof schema` or a `Definition`). */
export type Database<T extends Schema | Definition> = DatabaseOf<SchemaDef<T>>

/** State container accepted by {@link createLocalDatabase}. */
export type LocalStateStore = {
  getState(): LocalReplicaState
  setState(next: LocalReplicaState): void
}

/** State container accepted by {@link createRemoteDatabase}. */
export type RemoteStateStore = {
  getState(): RemoteState
  setState(next: RemoteState): void
  /** Origin identifier stamped on direct remote writes (defaults to `'remote'`). */
  readonly origin?: string
}

function toPredicate(arrow: string, op: string, value: unknown): FieldPredicate {
  switch (op) {
    case '=': return { kind: 'eq', arrow, value: value as Value }
    case '>': return { kind: 'gt', arrow, value: value as number }
    case '>=': return { kind: 'gte', arrow, value: value as number }
    case '<': return { kind: 'lt', arrow, value: value as number }
    case '<=': return { kind: 'lte', arrow, value: value as number }
    case 'in': return { kind: 'in', arrow, values: value as readonly Value[] }
    default: throw new TypeError(`Unsupported where operator "${op}"`)
  }
}

function assertEntity(schema: Schema, entity: string): void {
  if (!Object.hasOwn(schema[schemaInfo].entities, entity)) {
    throw new TypeError(`Unknown entity "${entity}"`)
  }
}

function makeSelectBuilder<S extends Definition, E extends EntityName<S>>(
  schema: Schema<S>,
  entity: E,
  driver?: DatabaseDriver,
): SelectBuilder<S, E> {
  let idFilter: string | undefined
  const where: FieldPredicate[] = []
  let afterKey: string | undefined
  let limitCount: number | undefined

  const builder: SelectBuilder<S, E> = {
    where(arrow: string, op: string, value: unknown) {
      if (idFilter !== undefined) {
        throw new TypeError('Cannot combine whereId() with predicate where() on the same select')
      }
      where.push(toPredicate(arrow, op, value))
      return builder
    },
    whereId(key: string) {
      if (where.length > 0) {
        throw new TypeError('Cannot combine whereId() with predicate where() on the same select')
      }
      idFilter = key
      return builder
    },
    after(key: string) {
      afterKey = key
      return builder
    },
    limit(count: number) {
      limitCount = count
      return builder
    },
    toQuery(): Query {
      if (idFilter !== undefined) return { kind: 'get', entity, key: idFilter }
      return {
        kind: 'select',
        entity,
        ...(where.length > 0 ? { where: [...where] } : {}),
        ...(afterKey !== undefined ? { after: afterKey } : {}),
        ...(limitCount !== undefined ? { limit: limitCount } : {}),
      }
    },
    toStream(streamId: string): Stream {
      const stream: Stream = idFilter !== undefined
        ? { id: streamId, coverageMode: 'point', entity, key: idFilter }
        : where.length === 0
          ? { id: streamId, coverageMode: 'fullEntity', entity }
          : { id: streamId, coverageMode: 'predicate', entity, where: [...where] }
      validateStream(schema, stream)
      return stream
    },
    async exec(): Promise<TypedQueryResult<S, E>> {
      if (!driver) throw new Error('Cannot execute a driverless query builder; use toQuery() or createDatabase()')
      const result = await driver.query(builder.toQuery())
      return result as unknown as TypedQueryResult<S, E>
    },
  }
  return builder
}

type OpSlot = { op?: WriteOperation }

function makeInsertBuilder(
  entity: string,
  id: string,
  values: RecordData,
  driver?: DatabaseDriver,
  slot?: OpSlot,
): InsertBuilder {
  let guard: 'absent' | 'none' = 'absent'
  const sync = (): WriteOperation => {
    const op: WriteOperation = { kind: 'insert', entity, id, values, guard }
    if (slot) slot.op = op
    return op
  }
  sync()

  const builder: InsertBuilder = {
    guard(policy) {
      guard = policy
      sync()
      return builder
    },
    toOperation: sync,
    async exec(options) {
      if (!driver) throw new Error('Cannot execute a driverless insert builder; use toOperation() or createDatabase()')
      return driver.write([sync()], options)
    },
  }
  return builder
}

function makeUpdateBuilder<S extends Definition, E extends EntityName<S>>(
  entity: E,
  values: Readonly<Record<string, Value>>,
  driver?: DatabaseDriver,
  slot?: OpSlot,
): UntargetedUpdateBuilder<S, E, ReadyUpdateBuilder<S, E>> {
  let target: WriteTarget | undefined
  let guard: 'field' | 'row' | 'none' = 'field'

  const sync = (): WriteOperation => {
    if (!target) throw new Error(`Update on "${entity}" requires whereId(), where(), or all()`)
    const op: WriteOperation = {
      kind: 'update',
      entity,
      values,
      target: target.kind === 'where' ? { kind: 'where', where: [...target.where] } : target,
      guard,
    }
    if (slot) slot.op = op
    return op
  }

  const ready: ReadyUpdateBuilder<S, E> = {
    where(arrow: string, op: string, value: unknown) {
      if (target?.kind !== 'where') {
        throw new TypeError('Cannot chain where() after whereId() or all()')
      }
      target = { kind: 'where', where: [...target.where, toPredicate(arrow, op, value)] }
      sync()
      return ready
    },
    guard(policy) {
      guard = policy
      sync()
      return ready
    },
    toOperation: sync,
    async exec(options) {
      if (!driver) throw new Error('Cannot execute a driverless update builder; use toOperation() or createDatabase()')
      return driver.write([sync()], options)
    },
  }

  return {
    whereId(key: string) {
      target = { kind: 'id', key }
      sync()
      return ready
    },
    where(arrow: string, op: string, value: unknown) {
      target = { kind: 'where', where: [toPredicate(arrow, op, value)] }
      sync()
      return ready
    },
    all() {
      target = { kind: 'all' }
      sync()
      return ready
    },
  }
}

function makeDeleteBuilder<S extends Definition, E extends EntityName<S>>(
  entity: E,
  driver?: DatabaseDriver,
  slot?: OpSlot,
): UntargetedDeleteBuilder<S, E, ReadyDeleteBuilder<S, E>> {
  let target: WriteTarget | undefined
  let guard: 'row' | 'none' = 'row'

  const sync = (): WriteOperation => {
    if (!target) throw new Error(`Delete on "${entity}" requires whereId(), where(), or all()`)
    const op: WriteOperation = {
      kind: 'delete',
      entity,
      target: target.kind === 'where' ? { kind: 'where', where: [...target.where] } : target,
      guard,
    }
    if (slot) slot.op = op
    return op
  }

  const ready: ReadyDeleteBuilder<S, E> = {
    where(arrow: string, op: string, value: unknown) {
      if (target?.kind !== 'where') {
        throw new TypeError('Cannot chain where() after whereId() or all()')
      }
      target = { kind: 'where', where: [...target.where, toPredicate(arrow, op, value)] }
      sync()
      return ready
    },
    guard(policy) {
      guard = policy
      sync()
      return ready
    },
    toOperation: sync,
    async exec(options) {
      if (!driver) throw new Error('Cannot execute a driverless delete builder; use toOperation() or createDatabase()')
      return driver.write([sync()], options)
    },
  }

  return {
    whereId(key: string) {
      target = { kind: 'id', key }
      sync()
      return ready
    },
    where(arrow: string, op: string, value: unknown) {
      target = { kind: 'where', where: [toPredicate(arrow, op, value)] }
      sync()
      return ready
    },
    all() {
      target = { kind: 'all' }
      sync()
      return ready
    },
  }
}

/** Create a pure (driverless) typed query/write builder bound to `schema`. */
export function createQueryBuilder<S extends Definition>(schema: Schema<S>): QueryBuilderOf<S> {
  return {
    from<E extends EntityName<S>>(entity: E): PureTableBuilder<S, E> {
      assertEntity(schema, entity)
      return {
        select: () => makeSelectBuilder(schema, entity),
        insert: (id, values) => makeInsertBuilder(entity, id, values as RecordData),
        update: values => makeUpdateBuilder(entity, values as Readonly<Record<string, Value>>),
        delete: () => makeDeleteBuilder(entity),
      }
    },
  }
}

/** Create a unified typed {@link Database} facade backed by any {@link DatabaseDriver}. */
export function createDatabase<S extends Definition>(
  schema: Schema<S>,
  driver: DatabaseDriver,
): DatabaseOf<S> {
  return {
    from<E extends EntityName<S>>(entity: E): TableBuilder<S, E> {
      assertEntity(schema, entity)
      return {
        select: () => makeSelectBuilder(schema, entity, driver),
        insert: (id, values) => makeInsertBuilder(entity, id, values as RecordData, driver),
        update: values => makeUpdateBuilder(entity, values as Readonly<Record<string, Value>>, driver),
        delete: () => makeDeleteBuilder(entity, driver),
      }
    },
    async transaction(build, options) {
      const slots: OpSlot[] = []
      const tx: TransactionBuilder<S> = {
        from<E extends EntityName<S>>(entity: E): TransactionTableBuilder<S, E> {
          assertEntity(schema, entity)
          return {
            insert(id, values) {
              const slot: OpSlot = {}
              slots.push(slot)
              return makeInsertBuilder(entity, id, values as RecordData, undefined, slot)
            },
            update(values) {
              const slot: OpSlot = {}
              slots.push(slot)
              return makeUpdateBuilder(entity, values as Readonly<Record<string, Value>>, undefined, slot)
            },
            delete() {
              const slot: OpSlot = {}
              slots.push(slot)
              return makeDeleteBuilder(entity, undefined, slot)
            },
          }
        },
      }
      build(tx)
      const operations = slots.map(slot => {
        if (!slot.op) throw new Error('Untargeted update() or delete() inside transaction(): call whereId(), where(), or all()')
        return slot.op
      })
      return driver.write(operations, options)
    },
  }
}

function defaultTxId(): string {
  return globalThis.crypto.randomUUID()
}

// Lower fluent WriteOperation[] against a readable view into concrete { guards, effects }.
function lowerOperations(
  schema: Schema,
  view: LocalReplicaState['view'] | RemoteState['instance'],
  operations: readonly WriteOperation[],
  getVersionToken: (entity: string, id: string, rev: number) => VersionToken,
): { readonly ok: true, readonly guards: Guard[], readonly effects: Effect[] }
  | { readonly ok: false, readonly reason: RejectionReason } {
  const guards: Guard[] = []
  const effects: Effect[] = []
  const insertedInBatch = new Set<string>()
  const keyOf = (entity: string, id: string) => `${entity}\0${id}`

  for (const op of operations) {
    if (op.kind === 'insert') {
      if (op.guard === 'absent') {
        guards.push({ kind: 'absent', entity: op.entity, id: op.id })
      }
      effects.push({ kind: 'insert', entity: op.entity, id: op.id, values: op.values })
      insertedInBatch.add(keyOf(op.entity, op.id))
      continue
    }

    // Resolve target keys for update / delete.
    let targetIds: string[]
    if (op.target.kind === 'id') {
      targetIds = [op.target.key]
    } else {
      const selectQuery: Query = op.target.kind === 'all'
        ? { kind: 'select', entity: op.entity }
        : { kind: 'select', entity: op.entity, where: op.target.where }
      if (view.mode === 'partial' && !isQueryCovered(selectQuery, view.streams)) {
        return {
          ok: false,
          reason: {
            kind: 'invalidEffect',
            effect: op.kind === 'delete'
              ? { kind: 'delete', entity: op.entity, id: '' }
              : { kind: 'patch', entity: op.entity, id: '', values: op.values },
            detail: `Predicate ${op.kind} on "${op.entity}" requires complete local stream coverage`,
          },
        }
      }
      const matched = executeQuery(schema, view, selectQuery)
      targetIds = matched.rows.map(row => row.id)
    }

    for (const id of targetIds) {
      const inBatch = insertedInBatch.has(keyOf(op.entity, id))
      const current = inBatch ? undefined : view.lookup(op.entity, id)

      if (!inBatch && op.guard === 'row') {
        if (current?.state === 'present') {
          guards.push({
            kind: 'exists',
            entity: op.entity,
            id,
            version: getVersionToken(op.entity, id, current.record.rev),
          })
        } else if (current?.state === 'absent') {
          return {
            ok: false,
            reason: {
              kind: 'preconditionFailed',
              guard: { kind: 'exists', entity: op.entity, id, version: { kind: 'rev', seq: 0 } },
              detail: `Record ${op.entity}(${id}) is absent`,
            },
          }
        }
      }

      if (op.kind === 'update') {
        const cleanPatch = Object.fromEntries(
          Object.entries(op.values).filter(([, value]) => value !== undefined),
        )
        if (!inBatch && op.guard === 'field' && current?.state === 'present') {
          for (const arrow of Object.keys(cleanPatch)) {
            guards.push({
              kind: 'fieldEquals',
              entity: op.entity,
              id,
              arrow,
              value: current.record.values[arrow],
            })
          }
        }
        effects.push({ kind: 'patch', entity: op.entity, id, values: cleanPatch })
      } else {
        effects.push({ kind: 'delete', entity: op.entity, id })
      }
    }
  }

  return { ok: true, guards, effects }
}

/**
 * Bind the unified {@link Database} API to a {@link LocalStateStore} (optimistic local replica).
 * Queries read from `state.view` and report coverage completeness; writes commit via {@link commitLocalOptimistic}.
 */
export function createLocalDatabase<S extends Definition>(
  schema: Schema<S>,
  store: LocalStateStore,
): DatabaseOf<S> {
  const driver: DatabaseDriver = {
    async query(query) {
      return executeQuery(schema, store.getState().view, query)
    },
    async write(operations, options) {
      const state = store.getState()
      const txId = options?.txId ?? defaultTxId()
      const lowered = lowerOperations(schema, state.view, operations, (entity, id, rev) => {
        const shadow = state.baseShadows.get(`${entity}\0${id}`)
        return shadow !== undefined
          ? { kind: 'pending', origin: state.replica, txId: shadow.pendingTxId }
          : { kind: 'rev', seq: rev }
      })
      if (!lowered.ok) return { ok: false, txId, reason: lowered.reason }

      const committed = commitLocalOptimistic(schema, state, {
        txId,
        guards: lowered.guards,
        effects: lowered.effects,
      })
      if (!committed.ok) return { ok: false, txId, reason: committed.reason }

      store.setState(committed.state)
      return {
        ok: true,
        txId,
        guards: committed.transaction.guards,
        effects: committed.transaction.effects,
      }
    },
  }
  return createDatabase(schema, driver)
}

/**
 * Bind the unified {@link Database} API to a {@link RemoteStateStore} (authoritative remote store).
 * Queries read from `state.instance`; writes commit via {@link commitAuthoritativeBatch}.
 */
export function createRemoteDatabase<S extends Definition>(
  schema: Schema<S>,
  store: RemoteStateStore,
): DatabaseOf<S> {
  let directOriginSeq = 0
  const origin = store.origin ?? 'remote'

  const driver: DatabaseDriver = {
    async query(query) {
      return executeQuery(schema, store.getState().instance, query)
    },
    async write(operations, options) {
      const state = store.getState()
      const txId = options?.txId ?? defaultTxId()
      const lowered = lowerOperations(schema, state.instance, operations, (_entity, _id, rev) => ({
        kind: 'rev',
        seq: rev,
      }))
      if (!lowered.ok) return { ok: false, txId, reason: lowered.reason }

      directOriginSeq += 1
      const tx = createPendingTransaction({
        meta: { scope: state.scope, origin, originSeq: directOriginSeq, txId },
        guards: lowered.guards,
        effects: lowered.effects,
      })
      const batch = commitAuthoritativeBatch(schema, state, [tx])
      const outcome = batch.outcomes[0]
      if (outcome.status === 'rejected') {
        return { ok: false, txId, reason: outcome.reason }
      }
      store.setState(batch.state)
      return {
        ok: true,
        txId,
        seq: outcome.seq,
        guards: tx.guards,
        effects: tx.effects,
      }
    },
  }
  return createDatabase(schema, driver)
}
