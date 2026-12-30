import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { runCli } from '@mintcd/sync-engine/cli'

function writeSampleConfig(dir: string, filename = 'sync.config.ts', extra = ''): string {
  const schemaImport = pathToFileURL(join(process.cwd(), 'src/core/schema.ts')).href
  const file = join(dir, filename)
  writeFileSync(file, [
    `import { defineSchema, equal, lessThanOrEqual, Type } from ${JSON.stringify(schemaImport)}`,
    ``,
    `export const schema = defineSchema({`,
    `  Employee: { manager: 'Employee', worksIn: 'Department', salary: Type.Int },`,
    `  Department: { secretary: 'Employee', departmentName: Type.String },`,
    `}, ({ Employee, Department }) => [`,
    `  equal(Employee.manager.worksIn, Employee.worksIn),`,
    `  equal(Department.secretary.worksIn, Department),`,
    `  lessThanOrEqual(Employee.salary, Employee.manager.salary),`,
    `])`,
    extra,
  ].join('\n'))
  return file
}

async function execCli(argv: string[], cwd: string) {
  let stdout = ''
  let stderr = ''
  const code = await runCli(argv, {
    cwd,
    stdout: text => { stdout += text },
    stderr: text => { stderr += text },
  })
  return { code, stdout, stderr }
}

test('CLI help and validate commands work cleanly and report projection counts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-cli-val-'))
  try {
    writeSampleConfig(dir)

    const help = await execCli(['--help'], dir)
    assert.equal(help.code, 0)
    assert.match(help.stdout, /sync-engine validate/)

    const val = await execCli(['validate'], dir)
    assert.equal(val.code, 0, val.stderr)
    assert.match(val.stdout, /entities: 2, constraints: 3/)
    assert.match(val.stdout, /remote SQL tables: 6 \(D1 checks: 3\)/)
    assert.match(val.stdout, /local KV stores: 9 complete \/ 11 partial/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI init generates SQL, Worker endpoint, and fail-closed authorize stub without clobbering existing auth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-cli-init-'))
  try {
    writeSampleConfig(dir)

    const first = await execCli(['init', '--binding', 'APP_DB'], dir)
    assert.equal(first.code, 0, first.stderr)
    assert.ok(existsSync(join(dir, 'initial.sql')))
    assert.ok(existsSync(join(dir, 'worker.ts')))
    assert.ok(existsSync(join(dir, 'sync-sw.ts')))
    assert.ok(existsSync(join(dir, 'authorize.ts')))
    assert.ok(!existsSync(join(dir, 'lib', 'sync.ts')), 'cloudflare-worker init should not generate lib/sync.ts by default')

    const sw = readFileSync(join(dir, 'sync-sw.ts'), 'utf8')
    assert.match(sw, /attachSyncWorker\(self/)
    assert.match(sw, /endpoint: "\/sync"/)

    const sql = readFileSync(join(dir, 'initial.sql'), 'utf8')
    assert.match(sql, /CREATE TABLE IF NOT EXISTS "app_Employee"/)
    assert.match(sql, /CREATE TABLE IF NOT EXISTS "sync_log"/)

    const worker = readFileSync(join(dir, 'worker.ts'), 'utf8')
    assert.match(worker, /env\["APP_DB"\]/)
    assert.match(worker, /import \{ authorize \} from "\.\/authorize\.ts"/)

    const authStub = readFileSync(join(dir, 'authorize.ts'), 'utf8')
    assert.match(authStub, /return false/)

    // Second init without --force refuses to overwrite.
    const refused = await execCli(['init'], dir)
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /Refusing to overwrite/)

    // Customize authorize.ts, then re-run init --force: worker/sql update, custom authorize.ts stays intact!
    writeFileSync(join(dir, 'authorize.ts'), 'export const authorize = () => true // custom\n')
    const forced = await execCli(['init', '--binding', 'NEW_DB', '--force'], dir)
    assert.equal(forced.code, 0, forced.stderr)
    assert.match(readFileSync(join(dir, 'worker.ts'), 'utf8'), /env\["NEW_DB"\]/)
    assert.match(readFileSync(join(dir, 'authorize.ts'), 'utf8'), /\/\/ custom/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI init --framework vinext creates nested App Router route with relative authorize import', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-cli-vinext-'))
  try {
    writeSampleConfig(dir, 'sync.config.ts', `export const config = { binding: 'VINEXT_DB', framework: 'vinext' }\n`)

    const res = await execCli(['init'], dir)
    assert.equal(res.code, 0, res.stderr)

    const routePath = join(dir, 'app', 'api', 'sync', 'route.ts')
    assert.ok(existsSync(routePath))
    const swPath = join(dir, 'app', 'sync-sw.ts')
    assert.ok(existsSync(swPath))
    assert.match(readFileSync(swPath, 'utf8'), /endpoint: "\/api\/sync"/)
    const clientPath = join(dir, 'lib', 'sync.ts')
    assert.ok(existsSync(clientPath))
    const clientCode = readFileSync(clientPath, 'utf8')
    assert.ok(clientCode.startsWith(`'use client';\n`))
    assert.match(clientCode, /import \{ schema, config \} from "\.\.\/sync\.config\.ts"/)
    assert.match(clientCode, /SyncProvider/)
    assert.match(clientCode, /useLiveQuery/)
    assert.match(clientCode, /useDatabase/)
    assert.match(clientCode, /useSyncStatus/)
    const route = readFileSync(routePath, 'utf8')
    assert.match(route, /import \{ env \} from "cloudflare:workers"/)
    assert.match(route, /import \{ authorize \} from "\.\.\/\.\.\/\.\.\/authorize\.ts"/)
    assert.match(route, /export async function POST\(request\)/)
    assert.match(route, /env\["VINEXT_DB"\]/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI generate sql/endpoint outputs to stdout or --out and rejects invalid arguments cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-cli-gen-'))
  try {
    writeSampleConfig(dir)

    const sqlOut = await execCli(['generate', 'sql'], dir)
    assert.equal(sqlOut.code, 0, sqlOut.stderr)
    assert.match(sqlOut.stdout, /CREATE TABLE IF NOT EXISTS "__sync_check__"/)

    const epFile = await execCli(['generate', 'endpoint', '--framework', 'vinext', '--out', 'src/route.ts'], dir)
    assert.equal(epFile.code, 0, epFile.stderr)
    assert.match(readFileSync(join(dir, 'src/route.ts'), 'utf8'), /import \{ authorize \} from "\.\.\/authorize\.ts"/)

    const swOut = await execCli(['generate', 'sw', '--framework', 'vinext', '--db-name', 'my-app', '--replica', 'complete'], dir)
    assert.equal(swOut.code, 0, swOut.stderr)
    assert.match(swOut.stdout, /dbName: "my-app"/)
    assert.match(swOut.stdout, /replica: "complete"/)
    assert.match(swOut.stdout, /endpoint: "\/api\/sync"/)

    const noSw = await execCli(['init', '--no-sw', '--sql-out', 'n.sql', '--endpoint-out', 'n.ts'], dir)
    assert.equal(noSw.code, 0, noSw.stderr)
    assert.ok(!existsSync(join(dir, 'sync-sw.ts')))

    const badFw = await execCli(['generate', 'endpoint', '--framework', 'unknown'], dir)
    assert.equal(badFw.code, 1)
    assert.match(badFw.stderr, /Invalid framework/)

    const badCmd = await execCli(['bogus'], dir)
    assert.equal(badCmd.code, 1)
    assert.match(badCmd.stderr, /Unknown command/)

    const missing = await execCli(['validate', '--schema', './missing.ts'], dir)
    assert.equal(missing.code, 1)
    assert.match(missing.stderr, /Schema file not found/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI loads defineSyncConfig() default export seamlessly for validate and init', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-cli-definecfg-'))
  try {
    const schemaImport = pathToFileURL(join(process.cwd(), 'src/core/schema.ts')).href
    const configImport = pathToFileURL(join(process.cwd(), 'src/core/config.ts')).href
    writeFileSync(join(dir, 'sync.config.ts'), [
      `import { defineSchema, Type } from ${JSON.stringify(schemaImport)}`,
      `import { defineSyncConfig } from ${JSON.stringify(configImport)}`,
      `export const schema = defineSchema({ Task: { title: Type.String, done: Type.Bool } })`,
      `export default defineSyncConfig({ schema, framework: 'vinext', binding: 'TASKS_DB', dbName: 'tasks-pwa', replica: 'partial' })`,
    ].join('\n'))

    const val = await execCli(['validate'], dir)
    assert.equal(val.code, 0, val.stderr)
    assert.match(val.stdout, /entities: 1, constraints: 0/)

    const init = await execCli(['init'], dir)
    assert.equal(init.code, 0, init.stderr)
    assert.match(readFileSync(join(dir, 'app', 'api', 'sync', 'route.ts'), 'utf8'), /env\["TASKS_DB"\]/)
    assert.match(readFileSync(join(dir, 'app', 'sync-sw.ts'), 'utf8'), /dbName: "tasks-pwa"/)
    const clientCode = readFileSync(join(dir, 'lib', 'sync.ts'), 'utf8')
    assert.ok(clientCode.startsWith(`'use client';\n`))
    assert.match(clientCode, /import syncConfig from "\.\.\/sync\.config\.ts"/)
    assert.match(clientCode, /createTypedSyncHooks\(syncConfig\)/)
    assert.match(init.stdout, /Client hooks:/)

    // `generate client --out` computes nested POSIX relative imports to sync.config.ts.
    const nested = await execCli(['generate', 'client', '--out', 'src/lib/sync.ts'], dir)
    assert.equal(nested.code, 0, nested.stderr)
    assert.match(readFileSync(join(dir, 'src', 'lib', 'sync.ts'), 'utf8'), /import syncConfig from "\.\.\/\.\.\/sync\.config\.ts"/)

    // `--no-client` skips generating lib/sync.ts during vinext init.
    const noClient = await execCli([
      'init', '--no-client', '--no-sw', '--sql-out', 'nc.sql', '--endpoint-out', 'nc.ts', '--client-out', 'skipped/sync.ts',
    ], dir)
    assert.equal(noClient.code, 0, noClient.stderr)
    assert.ok(!existsSync(join(dir, 'skipped', 'sync.ts')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
