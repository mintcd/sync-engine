import { schemaInfo, type Definition, type Schema } from './schema.ts'
import type { ReplicaMode } from './storage-schema.ts'

/**
 * Supported server/client framework targets for code generation and default endpoint paths.
 *
 * - `cloudflare-worker`: standalone Worker (`worker.ts`, `/sync`, `sync-sw.ts`).
 * - `vinext`: App Router on Cloudflare Workers (`app/api/sync/route.ts`, `/api/sync`, `app/sync-sw.ts`).
 */
export type FrameworkTarget = 'cloudflare-worker' | 'vinext'

export const syncConfigBrand: unique symbol = Symbol.for('@mintcd/sync-engine/syncConfig') as never

/** Pure, runtime-agnostic configuration options shared by the CLI, Service Worker, and browser apps. */
export type SyncConfigOptions<S extends Definition = Definition> = {
  /** Categorical schema declared with `defineSchema(...)`. */
  readonly schema: Schema<S>
  /** Target application framework (defaults to `'cloudflare-worker'`). */
  readonly framework?: FrameworkTarget
  /** Cloudflare D1 binding name (defaults to `'DB'`). */
  readonly binding?: string
  /** URL pathname matched by standalone Workers (defaults to `'/sync'`). */
  readonly path?: string
  /** Remote sync URL called by browser clients and the Service Worker (defaults to `'/api/sync'` for `vinext`, else `path`). */
  readonly endpoint?: string
  /** Base IndexedDB database name (defaults to `'sync-engine'`). */
  readonly dbName?: string
  /** Local replica coverage mode (defaults to `'partial'`). */
  readonly replica?: ReplicaMode
  /** Authorize module path or specifier imported by generated server endpoints (defaults to `'./authorize.ts'`). */
  readonly authorizeModule?: string
  /** Optional custom headers module imported by the generated Service Worker. */
  readonly headersModule?: string
  /** Output path for `sync-engine init` SQL migration (defaults to `'initial.sql'`). */
  readonly sqlOut?: string
  /** Output path for `sync-engine init` server endpoint. */
  readonly endpointOut?: string
  /** Output path for `sync-engine init` Service Worker. */
  readonly swOut?: string
  /** Output path for `sync-engine init` typed React/vinext client hooks (defaults to `'lib/sync.ts'` for `vinext`). */
  readonly clientOut?: string
  /** Maximum HTTP request body size in bytes (defaults to 1 MiB). */
  readonly maxBodyBytes?: number
  /** Snapshot page size used during bootstrap and compaction fallback (defaults to `100`). */
  readonly snapshotPageSize?: number
}

/** Frozen, validated sync configuration returned by {@link defineSyncConfig}. */
export type SyncConfig<S extends Definition = Definition> = SyncConfigOptions<S> & {
  readonly [syncConfigBrand]: true
  readonly framework: FrameworkTarget
  readonly binding: string
  readonly path: string
  readonly endpoint: string
  readonly dbName: string
  readonly replica: ReplicaMode
  readonly authorizeModule: string
}

const VALID_FRAMEWORKS: readonly FrameworkTarget[] = ['cloudflare-worker', 'vinext']
const VALID_REPLICAS: readonly ReplicaMode[] = ['complete', 'partial']

/** Runtime type guard for objects created with {@link defineSyncConfig}. */
export function isSyncConfig(value: unknown): value is SyncConfig {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[syncConfigBrand] === true
}

/**
 * Declare a single pure sync configuration in `sync.config.ts` consumed by:
 * - the Node.js CLI (`validate`, `init`, `generate`),
 * - browser presets (`createBrowserSyncEngine`), and
 * - `vinext` / React client components (`useSyncEngine`).
 */
export function defineSyncConfig<S extends Definition>(
  options: SyncConfigOptions<S>,
): SyncConfig<S> {
  if (!options?.schema || typeof (options.schema as Record<symbol, unknown>)[schemaInfo] !== 'object') {
    throw new TypeError('defineSyncConfig requires a schema created with defineSchema()')
  }
  const framework: FrameworkTarget = options.framework ?? 'cloudflare-worker'
  if (!(VALID_FRAMEWORKS as readonly string[]).includes(framework)) {
    throw new TypeError(`Invalid framework "${String(framework)}"`)
  }
  const replica: ReplicaMode = options.replica ?? 'partial'
  if (!(VALID_REPLICAS as readonly string[]).includes(replica)) {
    throw new TypeError(`Invalid replica mode "${String(replica)}"`)
  }
  const binding = options.binding ?? 'DB'
  const path = options.path ?? '/sync'
  const endpoint = options.endpoint ?? (framework === 'vinext' ? '/api/sync' : path)
  const dbName = options.dbName ?? 'sync-engine'
  const authorizeModule = options.authorizeModule ?? './authorize.ts'

  if (!binding) throw new TypeError('D1 binding name must be non-empty')
  if (!dbName) throw new TypeError('IndexedDB dbName must be non-empty')
  if (!endpoint) throw new TypeError('Sync endpoint URL must be non-empty')
  if (options.maxBodyBytes !== undefined && (!Number.isSafeInteger(options.maxBodyBytes) || options.maxBodyBytes < 1)) {
    throw new TypeError('maxBodyBytes must be a positive safe integer')
  }
  if (options.snapshotPageSize !== undefined && (!Number.isSafeInteger(options.snapshotPageSize) || options.snapshotPageSize < 1)) {
    throw new TypeError('snapshotPageSize must be a positive safe integer')
  }

  return Object.freeze({
    ...options,
    [syncConfigBrand]: true as const,
    framework,
    binding,
    path,
    endpoint,
    dbName,
    replica,
    authorizeModule,
  })
}
