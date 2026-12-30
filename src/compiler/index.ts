import { schemaInfo, type Path, type Schema } from '../core/schema.ts'
import type { FrameworkTarget } from '../core/config.ts'
import type { ReplicaMode } from '../core/storage-schema.ts'
import { compileD1, type D1Plan } from '../storage/d1/compiler.ts'

export { compileD1, type D1Plan, type FrameworkTarget }

/** Configuration options for {@link generateEndpoint}. */
export type GenerateEndpointOptions = {
  /** Cloudflare D1 binding name declared in `wrangler.jsonc` / `wrangler.toml` (defaults to `'DB'`). */
  readonly binding?: string
  /** Target application framework wrapper (defaults to `'cloudflare-worker'`). */
  readonly framework?: FrameworkTarget
  /** URL pathname matched by standalone Workers (defaults to `'/sync'`; ignored for file-routed `vinext`). */
  readonly path?: string
  /** Module specifier exporting `authorize(request, operation, env)` (defaults to `'./authorize.ts'`). */
  readonly authorizeModule?: string
  /** Maximum request body size in bytes forwarded to `handleSyncRequest` (defaults to 1 MiB). */
  readonly maxBodyBytes?: number
  /** Override package specifier for `sync-engine` imports (defaults to `'@mintcd/sync-engine'`). */
  readonly packageSpecifier?: string
}

/** Configuration options for {@link generateServiceWorker}. */
export type GenerateServiceWorkerOptions = {
  /** IndexedDB database name shared with browser tabs (defaults to `'sync-engine'`). */
  readonly dbName?: string
  /** Target application framework (selects default endpoint URL; defaults to `'cloudflare-worker'`). */
  readonly framework?: FrameworkTarget
  /** Remote sync endpoint URL (defaults to `'/api/sync'` for `vinext`, `'/sync'` for `cloudflare-worker`). */
  readonly endpoint?: string
  /** Local replica mode matching browser tabs (defaults to `'partial'`). */
  readonly replica?: ReplicaMode
  /** Optional snapshot pagination size forwarded to `attachSyncWorker`. */
  readonly snapshotPageSize?: number
  /** Fetch credentials mode (defaults to `'same-origin'` for `HttpOnly` session cookies). */
  readonly credentials?: RequestCredentials
  /** Optional module exporting `headers()` for bearer-token auth instead of cookies. */
  readonly headersModule?: string
  /** Override package specifier for `sync-engine` imports (defaults to `'@mintcd/sync-engine'`). */
  readonly packageSpecifier?: string
}

/** How the target `sync.config.ts` module exports its configuration. */
export type ConfigExportKind =
  | 'default'
  | 'syncConfig'
  | 'config'
  | 'schema'
  | 'default-schema'

/** Configuration options for {@link generateClientHooks}. */
export type GenerateClientHooksOptions = {
  /** Module specifier pointing to `sync.config.ts` from the generated client module (defaults to `'../sync.config.ts'`). */
  readonly configModule?: string
  /** Export shape of `configModule` (defaults to `'default'`, i.e. `export default defineSyncConfig(...)`). */
  readonly configExport?: ConfigExportKind
  /** When `configExport` is `'schema'` or `'default-schema'`, whether `configModule` also exports a `config` object. */
  readonly hasConfigExport?: boolean
  /** Fallback options merged when wrapping a legacy bare-schema export without `defineSyncConfig(...)`. */
  readonly fallbackConfig?: {
    readonly framework?: FrameworkTarget
    readonly endpoint?: string
    readonly dbName?: string
    readonly replica?: ReplicaMode
  }
  /** Override package specifier for `sync-engine` imports (defaults to `'@mintcd/sync-engine'`). */
  readonly packageSpecifier?: string
}

function renderPathCode(path: Path): string {
  const steps = [path.from, ...path.arrows].map(part => `[${JSON.stringify(part)}]`).join('')
  return `entities${steps}`
}

function renderSchemaCode(schema: Schema): string {
  const { entities, constraints } = schema[schemaInfo]
  const entityLines = Object.entries(entities).map(([entity, arrows]) => {
    const arrowLines = Object.entries(arrows).map(([arrow, target]) => {
      const rendered = typeof target === 'string'
        ? JSON.stringify(target)
        : `Type.${target.type}`
      return `    ${JSON.stringify(arrow)}: ${rendered},`
    })
    return `  ${JSON.stringify(entity)}: {\n${arrowLines.join('\n')}\n  },`
  })

  if (constraints.length === 0) {
    return `const schema = defineSchema({\n${entityLines.join('\n')}\n});`
  }

  const ruleLines = constraints.map(rule => {
    const fn = rule.kind === 'equal' ? 'equal' : 'lessThanOrEqual'
    return `  ${fn}(${renderPathCode(rule.left)}, ${renderPathCode(rule.right)}),`
  })
  return (
    `const schema = defineSchema({\n${entityLines.join('\n')}\n}, (entities) => [\n` +
    `${ruleLines.join('\n')}\n]);`
  )
}

/** Generate an initial Cloudflare D1 SQL migration file for `schema`. */
export function generateD1Migration(schema: Schema): string {
  return `${compileD1(schema).ddl.join(';\n\n')};\n`
}

/**
 * Generate a deployable server sync endpoint tailored to the target application framework.
 *
 * The generated file embeds the schema definition, instantiates `D1RemoteStorage` on the
 * configured D1 binding, imports the application's `authorize` policy, and delegates all
 * HTTP framing and validation to the framework-agnostic `handleSyncRequest()` handler.
 */
export function generateEndpoint(
  schema: Schema,
  options: GenerateEndpointOptions = {},
): string {
  const binding = options.binding ?? 'DB'
  const framework: FrameworkTarget = options.framework ?? 'cloudflare-worker'
  const path = options.path ?? '/sync'
  const authorizeModule = options.authorizeModule ?? './authorize.ts'
  const pkg = options.packageSpecifier ?? '@mintcd/sync-engine'
  const maxBodyBytes = options.maxBodyBytes

  if (!binding) throw new TypeError('D1 binding name must be non-empty')
  const schemaCode = renderSchemaCode(schema)
  const needsEqual = schema[schemaInfo].constraints.some(c => c.kind === 'equal')
  const needsLte = schema[schemaInfo].constraints.some(c => c.kind === 'lessThanOrEqual')
  const schemaImports = [
    'defineSchema',
    ...(needsEqual ? ['equal'] : []),
    ...(needsLte ? ['lessThanOrEqual'] : []),
    'Type',
  ].join(', ')

  const endpointOpts = framework === 'vinext'
    ? (maxBodyBytes !== undefined ? `{ path: null, maxBodyBytes: ${maxBodyBytes} }` : '{ path: null }')
    : (maxBodyBytes !== undefined
        ? `{ path: ${JSON.stringify(path)}, maxBodyBytes: ${maxBodyBytes} }`
        : `{ path: ${JSON.stringify(path)} }`)

  if (framework === 'vinext') {
    return [
      `// Generated by sync-engine for vinext (App Router / Cloudflare Workers).`,
      `import { ${schemaImports} } from ${JSON.stringify(`${pkg}/schema`)};`,
      `import { D1RemoteStorage } from ${JSON.stringify(`${pkg}/storage`)};`,
      `import { handleSyncRequest } from ${JSON.stringify(`${pkg}/server`)};`,
      `import { env } from "cloudflare:workers";`,
      `import { authorize } from ${JSON.stringify(authorizeModule)};`,
      ``,
      schemaCode,
      ``,
      `export async function POST(request) {`,
      `  const storage = new D1RemoteStorage(env[${JSON.stringify(binding)}], schema);`,
      `  return handleSyncRequest(request, storage, authorize, env, ${endpointOpts});`,
      `}`,
      ``,
    ].join('\n')
  }

  return [
    `// Generated by sync-engine for Cloudflare Workers.`,
    `import { ${schemaImports} } from ${JSON.stringify(`${pkg}/schema`)};`,
    `import { D1RemoteStorage } from ${JSON.stringify(`${pkg}/storage`)};`,
    `import { handleSyncRequest } from ${JSON.stringify(`${pkg}/server`)};`,
    `import { authorize } from ${JSON.stringify(authorizeModule)};`,
    ``,
    schemaCode,
    ``,
    `export default {`,
    `  async fetch(request, env) {`,
    `    const storage = new D1RemoteStorage(env[${JSON.stringify(binding)}], schema);`,
    `    return handleSyncRequest(request, storage, authorize, env, ${endpointOpts});`,
    `  },`,
    `};`,
    ``,
  ].join('\n')
}

/**
 * Generate a thin, composable Service Worker entry file for background synchronization ([ADR010]).
 *
 * Embeds the schema definition and attaches `sync-engine` `message` and Background Sync `sync`
 * listeners via `attachSyncWorker(self, ...)` without hijacking general static-asset `fetch` caching.
 */
export function generateServiceWorker(
  schema: Schema,
  options: GenerateServiceWorkerOptions = {},
): string {
  const framework: FrameworkTarget = options.framework ?? 'cloudflare-worker'
  const dbName = options.dbName ?? 'sync-engine'
  const endpoint = options.endpoint ?? (framework === 'vinext' ? '/api/sync' : '/sync')
  const replica: ReplicaMode = options.replica ?? 'partial'
  const credentials = options.credentials ?? 'same-origin'
  const pkg = options.packageSpecifier ?? '@mintcd/sync-engine'

  if (!dbName) throw new TypeError('IndexedDB dbName must be non-empty')
  if (!endpoint) throw new TypeError('Sync endpoint URL must be non-empty')

  const schemaCode = renderSchemaCode(schema)
  const needsEqual = schema[schemaInfo].constraints.some(c => c.kind === 'equal')
  const needsLte = schema[schemaInfo].constraints.some(c => c.kind === 'lessThanOrEqual')
  const schemaImports = [
    'defineSchema',
    ...(needsEqual ? ['equal'] : []),
    ...(needsLte ? ['lessThanOrEqual'] : []),
    'Type',
  ].join(', ')

  const lines = [
    `// Generated by sync-engine Service Worker (${framework}).`,
    `import { ${schemaImports} } from ${JSON.stringify(`${pkg}/schema`)};`,
    `import { attachSyncWorker } from ${JSON.stringify(`${pkg}/worker`)};`,
  ]
  if (options.headersModule) {
    lines.push(`import { headers } from ${JSON.stringify(options.headersModule)};`)
  }
  lines.push(``, schemaCode, ``)

  const configFields = [
    `  schema,`,
    `  dbName: ${JSON.stringify(dbName)},`,
    `  endpoint: ${JSON.stringify(endpoint)},`,
    `  replica: ${JSON.stringify(replica)},`,
    `  credentials: ${JSON.stringify(credentials)},`,
  ]
  if (options.snapshotPageSize !== undefined) {
    configFields.push(`  snapshotPageSize: ${options.snapshotPageSize},`)
  }
  if (options.headersModule) {
    configFields.push(`  headers,`)
  }

  lines.push(
    `attachSyncWorker(self, {`,
    ...configFields,
    `});`,
    ``,
  )
  return lines.join('\n')
}

/**
 * Generate a `'use client'` hooks module (e.g. `lib/sync.ts`) binding `<SyncProvider>`,
 * `useSyncEngine`, `useLiveQuery`, `useDatabase`, and `useSyncStatus` once to `sync.config.ts`.
 *
 * Designed for `vinext` / React App Router so `app/layout.tsx` remains a Server Component
 * while client components import single-call schema-typed hooks from `lib/sync.ts`.
 */
export function generateClientHooks(options: GenerateClientHooksOptions = {}): string {
  const configModule = options.configModule ?? '../sync.config.ts'
  const configExport: ConfigExportKind = options.configExport ?? 'default'
  const pkg = options.packageSpecifier ?? '@mintcd/sync-engine'

  const lines: string[] = [
    `'use client';`,
    `// Generated by sync-engine for vinext.`,
  ]

  if (configExport === 'default') {
    lines.push(
      `import syncConfig from ${JSON.stringify(configModule)};`,
      `import { createTypedSyncHooks } from ${JSON.stringify(`${pkg}/react`)};`,
      ``,
    )
  } else if (configExport === 'syncConfig') {
    lines.push(
      `import { syncConfig } from ${JSON.stringify(configModule)};`,
      `import { createTypedSyncHooks } from ${JSON.stringify(`${pkg}/react`)};`,
      ``,
    )
  } else if (configExport === 'config') {
    lines.push(
      `import { config as syncConfig } from ${JSON.stringify(configModule)};`,
      `import { createTypedSyncHooks } from ${JSON.stringify(`${pkg}/react`)};`,
      ``,
    )
  } else {
    const schemaImportLine = configExport === 'default-schema'
      ? (options.hasConfigExport
          ? `import schema, { config } from ${JSON.stringify(configModule)};`
          : `import schema from ${JSON.stringify(configModule)};`)
      : (options.hasConfigExport
          ? `import { schema, config } from ${JSON.stringify(configModule)};`
          : `import { schema } from ${JSON.stringify(configModule)};`)
    const fb = options.fallbackConfig
    const fbEntries: string[] = []
    if (fb?.framework) fbEntries.push(`framework: ${JSON.stringify(fb.framework)}`)
    if (fb?.endpoint) fbEntries.push(`endpoint: ${JSON.stringify(fb.endpoint)}`)
    if (fb?.dbName) fbEntries.push(`dbName: ${JSON.stringify(fb.dbName)}`)
    if (fb?.replica) fbEntries.push(`replica: ${JSON.stringify(fb.replica)}`)
    const mergedParts = [
      ...fbEntries,
      ...(options.hasConfigExport ? ['...config'] : []),
      'schema',
    ]
    lines.push(
      `import { defineSyncConfig } from ${JSON.stringify(pkg)};`,
      `import { createTypedSyncHooks } from ${JSON.stringify(`${pkg}/react`)};`,
      schemaImportLine,
      ``,
      `const syncConfig = defineSyncConfig({ ${mergedParts.join(', ')} });`,
      ``,
    )
  }

  lines.push(
    `export const {`,
    `  SyncProvider,`,
    `  useSyncEngine,`,
    `  useLiveQuery,`,
    `  useDatabase,`,
    `  useSyncStatus,`,
    `} = createTypedSyncHooks(syncConfig);`,
    ``,
  )
  return lines.join('\n')
}
