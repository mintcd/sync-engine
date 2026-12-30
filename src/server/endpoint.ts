import type { PendingTransaction, PushOutcome } from '../core/mutation.ts'
import type { Query, QueryResult, Stream } from '../core/query.ts'
import { decodePayload, encodePayload } from '../storage/codec.ts'
import type { PullResult, RemoteStorageAdapter, SnapshotPage } from '../storage/types.ts'

/** MIME type used by the versioned binary sync RPC protocol. */
export const SYNC_CONTENT_TYPE = 'application/vnd.sync-engine+bin'

/** Default maximum incoming HTTP request body size (1 MiB). */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024

/** Wire operation decoded from a `POST /sync` request and passed to {@link AuthorizeFn}. */
export type SyncOperation =
  | { readonly kind: 'query', readonly scope: string, readonly query: Query }
  | { readonly kind: 'push', readonly scope: string, readonly transactions: readonly PendingTransaction[] }
  | { readonly kind: 'pull', readonly scope: string, readonly streams: readonly Stream[], readonly afterSeq: number }
  | {
      readonly kind: 'snapshot'
      readonly scope: string
      readonly stream: Stream
      readonly after?: string
      readonly limit?: number
    }

/** Wire response encoded back to the client on HTTP 200. */
export type SyncResponse =
  | { readonly kind: 'query', readonly result: QueryResult }
  | { readonly kind: 'push', readonly outcomes: readonly PushOutcome[] }
  | { readonly kind: 'pull', readonly result: PullResult }
  | { readonly kind: 'snapshot', readonly page: SnapshotPage }

/**
 * Application-supplied authorization callback checked on every incoming sync request.
 *
 * Fail-closed: **only an explicit `true` return value** permits the operation to reach storage.
 * Inspect request headers for verified credentials and validate `operation.scope`, every
 * transaction in a push batch, and the full scope of any query, pull, or snapshot request.
 */
export type AuthorizeFn<Env = unknown> = (
  request: Request,
  operation: SyncOperation,
  env: Env,
) => boolean | Promise<boolean>

/** Options for {@link handleSyncRequest}. */
export type SyncEndpointOptions = {
  /** Expected URL pathname (defaults to `'/sync'`; pass `null` to skip path matching, e.g. in framework routes). */
  readonly path?: string | null
  /** Maximum request body size in bytes (defaults to 1 MiB). */
  readonly maxBodyBytes?: number
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate the top-level structural shape of a decoded {@link SyncOperation}. */
export function validateSyncOperation(raw: unknown): SyncOperation {
  if (!isRecord(raw) || !isNonEmptyString(raw.scope) || typeof raw.kind !== 'string') {
    throw new TypeError('Malformed sync operation: expected object with kind and non-empty scope')
  }
  switch (raw.kind) {
    case 'query':
      if (!isRecord(raw.query) || (raw.query.kind !== 'get' && raw.query.kind !== 'select')) {
        throw new TypeError('Malformed query operation')
      }
      return raw as unknown as SyncOperation
    case 'push':
      if (!Array.isArray(raw.transactions)) {
        throw new TypeError('Malformed push operation: expected transactions array')
      }
      for (const tx of raw.transactions) {
        if (
          !isRecord(tx) || !isRecord(tx.meta) ||
          !isNonEmptyString(tx.meta.scope) || !isNonEmptyString(tx.meta.origin) ||
          !isNonEmptyString(tx.meta.txId) || !Number.isSafeInteger(tx.meta.originSeq) ||
          (tx.meta.originSeq as number) < 1 ||
          !Array.isArray(tx.guards) || !Array.isArray(tx.effects) ||
          !(tx.digest instanceof Uint8Array)
        ) {
          throw new TypeError('Malformed pending transaction in push batch')
        }
      }
      return raw as unknown as SyncOperation
    case 'pull':
      if (
        !Array.isArray(raw.streams) ||
        typeof raw.afterSeq !== 'number' ||
        !Number.isSafeInteger(raw.afterSeq) ||
        raw.afterSeq < 0
      ) {
        throw new TypeError('Malformed pull operation')
      }
      return raw as unknown as SyncOperation
    case 'snapshot':
      if (!isRecord(raw.stream) || !isNonEmptyString(raw.stream.id)) {
        throw new TypeError('Malformed snapshot operation')
      }
      if (raw.after !== undefined && typeof raw.after !== 'string') {
        throw new TypeError('Malformed snapshot after cursor')
      }
      if (raw.limit !== undefined && (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit) || raw.limit < 1)) {
        throw new TypeError('Malformed snapshot limit')
      }
      return raw as unknown as SyncOperation
    default:
      throw new TypeError(`Unsupported sync operation kind "${raw.kind}"`)
  }
}

function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array | 'tooLarge'> {
  const declared = request.headers.get('content-length')
  if (declared !== null) {
    const len = Number(declared)
    if (Number.isFinite(len) && len > maxBytes) return 'tooLarge'
  }
  const buffer = await request.arrayBuffer()
  if (buffer.byteLength > maxBytes) return 'tooLarge'
  return new Uint8Array(buffer)
}

/**
 * Framework-agnostic Web Fetch handler (`Request` → `Response`) serving sync RPC operations
 * against any {@link RemoteStorageAdapter} (such as {@link D1RemoteStorage}).
 */
export async function handleSyncRequest<Env = unknown>(
  request: Request,
  storage: RemoteStorageAdapter,
  authorize: AuthorizeFn<Env>,
  env: Env,
  options: SyncEndpointOptions = {},
): Promise<Response> {
  const expectedPath = options.path === undefined ? '/sync' : options.path
  if (expectedPath !== null) {
    const url = new URL(request.url)
    if (url.pathname !== expectedPath) return errorResponse(404, 'Not found')
  }
  if (request.method !== 'POST') {
    return errorResponse(405, 'Method not allowed')
  }

  const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const rawBody = await readBoundedBody(request, maxBytes)
  if (rawBody === 'tooLarge') {
    return errorResponse(413, `Request body exceeds limit of ${maxBytes} bytes`)
  }

  let operation: SyncOperation
  try {
    operation = validateSyncOperation(decodePayload(rawBody))
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid request payload'
    return errorResponse(400, msg)
  }

  let allowed = false
  try {
    allowed = (await authorize(request, operation, env)) === true
  } catch {
    allowed = false
  }
  if (!allowed) {
    return errorResponse(403, 'Forbidden')
  }

  try {
    let response: SyncResponse
    switch (operation.kind) {
      case 'query':
        response = { kind: 'query', result: await storage.query(operation.scope, operation.query) }
        break
      case 'push':
        response = { kind: 'push', outcomes: await storage.commitBatch(operation.scope, operation.transactions) }
        break
      case 'pull':
        response = { kind: 'pull', result: await storage.pullDeltas(operation.scope, operation.streams, operation.afterSeq) }
        break
      case 'snapshot':
        response = {
          kind: 'snapshot',
          page: await storage.snapshotPage(operation.scope, operation.stream, {
            after: operation.after,
            limit: operation.limit,
          }),
        }
        break
    }

    const encoded = encodePayload(response)
    return new Response(encoded as BodyInit, {
      status: 200,
      headers: { 'content-type': SYNC_CONTENT_TYPE },
    })
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) {
      return errorResponse(400, err.message)
    }
    const msg = err instanceof Error ? err.message : 'Internal server error'
    return errorResponse(500, msg)
  }
}
