import type { PendingTransaction, PushOutcome } from '../core/mutation.ts'
import type { Query, QueryResult, Stream } from '../core/query.ts'
import { decodePayload, encodePayload } from '../storage/codec.ts'
import type { PullResult, RemoteStorageAdapter, SnapshotPage, SnapshotPageOptions } from '../storage/types.ts'
import { SYNC_CONTENT_TYPE, type SyncOperation, type SyncResponse } from '../server/endpoint.ts'

export * from './browser.ts'

/** Minimal Fetch function signature (compatible with browser `fetch`, Service Workers, and Miniflare). */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * Abstract client-to-remote sync transport consumed by `SyncEngine`.
 *
 * Implemented over HTTP by {@link HttpSyncClient} and directly in-process by {@link DirectSyncTransport}
 * (useful for unit tests and server-side simulations without HTTP overhead).
 */
export type SyncTransport = {
  query(scope: string, query: Query): Promise<QueryResult>
  push(scope: string, transactions: readonly PendingTransaction[]): Promise<readonly PushOutcome[]>
  pull(scope: string, streams: readonly Stream[], afterSeq: number): Promise<PullResult>
  snapshot(scope: string, stream: Stream, options?: SnapshotPageOptions): Promise<SnapshotPage>
}

/** Configuration options for {@link HttpSyncClient}. */
export type HttpSyncClientOptions = {
  /** Custom `fetch` implementation (defaults to `globalThis.fetch`). */
  readonly fetch?: FetchLike
  /** Fetch credentials mode for cookie-based auth (defaults to `'same-origin'`). */
  readonly credentials?: RequestCredentials
  /** Per-request headers provider (for example, attaching a current `Authorization: Bearer ...` token). */
  readonly headers?: () => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>
}

/** Error raised by {@link HttpSyncClient} when the remote sync endpoint returns a non-2xx HTTP status. */
export class SyncHttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(`Sync HTTP ${status}: ${message}`)
    this.name = 'SyncHttpError'
    this.status = status
  }
}

/**
 * HTTP client implementing {@link SyncTransport} over the binary `POST /sync` protocol.
 * Framework-agnostic: runs in browsers, Service Workers, Cloudflare Workers, and Node.js.
 */
export class HttpSyncClient implements SyncTransport {
  private readonly url: string
  private readonly fetchImpl: FetchLike
  private readonly credentials: RequestCredentials
  private readonly getHeaders?: HttpSyncClientOptions['headers']

  constructor(url: string, options: HttpSyncClientOptions = {}) {
    this.url = url
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.credentials = options.credentials ?? 'same-origin'
    this.getHeaders = options.headers
  }

  private async send<K extends SyncResponse['kind']>(
    operation: SyncOperation,
    expectedKind: K,
  ): Promise<Extract<SyncResponse, { readonly kind: K }>> {
    const extraHeaders = this.getHeaders ? await this.getHeaders() : {}
    const body = encodePayload(operation)
    const response = await this.fetchImpl(this.url, {
      method: 'POST',
      credentials: this.credentials,
      headers: {
        ...extraHeaders,
        'content-type': SYNC_CONTENT_TYPE,
      },
      body: body as BodyInit,
    })

    if (!response.ok) {
      let detail = response.statusText || 'Request failed'
      try {
        const text = await response.text()
        if (text) {
          try {
            const parsed = JSON.parse(text) as { error?: unknown }
            detail = typeof parsed.error === 'string' ? parsed.error : text
          } catch {
            detail = text
          }
        }
      } catch { /* ignore body read error */ }
      throw new SyncHttpError(response.status, detail)
    }

    const bytes = new Uint8Array(await response.arrayBuffer())
    const decoded = decodePayload<SyncResponse>(bytes)
    if (!decoded || decoded.kind !== expectedKind) {
      throw new TypeError(`Unexpected sync response kind: expected "${expectedKind}", got "${String((decoded as { kind?: unknown })?.kind)}"`)
    }
    return decoded as Extract<SyncResponse, { readonly kind: K }>
  }

  async query(scope: string, query: Query): Promise<QueryResult> {
    const res = await this.send({ kind: 'query', scope, query }, 'query')
    return res.result
  }

  async push(scope: string, transactions: readonly PendingTransaction[]): Promise<readonly PushOutcome[]> {
    const res = await this.send({ kind: 'push', scope, transactions }, 'push')
    return res.outcomes
  }

  async pull(scope: string, streams: readonly Stream[], afterSeq: number): Promise<PullResult> {
    const res = await this.send({ kind: 'pull', scope, streams, afterSeq }, 'pull')
    return res.result
  }

  async snapshot(scope: string, stream: Stream, options?: SnapshotPageOptions): Promise<SnapshotPage> {
    const res = await this.send({
      kind: 'snapshot',
      scope,
      stream,
      ...(options?.after !== undefined ? { after: options.after } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    }, 'snapshot')
    return res.page
  }
}

/** In-process {@link SyncTransport} wrapping any {@link RemoteStorageAdapter} directly without HTTP. */
export class DirectSyncTransport implements SyncTransport {
  private readonly remote: RemoteStorageAdapter

  constructor(remote: RemoteStorageAdapter) {
    this.remote = remote
  }

  query(scope: string, query: Query): Promise<QueryResult> {
    return this.remote.query(scope, query)
  }

  push(scope: string, transactions: readonly PendingTransaction[]): Promise<readonly PushOutcome[]> {
    return this.remote.commitBatch(scope, transactions)
  }

  pull(scope: string, streams: readonly Stream[], afterSeq: number): Promise<PullResult> {
    return this.remote.pullDeltas(scope, streams, afterSeq)
  }

  snapshot(scope: string, stream: Stream, options?: SnapshotPageOptions): Promise<SnapshotPage> {
    return this.remote.snapshotPage(scope, stream, options)
  }
}
