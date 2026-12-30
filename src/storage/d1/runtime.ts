/** Minimal structural Cloudflare D1 query result (compatible with `@cloudflare/workers-types` and `wrangler types`). */
export type D1ResultLike<T = Record<string, unknown>> = {
  readonly results: T[]
  readonly success?: boolean
}

/** Minimal structural Cloudflare D1 prepared statement. */
export type D1PreparedStatementLike = {
  bind(...values: unknown[]): D1PreparedStatementLike
  first<T = Record<string, unknown>>(): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>
  run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>
}

/** Minimal structural Cloudflare D1 database binding (`env.DB`). */
export type D1DatabaseLike = {
  prepare(query: string): D1PreparedStatementLike
  batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]>
}

import { schemaInfo, type Schema } from '../../core/schema.ts'
import {
  cloneRecord, cloneValue, isValidArrowValue, matchesStream, streamTransition,
  validateRecord, validateStream, valuesEqual,
  type FieldPredicate, type Query, type QueryResult, type RecordData, type Row, type Stream,
  type Value, type VersionedRecord,
} from '../../core/query.ts'
import {
  computeTransactionDigest, createPendingTransaction,
  type Effect, type Guard, type MaterializedChange, type PendingTransaction,
  type PushOutcome, type RejectionReason, type SnapshotRecord, type TaggedStreamEvent,
  type VersionToken,
} from '../../core/mutation.ts'
import type { DatabaseDriver, WriteOperation } from '../../core/database.ts'
import { decodePayload, encodePayload, normalizeBytes } from '../codec.ts'
import type {
  AuthBinding, PullResult, RemoteReplicaAuth, RemoteScopeState, RemoteStorageAdapter,
  SnapshotPage, SnapshotPageOptions,
} from '../types.ts'
import { compileD1, quoteIdent, type CompiledEntityTable, type D1Plan } from './compiler.ts'

/** Options for constructing {@link D1RemoteStorage}. */
export type D1RemoteStorageOptions = {
  /** Maximum retries on a concurrent `lastSeq` CAS conflict inside `commitBatch` (defaults to 5). */
  readonly maxCasRetries?: number
  /** Default page size for `snapshotPage` when `limit` is omitted (defaults to 100). */
  readonly defaultPageSize?: number
}

type RawRow = Record<string, unknown>

function toSQLValue(type: string, value: Value): string | number | Uint8Array {
  if (type === 'Bool') return value ? 1 : 0
  if (type === 'Blob') return value instanceof Uint8Array ? value : normalizeBytes(value)
  return value as string | number
}

function fromSQLValue(type: string, raw: unknown): Value {
  if (type === 'Bool') return Number(raw) === 1
  if (type === 'Int') return Number(raw)
  if (type === 'Blob') return normalizeBytes(raw)
  return String(raw)
}

function decodeEntityRow(compiled: CompiledEntityTable, raw: RawRow): Row {
  const values: Record<string, Value> = {}
  for (const col of compiled.arrows) {
    values[col.arrow] = fromSQLValue(col.type, raw[col.column])
  }
  return {
    entity: compiled.entity,
    id: String(raw.id),
    rev: Number(raw[compiled.revColumn]),
    values,
  }
}

function compileWhereSQL(
  compiled: CompiledEntityTable,
  where: readonly FieldPredicate[],
  binds: unknown[],
): string[] {
  const clauses: string[] = []
  for (const pred of where) {
    const colMeta = compiled.arrows.find(a => a.arrow === pred.arrow)
    if (!colMeta) throw new TypeError(`Unknown arrow "${compiled.entity}.${pred.arrow}"`)
    const col = quoteIdent(colMeta.column)
    switch (pred.kind) {
      case 'eq':
        clauses.push(`${col} = ?`)
        binds.push(toSQLValue(colMeta.type, pred.value))
        break
      case 'gt':
        clauses.push(`${col} > ?`)
        binds.push(pred.value)
        break
      case 'gte':
        clauses.push(`${col} >= ?`)
        binds.push(pred.value)
        break
      case 'lt':
        clauses.push(`${col} < ?`)
        binds.push(pred.value)
        break
      case 'lte':
        clauses.push(`${col} <= ?`)
        binds.push(pred.value)
        break
      case 'in':
        if (pred.values.length === 0) {
          clauses.push('1 = 0')
        } else {
          clauses.push(`${col} IN (${pred.values.map(() => '?').join(', ')})`)
          for (const item of pred.values) binds.push(toSQLValue(colMeta.type, item))
        }
        break
    }
  }
  return clauses
}

function recordKey(entity: string, id: string): string {
  return `${entity}\0${id}`
}

function splitRecordKey(key: string): readonly [entity: string, id: string] {
  const idx = key.indexOf('\0')
  return [key.slice(0, idx), key.slice(idx + 1)]
}

function receiptKey(origin: string, txId: string): string {
  return `${origin}\0${txId}`
}

function recordValuesEqual(a: RecordData, b: RecordData): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(k => Object.hasOwn(b, k) && valuesEqual(a[k], b[k]))
}

/**
 * Authoritative remote storage adapter backed by Cloudflare D1.
 *
 * Uses `D1Database.batch()` with a `lastSeq` CAS fence, deferred composite foreign keys,
 * and compiled SQL path-constraint checks (`__sync_check__`) to guarantee serializable,
 * all-or-nothing commits per scope without interactive SQL transactions.
 */
export class D1RemoteStorage implements RemoteStorageAdapter {
  readonly schema: Schema
  readonly compiled: D1Plan
  readonly plan: D1Plan['plan']
  private readonly db: D1DatabaseLike
  private readonly maxCasRetries: number
  private readonly defaultPageSize: number

  constructor(db: D1DatabaseLike, schema: Schema, options: D1RemoteStorageOptions = {}) {
    this.db = db
    this.schema = schema
    this.compiled = compileD1(schema)
    this.plan = this.compiled.plan
    this.maxCasRetries = options.maxCasRetries ?? 5
    this.defaultPageSize = options.defaultPageSize ?? 100
  }

  /** Create all `app_*`, `sync_*`, `__sync_check__` tables and indexes idempotently. */
  async initialize(): Promise<void> {
    await this.db.batch(this.compiled.ddl.map(sql => this.db.prepare(sql)))
  }

  async registerReplica(scope: string, replica: string, binding: AuthBinding): Promise<void> {
    await this.db.prepare(
      `INSERT INTO "sync_auth" ("scope", "replica", "issuer", "subject", "state", "minRetainedOriginSeq") ` +
      `VALUES (?, ?, ?, ?, 'active', 0) ` +
      `ON CONFLICT("scope", "replica") DO UPDATE SET ` +
      `"issuer" = excluded."issuer", "subject" = excluded."subject", "state" = 'active'`,
    ).bind(scope, replica, binding.issuer, binding.subject).run()
  }

  async revokeReplica(scope: string, replica: string): Promise<void> {
    await this.db.prepare(
      `UPDATE "sync_auth" SET "state" = 'revoked' WHERE "scope" = ? AND "replica" = ?`,
    ).bind(scope, replica).run()
  }

  async getReplicaAuth(scope: string, replica: string): Promise<RemoteReplicaAuth | undefined> {
    const row = await this.db.prepare(
      `SELECT "issuer", "subject", "state", "minRetainedOriginSeq" ` +
      `FROM "sync_auth" WHERE "scope" = ? AND "replica" = ?`,
    ).bind(scope, replica).first<RawRow>()
    if (!row) return undefined
    return {
      scope,
      replica,
      issuer: String(row.issuer),
      subject: String(row.subject),
      state: row.state === 'revoked' ? 'revoked' : 'active',
      minRetainedOriginSeq: Number(row.minRetainedOriginSeq),
    }
  }

  async getScopeState(scope: string): Promise<RemoteScopeState> {
    const row = await this.db.prepare(
      `SELECT "lastSeq", "minRetainedSeq" FROM "sync_state" WHERE "scope" = ?`,
    ).bind(scope).first<RawRow>()
    return {
      scope,
      lastSeq: row ? Number(row.lastSeq) : 0,
      minRetainedSeq: row ? Number(row.minRetainedSeq) : 0,
    }
  }

  async query(scope: string, query: Query): Promise<QueryResult> {
    const table = this.compiled.entities[query.entity]
    if (!table) throw new TypeError(`Unknown entity "${query.entity}" in query`)

    if (query.kind === 'get') {
      if (!query.key) throw new TypeError('Query get requires a non-empty key')
      const row = await this.db.prepare(
        `SELECT * FROM ${quoteIdent(table.tableName)} WHERE "scope" = ? AND "id" = ?`,
      ).bind(scope, query.key).first<RawRow>()
      return { complete: true, rows: row ? [decodeEntityRow(table, row)] : [] }
    }

    if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1)) {
      throw new TypeError('Query limit must be a positive safe integer')
    }

    const binds: unknown[] = [scope]
    const clauses: string[] = ['"scope" = ?']
    if (query.after !== undefined) {
      clauses.push('"id" > ?')
      binds.push(query.after)
    }
    if (query.where && query.where.length > 0) {
      clauses.push(...compileWhereSQL(table, query.where, binds))
    }

    let sql = `SELECT * FROM ${quoteIdent(table.tableName)} WHERE ${clauses.join(' AND ')} ORDER BY "id" ASC`
    if (query.limit !== undefined) {
      sql += ' LIMIT ?'
      binds.push(query.limit + 1)
    }

    const res = await this.db.prepare(sql).bind(...binds).all<RawRow>()
    const rawRows = res.results ?? []
    const hasMore = query.limit !== undefined && rawRows.length > query.limit
    const pageRows = (hasMore ? rawRows.slice(0, query.limit) : rawRows).map(r => decodeEntityRow(table, r))
    return {
      complete: true,
      rows: pageRows,
      ...(hasMore ? { next: pageRows[pageRows.length - 1].id } : {}),
    }
  }

  async commitBatch(
    scope: string,
    transactions: readonly PendingTransaction[],
  ): Promise<readonly PushOutcome[]> {
    const outcomes: PushOutcome[] = []
    const batchSubstitutions = new Map<string, VersionToken | 'aborted'>()

    for (const tx of transactions) {
      const outcome = await this.commitOne(scope, tx, batchSubstitutions)
      outcomes.push(outcome)
      const rKey = receiptKey(tx.meta.origin, tx.meta.txId)
      if (outcome.status === 'accepted') {
        batchSubstitutions.set(rKey, { kind: 'rev', seq: outcome.seq })
      } else {
        batchSubstitutions.set(rKey, 'aborted')
      }
    }

    return outcomes
  }

  private async commitOne(
    scope: string,
    tx: PendingTransaction,
    batchSubstitutions: ReadonlyMap<string, VersionToken | 'aborted'>,
  ): Promise<PushOutcome> {
    const { origin, originSeq, txId } = tx.meta
    if (tx.meta.scope !== scope) {
      return {
        status: 'rejected',
        txId,
        reason: {
          kind: 'invalidEffect',
          effect: tx.effects[0] ?? { kind: 'delete', entity: '', id: '' },
          detail: `Scope mismatch: expected "${scope}", got "${tx.meta.scope}"`,
        },
      }
    }

    const computedDigest = computeTransactionDigest(tx.guards, tx.effects)

    for (let attempt = 0; attempt < this.maxCasRetries; attempt++) {
      // 1. Pre-read scope head, receipt, and replica auth state.
      const [stateRow, receiptRow, authRow] = await Promise.all([
        this.db.prepare(`SELECT "lastSeq", "minRetainedSeq" FROM "sync_state" WHERE "scope" = ?`)
          .bind(scope).first<RawRow>(),
        this.db.prepare(`SELECT "seq", "digest" FROM "sync_log" WHERE "scope" = ? AND "origin" = ? AND "txId" = ?`)
          .bind(scope, origin, txId).first<RawRow>(),
        this.db.prepare(`SELECT "state", "minRetainedOriginSeq" FROM "sync_auth" WHERE "scope" = ? AND "replica" = ?`)
          .bind(scope, origin).first<RawRow>(),
      ])

      // 2. Idempotency & txIdReuse check.
      if (receiptRow) {
        const storedDigest = normalizeBytes(receiptRow.digest)
        if (valuesEqual(storedDigest, computedDigest) && valuesEqual(tx.digest, computedDigest)) {
          return { status: 'accepted', txId, seq: Number(receiptRow.seq), deduplicated: true }
        }
        return { status: 'rejected', txId, reason: { kind: 'txIdReuse' } }
      }

      // 3. Replica revocation & retry horizon check.
      if (authRow) {
        if (authRow.state === 'revoked' || originSeq <= Number(authRow.minRetainedOriginSeq)) {
          return { status: 'rejected', txId, reason: { kind: 'resyncRequired' } }
        }
      }

      const hasStateRow = stateRow !== null
      const lastSeq = stateRow ? Number(stateRow.lastSeq) : 0
      const nextSeq = lastSeq + 1

      // 4. Load all referenced keys and any pending dependency receipts.
      const loaded = new Map<string, VersionedRecord | undefined>()
      const keysToLoad = new Set<string>()
      const pendingDeps = new Map<string, readonly [string, string]>()

      for (const guard of tx.guards) {
        if (this.compiled.entities[guard.entity]) keysToLoad.add(recordKey(guard.entity, guard.id))
        if (guard.kind === 'exists' && guard.version.kind === 'pending') {
          const depKey = receiptKey(guard.version.origin, guard.version.txId)
          if (!batchSubstitutions.has(depKey)) {
            pendingDeps.set(depKey, [guard.version.origin, guard.version.txId])
          }
        }
      }
      for (const effect of tx.effects) {
        if (this.compiled.entities[effect.entity]) keysToLoad.add(recordKey(effect.entity, effect.id))
      }

      const resolvedDeps = new Map<string, VersionToken>()
      await Promise.all([
        ...[...keysToLoad].map(async key => {
          const [entity, id] = splitRecordKey(key)
          const table = this.compiled.entities[entity]
          const row = await this.db.prepare(
            `SELECT * FROM ${quoteIdent(table.tableName)} WHERE "scope" = ? AND "id" = ?`,
          ).bind(scope, id).first<RawRow>()
          if (!row) {
            loaded.set(key, undefined)
          } else {
            const decoded = decodeEntityRow(table, row)
            loaded.set(key, { rev: decoded.rev, values: decoded.values })
          }
        }),
        ...[...pendingDeps.entries()].map(async ([depKey, [depOrigin, depTxId]]) => {
          const depRow = await this.db.prepare(
            `SELECT "seq" FROM "sync_log" WHERE "scope" = ? AND "origin" = ? AND "txId" = ?`,
          ).bind(scope, depOrigin, depTxId).first<RawRow>()
          if (depRow) resolvedDeps.set(depKey, { kind: 'rev', seq: Number(depRow.seq) })
        }),
      ])

      try {
        return await this.finishCommitAttempt(
          scope, tx, computedDigest, hasStateRow, lastSeq, nextSeq, loaded, batchSubstitutions, resolvedDeps,
        )
      } catch (err) {
        if (err instanceof CasRetrySignal) continue
        throw err
      }
    }

    return {
      status: 'rejected',
      txId,
      reason: {
        kind: 'preconditionFailed',
        guard: tx.guards[0] ?? { kind: 'absent', entity: '', id: '' },
        detail: `Exceeded max CAS retries (${this.maxCasRetries}) under concurrent writes`,
      },
    }
  }

  private async finishCommitAttempt(
    scope: string,
    tx: PendingTransaction,
    computedDigest: Uint8Array,
    hasStateRow: boolean,
    lastSeq: number,
    nextSeq: number,
    loaded: Map<string, VersionedRecord | undefined>,
    batchSubstitutions: ReadonlyMap<string, VersionToken | 'aborted'>,
    resolvedDeps: ReadonlyMap<string, VersionToken>,
  ): Promise<PushOutcome> {
    const { origin, originSeq, txId } = tx.meta

    // 5. Evaluate guards.
    const entities = this.schema[schemaInfo].entities
    for (const guard of tx.guards) {
      if (!Object.hasOwn(entities, guard.entity)) {
        return {
          status: 'rejected',
          txId,
          reason: { kind: 'preconditionFailed', guard, detail: `Unknown entity "${guard.entity}"` },
        }
      }
      const current = loaded.get(recordKey(guard.entity, guard.id))
      if (guard.kind === 'absent') {
        if (current !== undefined) {
          return {
            status: 'rejected',
            txId,
            reason: { kind: 'preconditionFailed', guard, detail: `Expected ${guard.entity}(${guard.id}) to be absent` },
          }
        }
        continue
      }
      if (guard.kind === 'fieldEquals') {
        if (!Object.hasOwn(entities[guard.entity], guard.arrow)) {
          return {
            status: 'rejected',
            txId,
            reason: { kind: 'preconditionFailed', guard, detail: `Unknown arrow "${guard.entity}.${guard.arrow}"` },
          }
        }
        if (current === undefined || !valuesEqual(current.values[guard.arrow], guard.value)) {
          return {
            status: 'rejected',
            txId,
            reason: { kind: 'preconditionFailed', guard, detail: `Field ${guard.entity}(${guard.id}).${guard.arrow} did not match` },
          }
        }
        continue
      }
      // guard.kind === 'exists'
      let expected: VersionToken = guard.version
      if (expected.kind === 'pending') {
        const depKey = receiptKey(expected.origin, expected.txId)
        const fromBatch = batchSubstitutions.get(depKey)
        if (fromBatch === 'aborted') {
          return {
            status: 'rejected',
            txId,
            reason: { kind: 'preconditionFailed', guard, detail: `Dependency transaction ${expected.txId} was aborted` },
          }
        }
        const resolved = fromBatch ?? resolvedDeps.get(depKey)
        if (!resolved) {
          return {
            status: 'rejected',
            txId,
            reason: { kind: 'preconditionFailed', guard, detail: `Unresolved tentative dependency ${expected.txId}` },
          }
        }
        expected = resolved
      }
      if (current === undefined || expected.kind !== 'rev' || current.rev !== expected.seq) {
        return {
          status: 'rejected',
          txId,
          reason: {
            kind: 'preconditionFailed',
            guard,
            detail: `Version mismatch on ${guard.entity}(${guard.id})`,
          },
        }
      }
    }

    // 6. Simulate ordered effects on a working copy of loaded keys to compute net changes.
    const working = new Map<string, VersionedRecord | undefined>()
    for (const [k, v] of loaded) {
      working.set(k, v ? { rev: v.rev, values: cloneRecord(v.values) } : undefined)
    }
    const touched = new Set<string>()

    for (const effect of tx.effects) {
      if (!Object.hasOwn(entities, effect.entity)) {
        return {
          status: 'rejected',
          txId,
          reason: { kind: 'invalidEffect', effect, detail: `Unknown entity "${effect.entity}"` },
        }
      }
      if (!effect.id) {
        return {
          status: 'rejected',
          txId,
          reason: { kind: 'invalidEffect', effect, detail: 'Record id must be non-empty' },
        }
      }
      const key = recordKey(effect.entity, effect.id)
      const current = working.get(key)

      if (effect.kind === 'insert') {
        if (current !== undefined) {
          return {
            status: 'rejected',
            txId,
            reason: { kind: 'invalidEffect', effect, detail: `Record ${effect.entity}(${effect.id}) already exists` },
          }
        }
        const err = validateRecord(this.schema, effect.entity, effect.values)
        if (err !== undefined) {
          return { status: 'rejected', txId, reason: { kind: 'invalidEffect', effect, detail: err } }
        }
        working.set(key, { rev: nextSeq, values: cloneRecord(effect.values) })
        touched.add(key)
      } else if (effect.kind === 'patch') {
        if (current === undefined) {
          return {
            status: 'rejected',
            txId,
            reason: { kind: 'invalidEffect', effect, detail: `Cannot patch absent record ${effect.entity}(${effect.id})` },
          }
        }
        const patchKeys = Object.keys(effect.values)
        if (patchKeys.length === 0) {
          return {
            status: 'rejected',
            txId,
            reason: { kind: 'invalidEffect', effect, detail: 'Patch must modify at least one arrow' },
          }
        }
        const arrows = entities[effect.entity]
        const merged: Record<string, Value> = { ...cloneRecord(current.values) }
        for (const arrow of patchKeys) {
          if (!Object.hasOwn(arrows, arrow) || !isValidArrowValue(arrows[arrow], effect.values[arrow])) {
            return {
              status: 'rejected',
              txId,
              reason: { kind: 'invalidEffect', effect, detail: `Invalid patch field "${effect.entity}.${arrow}"` },
            }
          }
          merged[arrow] = cloneValue(effect.values[arrow])
        }
        working.set(key, { rev: nextSeq, values: merged })
        touched.add(key)
      } else {
        // delete
        if (current !== undefined) {
          working.set(key, undefined)
          touched.add(key)
        }
      }
    }

    const changes: MaterializedChange[] = []
    for (const key of touched) {
      const [entity, id] = splitRecordKey(key)
      const before = loaded.get(key)
      const after = working.get(key)
      if (before === undefined && after !== undefined) {
        changes.push({ entity, id, kind: 'insert', after: after.values })
      } else if (before !== undefined && after !== undefined) {
        if (!recordValuesEqual(before.values, after.values)) {
          changes.push({ entity, id, kind: 'update', before: before.values, after: after.values })
        }
      } else if (before !== undefined && after === undefined) {
        changes.push({ entity, id, kind: 'delete', before: before.values })
      }
    }

    // 7. Build one atomic D1 batch: scope CAS fence + sync_log + app_* writes + sync_change + SQL checks.
    const statements: D1PreparedStatementLike[] = []
    if (!hasStateRow) {
      statements.push(
        this.db.prepare(`INSERT INTO "sync_state" ("scope", "lastSeq", "minRetainedSeq") VALUES (?, ?, 0)`)
          .bind(scope, nextSeq),
      )
    } else {
      statements.push(
        this.db.prepare(`INSERT INTO "__sync_check__" ("ok") SELECT 0 FROM "sync_state" WHERE "scope" = ? AND "lastSeq" <> ?`)
          .bind(scope, lastSeq),
      )
      statements.push(
        this.db.prepare(`UPDATE "sync_state" SET "lastSeq" = ? WHERE "scope" = ?`)
          .bind(nextSeq, scope),
      )
    }

    statements.push(
      this.db.prepare(
        `INSERT INTO "sync_log" ("scope", "seq", "origin", "originSeq", "txId", "digest") VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(scope, nextSeq, origin, originSeq, txId, computedDigest),
    )

    for (let position = 0; position < changes.length; position++) {
      const change = changes[position]
      const table = this.compiled.entities[change.entity]
      if (change.kind === 'insert') {
        const cols = ['scope', 'id', table.revColumn, ...table.arrows.map(a => a.column)]
        const placeholders = cols.map(() => '?').join(', ')
        const binds: unknown[] = [
          scope,
          change.id,
          nextSeq,
          ...table.arrows.map(a => toSQLValue(a.type, change.after[a.arrow])),
        ]
        statements.push(
          this.db.prepare(
            `INSERT INTO ${quoteIdent(table.tableName)} (${cols.map(quoteIdent).join(', ')}) VALUES (${placeholders})`,
          ).bind(...binds),
        )
      } else if (change.kind === 'update') {
        const sets = [`${quoteIdent(table.revColumn)} = ?`, ...table.arrows.map(a => `${quoteIdent(a.column)} = ?`)]
        const binds: unknown[] = [
          nextSeq,
          ...table.arrows.map(a => toSQLValue(a.type, change.after[a.arrow])),
          scope,
          change.id,
        ]
        statements.push(
          this.db.prepare(
            `UPDATE ${quoteIdent(table.tableName)} SET ${sets.join(', ')} WHERE "scope" = ? AND "id" = ?`,
          ).bind(...binds),
        )
      } else {
        statements.push(
          this.db.prepare(`DELETE FROM ${quoteIdent(table.tableName)} WHERE "scope" = ? AND "id" = ?`)
            .bind(scope, change.id),
        )
      }

      const beforeBlob = change.kind === 'insert' ? null : encodePayload(change.before)
      const afterBlob = change.kind === 'delete' ? null : encodePayload(change.after)
      statements.push(
        this.db.prepare(
          `INSERT INTO "sync_change" ("scope", "seq", "position", "entity", "id", "kind", "beforePayload", "afterPayload") ` +
          `VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(scope, nextSeq, position, change.entity, change.id, change.kind, beforeBlob, afterBlob),
      )
    }

    for (const check of this.compiled.checks) {
      statements.push(this.db.prepare(check.sql).bind(scope))
    }

    try {
      await this.db.batch(statements)
      return { status: 'accepted', txId, seq: nextSeq }
    } catch (error) {
      // Distinguish a concurrent CAS conflict (retryable) from a schema/FK invariant violation.
      const afterState = await this.db.prepare(`SELECT "lastSeq" FROM "sync_state" WHERE "scope" = ?`)
        .bind(scope).first<RawRow>()
      const nowSeq = afterState ? Number(afterState.lastSeq) : 0
      if (nowSeq !== lastSeq || (!hasStateRow && afterState !== null)) {
        // Signal caller to retry CAS cleanly by throwing a dedicated internal marker?
        // Actually we can retry right here cleanly - handled in commitOne!
        throw new CasRetrySignal()
      }
      const message = error instanceof Error ? error.message : String(error)
      return {
        status: 'rejected',
        txId,
        reason: {
          kind: 'invariantViolation',
          violations: [{ kind: 'invalidRecord', entity: changes[0]?.entity ?? '', id: changes[0]?.id ?? '', detail: message }],
        },
      }
    }
  }

  async pullDeltas(scope: string, streams: readonly Stream[], afterSeq: number): Promise<PullResult> {
    for (const stream of streams) validateStream(this.schema, stream)
    const state = await this.getScopeState(scope)
    if (afterSeq < state.minRetainedSeq) return { resyncRequired: true }

    const res = await this.db.prepare(
      `SELECT "seq", "entity", "id", "kind", "beforePayload", "afterPayload" ` +
      `FROM "sync_change" WHERE "scope" = ? AND "seq" > ? AND "seq" <= ? ` +
      `ORDER BY "seq" ASC, "position" ASC`,
    ).bind(scope, afterSeq, state.lastSeq).all<RawRow>()

    const streamDeltas: TaggedStreamEvent[] = []
    for (const row of res.results ?? []) {
      const seq = Number(row.seq)
      const entity = String(row.entity)
      const id = String(row.id)
      const before = row.beforePayload == null ? undefined : decodePayload<RecordData>(row.beforePayload)
      const after = row.afterPayload == null ? undefined : decodePayload<RecordData>(row.afterPayload)
      for (const stream of streams) {
        const event = streamTransition(stream, entity, id, before, after, seq)
        if (event !== undefined) streamDeltas.push({ streamId: stream.id, event })
      }
    }

    return { resyncRequired: false, throughSeq: state.lastSeq, streamDeltas }
  }

  async snapshotPage(
    scope: string,
    stream: Stream,
    options: SnapshotPageOptions = {},
  ): Promise<SnapshotPage> {
    validateStream(this.schema, stream)
    const table = this.compiled.entities[stream.entity]
    const limit = options.limit ?? this.defaultPageSize
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError('Snapshot page limit must be a positive safe integer')
    }

    const binds: unknown[] = [scope]
    const clauses: string[] = ['"scope" = ?']
    if (options.after !== undefined) {
      clauses.push('"id" > ?')
      binds.push(options.after)
    }
    if (stream.coverageMode === 'point') {
      clauses.push('"id" = ?')
      binds.push(stream.key)
    } else if (stream.coverageMode === 'predicate' && stream.where.length > 0) {
      clauses.push(...compileWhereSQL(table, stream.where, binds))
    }

    const sql =
      `SELECT * FROM ${quoteIdent(table.tableName)} WHERE ${clauses.join(' AND ')} ` +
      `ORDER BY "id" ASC LIMIT ?`
    binds.push(limit + 1)

    const [stateRes, rowsRes] = await this.db.batch<RawRow>([
      this.db.prepare(`SELECT "lastSeq" FROM "sync_state" WHERE "scope" = ?`).bind(scope),
      this.db.prepare(sql).bind(...binds),
    ])

    const stateRow = stateRes.results?.[0]
    const snapshotSeq = stateRow ? Number(stateRow.lastSeq) : 0
    const rawRows = rowsRes.results ?? []
    const hasMore = rawRows.length > limit
    const pageRows: SnapshotRecord[] = (hasMore ? rawRows.slice(0, limit) : rawRows)
      .map(raw => decodeEntityRow(table, raw))
      .filter(row => matchesStream(stream, row.entity, row.id, row.values))
      .map(row => ({ entity: row.entity, id: row.id, rev: row.rev, values: row.values }))

    return {
      snapshotSeq,
      rows: pageRows,
      ...(hasMore ? { next: pageRows[pageRows.length - 1].id } : {}),
    }
  }

  async compact(
    scope: string,
    throughSeq: number,
    pruneOriginHorizons?: ReadonlyMap<string, number>,
  ): Promise<void> {
    const state = await this.getScopeState(scope)
    if (throughSeq < state.minRetainedSeq || throughSeq > state.lastSeq) {
      throw new RangeError(`Compaction horizon ${throughSeq} out of bounds [${state.minRetainedSeq}, ${state.lastSeq}]`)
    }

    const statements: D1PreparedStatementLike[] = [
      this.db.prepare(
        `INSERT INTO "sync_state" ("scope", "lastSeq", "minRetainedSeq") VALUES (?, 0, ?) ` +
        `ON CONFLICT("scope") DO UPDATE SET "minRetainedSeq" = excluded."minRetainedSeq"`,
      ).bind(scope, throughSeq),
      this.db.prepare(`DELETE FROM "sync_change" WHERE "scope" = ? AND "seq" <= ?`)
        .bind(scope, throughSeq),
    ]

    if (pruneOriginHorizons) {
      for (const [origin, originHorizon] of pruneOriginHorizons) {
        statements.push(
          this.db.prepare(
            `UPDATE "sync_auth" SET "minRetainedOriginSeq" = MAX("minRetainedOriginSeq", ?) ` +
            `WHERE "scope" = ? AND "replica" = ?`,
          ).bind(originHorizon, scope, origin),
        )
        // Only prune sync_log rows whose child sync_change rows were already compacted (`seq <= throughSeq`).
        statements.push(
          this.db.prepare(
            `DELETE FROM "sync_log" WHERE "scope" = ? AND "origin" = ? AND "originSeq" <= ? AND "seq" <= ?`,
          ).bind(scope, origin, originHorizon, throughSeq),
        )
      }
    }

    await this.db.batch(statements)
  }

  driver(scope: string, options: { readonly origin?: string } = {}): DatabaseDriver {
    const origin = options.origin ?? 'remote'
    let originSeq = 0

    return {
      query: q => this.query(scope, q),
      write: async (operations, writeOptions) => {
        const txId = writeOptions?.txId ?? globalThis.crypto.randomUUID()
        const lowered = await this.lowerDirectWrite(scope, operations)
        if (!lowered.ok) return { ok: false, txId, reason: lowered.reason }

        originSeq += 1
        const tx = createPendingTransaction({
          meta: { scope, origin, originSeq, txId },
          guards: lowered.guards,
          effects: lowered.effects,
        })
        const [outcome] = await this.commitBatch(scope, [tx])
        if (outcome.status === 'rejected') return { ok: false, txId, reason: outcome.reason }
        return { ok: true, txId, seq: outcome.seq, guards: tx.guards, effects: tx.effects }
      },
    }
  }

  private async lowerDirectWrite(
    scope: string,
    operations: readonly WriteOperation[],
  ): Promise<
    | { readonly ok: true, readonly guards: Guard[], readonly effects: Effect[] }
    | { readonly ok: false, readonly reason: RejectionReason }
  > {
    const guards: Guard[] = []
    const effects: Effect[] = []
    const insertedInBatch = new Set<string>()

    for (const op of operations) {
      if (op.kind === 'insert') {
        if (op.guard === 'absent') guards.push({ kind: 'absent', entity: op.entity, id: op.id })
        effects.push({ kind: 'insert', entity: op.entity, id: op.id, values: op.values })
        insertedInBatch.add(recordKey(op.entity, op.id))
        continue
      }

      let targetRows: readonly Row[]
      if (op.target.kind === 'id') {
        const key = recordKey(op.entity, op.target.key)
        if (insertedInBatch.has(key)) {
          targetRows = [{ entity: op.entity, id: op.target.key, rev: 0, values: {} }]
        } else {
          const hit = await this.query(scope, { kind: 'get', entity: op.entity, key: op.target.key })
          if (hit.rows.length === 0) {
            if (op.guard === 'row') {
              return {
                ok: false,
                reason: {
                  kind: 'preconditionFailed',
                  guard: { kind: 'exists', entity: op.entity, id: op.target.key, version: { kind: 'rev', seq: 0 } },
                  detail: `Record ${op.entity}(${op.target.key}) is absent`,
                },
              }
            }
            targetRows = [{ entity: op.entity, id: op.target.key, rev: 0, values: {} }]
          } else {
            targetRows = hit.rows
          }
        }
      } else {
        const q: Query = op.target.kind === 'all'
          ? { kind: 'select', entity: op.entity }
          : { kind: 'select', entity: op.entity, where: op.target.where }
        targetRows = (await this.query(scope, q)).rows
      }

      for (const row of targetRows) {
        const inBatch = insertedInBatch.has(recordKey(op.entity, row.id))
        if (!inBatch && op.guard === 'row' && row.rev > 0) {
          guards.push({ kind: 'exists', entity: op.entity, id: row.id, version: { kind: 'rev', seq: row.rev } })
        }
        if (op.kind === 'update') {
          const cleanPatch = Object.fromEntries(
            Object.entries(op.values).filter(([, value]) => value !== undefined),
          )
          if (!inBatch && op.guard === 'field' && row.rev > 0) {
            for (const arrow of Object.keys(cleanPatch)) {
              guards.push({ kind: 'fieldEquals', entity: op.entity, id: row.id, arrow, value: row.values[arrow] })
            }
          }
          effects.push({ kind: 'patch', entity: op.entity, id: row.id, values: cleanPatch })
        } else {
          effects.push({ kind: 'delete', entity: op.entity, id: row.id })
        }
      }
    }

    return { ok: true, guards, effects }
  }
}

class CasRetrySignal extends Error { }
