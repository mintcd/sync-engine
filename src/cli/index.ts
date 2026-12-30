import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, posix, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { schemaInfo, type Schema } from '../core/schema.ts'
import { isSyncConfig, type FrameworkTarget } from '../core/config.ts'
import type { ReplicaMode } from '../core/storage-schema.ts'
import { projectOrderedKV, projectSQL } from '../core/projection.ts'
import {
  compileD1, generateClientHooks, generateD1Migration, generateEndpoint, generateServiceWorker,
  type ConfigExportKind,
} from '../compiler/index.ts'

/** Optional project defaults exported as `export const config = { ... }` in `sync.config.ts`. */
export type SyncConfigDefaults = {
  readonly binding?: string
  readonly framework?: FrameworkTarget
  readonly path?: string
  readonly endpoint?: string
  readonly dbName?: string
  readonly replica?: ReplicaMode
  readonly authorizeModule?: string
  readonly headersModule?: string
  readonly sqlOut?: string
  readonly endpointOut?: string
  readonly swOut?: string
  readonly clientOut?: string
  readonly maxBodyBytes?: number
}

/** Loaded and validated user configuration module. */
export type LoadedSchemaConfig = {
  readonly schema: Schema
  readonly config: SyncConfigDefaults
  readonly sourcePath: string
  /** Detected export shape in `sourcePath`, used when generating `lib/sync.ts`. */
  readonly configExport: ConfigExportKind
  /** Whether `sourcePath` exports a plain `config` object alongside a bare `schema` export. */
  readonly hasConfigExport: boolean
}

/** Summary produced by {@link validateSchema}. */
export type ValidationSummary = {
  readonly entities: number
  readonly constraints: number
  readonly remoteTables: number
  readonly localCompleteStores: number
  readonly localPartialStores: number
  readonly d1Checks: number
}

/** Injectable I/O handles so {@link runCli} stays pure and unit-testable without mutating `process`. */
export type CliIO = {
  readonly cwd?: string
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
}

const VALID_FRAMEWORKS: readonly FrameworkTarget[] = ['cloudflare-worker', 'vinext']
const VALID_REPLICAS: readonly ReplicaMode[] = ['complete', 'partial']

const USAGE = `sync-engine CLI

Usage:
  sync-engine validate [--schema ./sync.config.ts]
  sync-engine init     [--schema ./sync.config.ts] [--framework cloudflare-worker|vinext]
                       [--binding DB] [--path /sync] [--authorize ./authorize.ts]
                       [--db-name sync-engine] [--replica complete|partial]
                       [--sql-out initial.sql] [--endpoint-out <file>] [--sw-out <file>] [--no-sw]
                       [--client-out <file>] [--no-client] [--force]
  sync-engine generate sql      [--schema ./sync.config.ts] [--out <file>] [--force]
  sync-engine generate endpoint [--schema ./sync.config.ts] [--framework cloudflare-worker|vinext]
                                [--binding DB] [--path /sync] [--authorize ./authorize.ts]
                                [--out <file>] [--force]
  sync-engine generate sw       [--schema ./sync.config.ts] [--framework cloudflare-worker|vinext]
                                [--endpoint /sync] [--db-name sync-engine] [--replica complete|partial]
                                [--out <file>] [--force]
  sync-engine generate client   [--schema ./sync.config.ts] [--out lib/sync.ts] [--force]
  sync-engine help

Options:
  -s, --schema <path>          Path to schema module (default: ./sync.config.ts)
  -f, --framework <target>     Target framework: cloudflare-worker | vinext (default: cloudflare-worker)
  -b, --binding <name>         Cloudflare D1 binding name (default: DB)
  -p, --path <pathname>        Sync URL pathname for standalone Workers (default: /sync)
  -a, --authorize <module>     Authorize module path or specifier (default: ./authorize.ts)
      --endpoint <url>         Remote sync URL called by the Service Worker (default: /sync or /api/sync)
      --db-name <name>         IndexedDB database name for the Service Worker (default: sync-engine)
      --replica <mode>         Local replica mode: complete | partial (default: partial)
  -o, --out <file>             Output file for generate commands (defaults to stdout)
      --sql-out <file>         Initial SQL migration path for init (default: initial.sql)
      --endpoint-out <file>    Endpoint path for init (default: worker.ts or app/api/sync/route.ts)
      --sw-out <file>          Service Worker path for init (default: sync-sw.ts or app/sync-sw.ts)
      --no-sw                  Skip generating the Service Worker during init
      --client-out <file>      Typed React hooks path for init (default: lib/sync.ts for vinext)
      --no-client              Skip generating typed React client hooks during init
      --max-body-bytes <n>     Maximum request body size in bytes (default: 1048576)
      --force                  Overwrite existing generated files (never overwrites authorize)
  -h, --help                   Show this help message
`

const FAIL_CLOSED_AUTHORIZE_STUB = [
  `import type { AuthorizeFn } from '@mintcd/sync-engine/server'`,
  ``,
  `// Fail-closed by default. Replace with your application's authentication and`,
  `// authorization checks (verify request headers, operation.scope, and access rights).`,
  `export const authorize: AuthorizeFn = (_request, _operation, _env) => {`,
  `  return false`,
  `}`,
  ``,
].join('\n')

function isSchema(value: unknown): value is Schema {
  if (typeof value !== 'object' || value === null) return false
  const info = (value as Record<symbol, unknown>)[schemaInfo]
  return typeof info === 'object' && info !== null && 'entities' in info && 'constraints' in info
}

function parseFramework(value: string | undefined): FrameworkTarget | undefined {
  if (value === undefined) return undefined
  if ((VALID_FRAMEWORKS as readonly string[]).includes(value)) {
    return value as FrameworkTarget
  }
  throw new TypeError(`Invalid framework "${value}". Expected one of: ${VALID_FRAMEWORKS.join(', ')}`)
}

function parseReplica(value: string | undefined): ReplicaMode | undefined {
  if (value === undefined) return undefined
  if ((VALID_REPLICAS as readonly string[]).includes(value)) {
    return value as ReplicaMode
  }
  throw new TypeError(`Invalid replica mode "${value}". Expected one of: ${VALID_REPLICAS.join(', ')}`)
}

function parsePositiveInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined
  const num = Number(value)
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new TypeError(`Invalid ${flag} "${value}": expected a positive integer`)
  }
  return num
}

function isRelativePathSpecifier(specifier: string): boolean {
  return specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')
}

function toPosixImport(fromDir: string, targetAbsPath: string): string {
  const rel = relative(fromDir, targetAbsPath).split(sep).join(posix.sep)
  return rel.startsWith('.') ? rel : `./${rel}`
}

function writeSafeFile(filePath: string, content: string, force: boolean): void {
  mkdirSync(dirname(filePath), { recursive: true })
  try {
    writeFileSync(filePath, content, { encoding: 'utf8', flag: force ? 'w' : 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new Error(`Refusing to overwrite existing file "${filePath}". Pass --force to overwrite.`)
    }
    throw err
  }
}

/** Load and validate a `sync.config.ts` module exporting `defineSyncConfig(...)` or `schema` + `config`. */
export async function loadSchemaConfig(configPath: string, cwd = process.cwd()): Promise<LoadedSchemaConfig> {
  const sourcePath = resolve(cwd, configPath)
  if (!existsSync(sourcePath)) {
    throw new Error(`Schema file not found: "${sourcePath}"`)
  }
  const mtime = statSync(sourcePath).mtimeMs
  const url = `${pathToFileURL(sourcePath).href}?t=${mtime}`
  const mod = await import(url) as Record<string, unknown>

  if (isSyncConfig(mod.default)) {
    return { schema: mod.default.schema, config: mod.default, sourcePath, configExport: 'default', hasConfigExport: false }
  }
  if (isSyncConfig(mod.syncConfig)) {
    return { schema: mod.syncConfig.schema, config: mod.syncConfig, sourcePath, configExport: 'syncConfig', hasConfigExport: false }
  }
  if (isSyncConfig(mod.config)) {
    return { schema: mod.config.schema, config: mod.config, sourcePath, configExport: 'config', hasConfigExport: false }
  }

  const hasNamedSchema = isSchema(mod.schema)
  const candidate = hasNamedSchema ? mod.schema : mod.default
  if (!isSchema(candidate)) {
    throw new TypeError(
      `"${sourcePath}" must export defineSyncConfig(...) or a Schema created with defineSchema() as "schema" or default export`,
    )
  }

  const rawConfig = mod.config
  const hasConfigExport = typeof rawConfig === 'object' && rawConfig !== null
  const config: SyncConfigDefaults = hasConfigExport
    ? rawConfig as SyncConfigDefaults
    : {}
  if (config.framework !== undefined) parseFramework(config.framework)
  if (config.replica !== undefined) parseReplica(config.replica)

  return {
    schema: candidate,
    config,
    sourcePath,
    configExport: hasNamedSchema ? 'schema' : 'default-schema',
    hasConfigExport,
  }
}

/** Validate `schema` across SQL remote, Ordered KV local (complete & partial), and D1 compiler plans. */
export function validateSchema(schema: Schema): ValidationSummary {
  const { entities, constraints } = schema[schemaInfo]
  const remoteSQL = projectSQL(schema, { role: 'remote' })
  const localComplete = projectOrderedKV(schema, { role: 'local', replica: 'complete' })
  const localPartial = projectOrderedKV(schema, { role: 'local', replica: 'partial' })
  const d1 = compileD1(schema)

  return {
    entities: Object.keys(entities).length,
    constraints: constraints.length,
    remoteTables: remoteSQL.tables.length,
    localCompleteStores: localComplete.stores.length,
    localPartialStores: localPartial.stores.length,
    d1Checks: d1.checks.length,
  }
}

/** Execute the `sync-engine` CLI with `argv` (arguments after the binary name) and return an exit code. */
export async function runCli(argv: readonly string[], io: CliIO = {}): Promise<number> {
  const cwd = io.cwd ?? process.cwd()
  const out = io.stdout ?? (text => process.stdout.write(text))
  const errOut = io.stderr ?? (text => process.stderr.write(text))

  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        schema: { type: 'string', short: 's' },
        framework: { type: 'string', short: 'f' },
        binding: { type: 'string', short: 'b' },
        path: { type: 'string', short: 'p' },
        authorize: { type: 'string', short: 'a' },
        endpoint: { type: 'string' },
        'db-name': { type: 'string' },
        replica: { type: 'string' },
        out: { type: 'string', short: 'o' },
        'sql-out': { type: 'string' },
        'endpoint-out': { type: 'string' },
        'sw-out': { type: 'string' },
        'no-sw': { type: 'boolean', default: false },
        'client-out': { type: 'string' },
        'no-client': { type: 'boolean', default: false },
        'max-body-bytes': { type: 'string' },
        force: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })

    const [command, subcommand] = parsed.positionals
    if (parsed.values.help || !command || command === 'help') {
      out(USAGE)
      return 0
    }

    const schemaFlag = parsed.values.schema ?? './sync.config.ts'
    const force = Boolean(parsed.values.force)
    const maxBodyFlag = parsePositiveInt(parsed.values['max-body-bytes'], '--max-body-bytes')
    const frameworkFlag = parseFramework(parsed.values.framework)
    const replicaFlag = parseReplica(parsed.values.replica)

    if (command === 'validate') {
      const { schema, sourcePath } = await loadSchemaConfig(schemaFlag, cwd)
      const summary = validateSchema(schema)
      out(
        `Valid schema: ${sourcePath}\n` +
        `  entities: ${summary.entities}, constraints: ${summary.constraints}\n` +
        `  remote SQL tables: ${summary.remoteTables} (D1 checks: ${summary.d1Checks})\n` +
        `  local KV stores: ${summary.localCompleteStores} complete / ${summary.localPartialStores} partial\n`,
      )
      return 0
    }

    if (command === 'init') {
      const { schema, config, sourcePath, configExport, hasConfigExport } = await loadSchemaConfig(schemaFlag, cwd)
      validateSchema(schema)

      const framework: FrameworkTarget = frameworkFlag ?? config.framework ?? 'cloudflare-worker'
      const binding = parsed.values.binding ?? config.binding ?? 'DB'
      const syncPath = parsed.values.path ?? config.path ?? '/sync'
      const maxBodyBytes = maxBodyFlag ?? config.maxBodyBytes
      const sqlOut = parsed.values['sql-out'] ?? config.sqlOut ?? 'initial.sql'
      const defaultEndpoint = framework === 'vinext' ? 'app/api/sync/route.ts' : 'worker.ts'
      const endpointOut = parsed.values['endpoint-out'] ?? config.endpointOut ?? defaultEndpoint
      const defaultSwOut = framework === 'vinext' ? 'app/sync-sw.ts' : 'sync-sw.ts'
      const swOut = parsed.values['sw-out'] ?? config.swOut ?? defaultSwOut
      const includeSw = !parsed.values['no-sw']
      const includeClient = !parsed.values['no-client'] && (
        framework === 'vinext' || parsed.values['client-out'] !== undefined || config.clientOut !== undefined
      )
      const clientOut = parsed.values['client-out'] ?? config.clientOut ?? 'lib/sync.ts'
      const swEndpoint = parsed.values.endpoint ?? config.endpoint ?? (framework === 'vinext' ? '/api/sync' : syncPath)
      const dbName = parsed.values['db-name'] ?? config.dbName ?? 'sync-engine'
      const replica: ReplicaMode = replicaFlag ?? config.replica ?? 'partial'
      const authorizeInput = parsed.values.authorize ?? config.authorizeModule ?? './authorize.ts'

      const sqlAbs = resolve(cwd, sqlOut)
      const endpointAbs = resolve(cwd, endpointOut)
      const swAbs = includeSw ? resolve(cwd, swOut) : undefined
      const clientAbs = includeClient ? resolve(cwd, clientOut) : undefined
      if (!force) {
        const targets = [sqlAbs, endpointAbs, ...(swAbs ? [swAbs] : []), ...(clientAbs ? [clientAbs] : [])]
        for (const dest of targets) {
          if (existsSync(dest)) {
            throw new Error(`Refusing to overwrite existing file "${dest}". Pass --force to overwrite.`)
          }
        }
      }

      let authorizeImport = authorizeInput
      let scaffoldedAuth: string | undefined
      if (isRelativePathSpecifier(authorizeInput)) {
        const authAbs = resolve(cwd, authorizeInput)
        authorizeImport = toPosixImport(dirname(endpointAbs), authAbs)
        if (!existsSync(authAbs)) {
          writeSafeFile(authAbs, FAIL_CLOSED_AUTHORIZE_STUB, false)
          scaffoldedAuth = authAbs
        }
      }

      const sql = generateD1Migration(schema)
      const endpoint = generateEndpoint(schema, {
        binding,
        framework,
        path: syncPath,
        authorizeModule: authorizeImport,
        ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
      })

      writeSafeFile(sqlAbs, sql, force)
      writeSafeFile(endpointAbs, endpoint, force)
      if (swAbs) {
        const swCode = generateServiceWorker(schema, {
          framework,
          dbName,
          endpoint: swEndpoint,
          replica,
          ...(config.headersModule ? { headersModule: config.headersModule } : {}),
        })
        writeSafeFile(swAbs, swCode, force)
      }
      if (clientAbs) {
        const clientCode = generateClientHooks({
          configModule: toPosixImport(dirname(clientAbs), sourcePath),
          configExport,
          hasConfigExport,
          fallbackConfig: { framework, endpoint: swEndpoint, dbName, replica },
        })
        writeSafeFile(clientAbs, clientCode, force)
      }

      out(`Initialized sync-engine (${framework}):\n`)
      out(`  SQL migration:  ${sqlAbs}\n`)
      out(`  Endpoint:       ${endpointAbs}\n`)
      if (swAbs) {
        out(`  Service Worker: ${swAbs}\n`)
      }
      if (clientAbs) {
        out(`  Client hooks:   ${clientAbs}\n`)
      }
      if (scaffoldedAuth) {
        out(`  Authorize:      ${scaffoldedAuth} (fail-closed stub; implement before deploy)\n`)
      }
      return 0
    }

    if (command === 'generate') {
      if (subcommand !== 'sql' && subcommand !== 'endpoint' && subcommand !== 'sw' && subcommand !== 'client') {
        errOut(`Unknown generate target "${subcommand ?? ''}". Expected "sql", "endpoint", "sw", or "client".\n`)
        return 1
      }
      const { schema, config, sourcePath, configExport, hasConfigExport } = await loadSchemaConfig(schemaFlag, cwd)
      validateSchema(schema)

      let generated: string
      if (subcommand === 'sql') {
        generated = generateD1Migration(schema)
      } else if (subcommand === 'endpoint') {
        const framework: FrameworkTarget = frameworkFlag ?? config.framework ?? 'cloudflare-worker'
        const binding = parsed.values.binding ?? config.binding ?? 'DB'
        const syncPath = parsed.values.path ?? config.path ?? '/sync'
        const maxBodyBytes = maxBodyFlag ?? config.maxBodyBytes
        const authorizeInput = parsed.values.authorize ?? config.authorizeModule ?? './authorize.ts'
        const authorizeImport = parsed.values.out && isRelativePathSpecifier(authorizeInput)
          ? toPosixImport(dirname(resolve(cwd, parsed.values.out)), resolve(cwd, authorizeInput))
          : authorizeInput

        generated = generateEndpoint(schema, {
          binding,
          framework,
          path: syncPath,
          authorizeModule: authorizeImport,
          ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
        })
      } else if (subcommand === 'sw') {
        const framework: FrameworkTarget = frameworkFlag ?? config.framework ?? 'cloudflare-worker'
        const syncPath = parsed.values.path ?? config.path ?? '/sync'
        const endpoint = parsed.values.endpoint ?? config.endpoint ?? (framework === 'vinext' ? '/api/sync' : syncPath)
        const dbName = parsed.values['db-name'] ?? config.dbName ?? 'sync-engine'
        const replica: ReplicaMode = replicaFlag ?? config.replica ?? 'partial'
        generated = generateServiceWorker(schema, {
          framework,
          dbName,
          endpoint,
          replica,
          ...(config.headersModule ? { headersModule: config.headersModule } : {}),
        })
      } else {
        const framework: FrameworkTarget = frameworkFlag ?? config.framework ?? 'vinext'
        const syncPath = parsed.values.path ?? config.path ?? '/sync'
        const endpoint = parsed.values.endpoint ?? config.endpoint ?? (framework === 'vinext' ? '/api/sync' : syncPath)
        const dbName = parsed.values['db-name'] ?? config.dbName ?? 'sync-engine'
        const replica: ReplicaMode = replicaFlag ?? config.replica ?? 'partial'
        const configModule = parsed.values.out
          ? toPosixImport(dirname(resolve(cwd, parsed.values.out)), sourcePath)
          : toPosixImport(cwd, sourcePath)
        generated = generateClientHooks({
          configModule,
          configExport,
          hasConfigExport,
          fallbackConfig: { framework, endpoint, dbName, replica },
        })
      }

      if (parsed.values.out) {
        const outAbs = resolve(cwd, parsed.values.out)
        writeSafeFile(outAbs, generated, force)
        out(`Wrote ${outAbs}\n`)
      } else {
        out(generated)
      }
      return 0
    }

    errOut(`Unknown command "${command}". Run "sync-engine --help" for usage.\n`)
    return 1
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    errOut(`Error: ${message}\n`)
    return 1
  }
}
