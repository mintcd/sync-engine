import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import type { D1Database } from '@cloudflare/workers-types'
import { generateEndpoint, generateServiceWorker } from '../../src/compiler/index.ts'
import { createQueryBuilder } from '../../src/core/database.ts'
import { createSyncEngine } from '../../src/core/engine.ts'
import { HttpSyncClient, SyncHttpError } from '../../src/client/remote.ts'
import { D1RemoteStorage, IndexedDBLocalStorage } from '../../src/storage/index.ts'
import { createMemoryIDBFactory, MemoryIDBKeyRange } from '../../src/testing/idb.ts'
import syncConfig, { schema } from './sync.config.ts'

const exampleDir = dirname(fileURLToPath(import.meta.url))
const rootDir = join(exampleDir, '..', '..')
const checkMode = process.argv.includes('--check')

const aliases = {
  '@mintcd/sync-engine': join(rootDir, 'src/index.ts'),
  '@mintcd/sync-engine/schema': join(rootDir, 'src/core/schema.ts'),
  '@mintcd/sync-engine/projection': join(rootDir, 'src/core/projection.ts'),
  '@mintcd/sync-engine/query': join(rootDir, 'src/core/query.ts'),
  '@mintcd/sync-engine/mutation': join(rootDir, 'src/core/mutation.ts'),
  '@mintcd/sync-engine/database': join(rootDir, 'src/core/database.ts'),
  '@mintcd/sync-engine/storage': join(rootDir, 'src/storage/index.ts'),
  '@mintcd/sync-engine/client': join(rootDir, 'src/client/remote.ts'),
  '@mintcd/sync-engine/server': join(rootDir, 'src/server/endpoint.ts'),
  '@mintcd/sync-engine/worker': join(rootDir, 'src/worker/index.ts'),
  '@mintcd/sync-engine/compiler': join(rootDir, 'src/compiler/index.ts'),
}

async function bundleAssets() {
  const workDir = mkdtempSync(join(tmpdir(), 'company-pwa-'))
  try {
    // 1. Generate the sync endpoint and Service Worker from sync.config.ts.
    const syncEndpointFile = join(workDir, 'sync-endpoint.ts')
    writeFileSync(syncEndpointFile, generateEndpoint(schema, {
      binding: syncConfig.binding,
      framework: 'cloudflare-worker',
      path: syncConfig.path,
      authorizeModule: join(exampleDir, 'authorize.ts'),
    }))

    const swFile = join(workDir, 'sync-sw.ts')
    writeFileSync(swFile, generateServiceWorker(schema, {
      framework: 'cloudflare-worker',
      dbName: `${syncConfig.dbName}:demo-user`,
      endpoint: syncConfig.endpoint,
      replica: syncConfig.replica,
    }))

    const [appBuild, swBuild] = await Promise.all([
      build({
        entryPoints: [join(exampleDir, 'app.ts')],
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        write: false,
        alias: aliases,
      }),
      build({
        entryPoints: [swFile],
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        write: false,
        alias: aliases,
      }),
    ])

    const html = readFileSync(join(exampleDir, 'index.html'), 'utf8')
    const appJs = appBuild.outputFiles[0].text
    const swJs = swBuild.outputFiles[0].text

    // 2. Wrap the generated /sync Worker with static asset routes and a demo /login cookie route.
    const entryFile = join(workDir, 'dev-worker.ts')
    writeFileSync(entryFile, [
      `import syncWorker from './sync-endpoint.ts';`,
      `const HTML = ${JSON.stringify(html)};`,
      `const APP_JS = ${JSON.stringify(appJs)};`,
      `const SW_JS = ${JSON.stringify(swJs)};`,
      `export default {`,
      `  async fetch(request, env) {`,
      `    const url = new URL(request.url);`,
      `    if (request.method === 'GET' && url.pathname === '/') {`,
      `      return new Response(HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });`,
      `    }`,
      `    if (request.method === 'GET' && url.pathname === '/app.js') {`,
      `      return new Response(APP_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8' } });`,
      `    }`,
      `    if (request.method === 'GET' && url.pathname === '/sync-sw.js') {`,
      `      return new Response(SW_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8' } });`,
      `    }`,
      `    if (request.method === 'POST' && url.pathname === '/login') {`,
      `      const body = await request.json().catch(() => ({ scope: 'acme' }));`,
      `      const scope = typeof body.scope === 'string' && body.scope ? body.scope : 'acme';`,
      `      return new Response(JSON.stringify({ ok: true, scope }), {`,
      `        headers: {`,
      `          'content-type': 'application/json',`,
      `          'set-cookie': 'sync_demo_scope=' + encodeURIComponent(scope) + '; HttpOnly; SameSite=Lax; Path=/',`,
      `        },`,
      `      });`,
      `    }`,
      `    return syncWorker.fetch(request, env);`,
      `  },`,
      `};`,
    ].join('\n'))

    const workerBuild = await build({
      entryPoints: [entryFile],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2022',
      write: false,
      mainFields: ['module', 'main'],
      conditions: ['workerd', 'worker', 'browser', 'import'],
      alias: aliases,
    })

    return workerBuild.outputFiles[0].text
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

async function runSelfCheck(mf: Miniflare) {
  const dispatch = (input: string, init?: RequestInit) =>
    mf.dispatchFetch(input, init as Parameters<typeof mf.dispatchFetch>[1]) as unknown as Promise<Response>

  // 1. Verify HTML, bundled browser app, and bundled Service Worker all serve 200.
  assert.equal((await dispatch('http://localhost/')).status, 200)
  assert.equal((await dispatch('http://localhost/app.js')).status, 200)
  assert.equal((await dispatch('http://localhost/sync-sw.js')).status, 200)

  // 2. Verify fail-closed auth rejects unauthenticated /sync calls with 403.
  const qb = createQueryBuilder(schema)
  const anon = new HttpSyncClient('http://localhost/sync', { fetch: dispatch })
  await assert.rejects(
    () => anon.query('acme', qb.from('Employee').select().toQuery()),
    err => err instanceof SyncHttpError && err.status === 403,
  )

  // 3. Log in to receive the HttpOnly cookie and run a 2-device sync + cross-row constraint check!
  const login = await dispatch('http://localhost/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'acme' }),
  })
  assert.equal(login.status, 200)
  const setCookie = login.headers.get('set-cookie') ?? ''
  const cookieHeader = setCookie.split(';')[0]
  assert.match(cookieHeader, /^sync_demo_scope=acme$/)

  const authed = new HttpSyncClient('http://localhost/sync', {
    fetch: dispatch,
    headers: () => ({ cookie: cookieHeader }),
  })

  const idb = createMemoryIDBFactory()
  const dev1 = createSyncEngine({
    schema,
    scope: 'acme',
    local: new IndexedDBLocalStorage(schema, {
      name: 'example-dev1', replica: 'partial', replicaId: 'dev1', indexedDB: idb, keyRange: MemoryIDBKeyRange,
    }),
    remote: authed,
  })
  const dev2 = createSyncEngine({
    schema,
    scope: 'acme',
    local: new IndexedDBLocalStorage(schema, {
      name: 'example-dev2', replica: 'partial', replicaId: 'dev2', indexedDB: idb, keyRange: MemoryIDBKeyRange,
    }),
    remote: authed,
  })

  await dev1.initialize()
  await dev2.initialize()
  await dev1.subscribe(qb.from('Department').select().toStream('d'))
  await dev1.subscribe(qb.from('Employee').select().toStream('e'))
  await dev2.subscribe(qb.from('Department').select().toStream('d'))
  await dev2.subscribe(qb.from('Employee').select().toStream('e'))

  // Cyclic seed on device 1 -> sync to Worker D1 -> pull onto device 2.
  const seeded = await dev1.database.transaction(tx => {
    tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
    tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
    tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
  })
  assert.equal(seeded.ok, true)
  await dev1.sync()
  await dev2.sync()

  // Device 2 raises Sam 70 -> 85; invalid Ada -> 60 is rejected by Sam.salary <= Ada.salary!
  assert.equal((await dev2.database.from('Employee').update({ salary: 85 }).whereId('sam').exec()).ok, true)
  const bad = await dev2.database.from('Employee').update({ salary: 60 }).whereId('ada').exec()
  assert.equal(bad.ok, false)

  await dev2.sync()
  await dev1.sync()

  const dev1Sam = (await dev1.database.from('Employee').select().whereId('sam').exec()).rows[0]
  assert.equal(dev1Sam.values.salary, 85)
  assert.equal(dev1Sam.rev, 2)

  dev1.close()
  dev2.close()
  console.log('company-pwa example self-check passed: HTML/JS/SW served, cookie auth enforced, 2 devices converged on D1.')
}

const workerScript = await bundleAssets()
const mf = new Miniflare({
  cf: false,
  telemetry: { enabled: false },
  enableDevRegistry: false,
  ...(checkMode ? {} : { host: '127.0.0.1', port: 8787 }),
  workers: [{
    config: {
      name: 'company-pwa',
      compatibilityDate: '2026-12-01',
      manifest: {
        mainModule: 'index.mjs',
        modules: { 'index.mjs': { type: 'esm', contents: workerScript } },
      },
      env: { DB: { type: 'd1', id: 'DB' } },
    },
  }],
})

const d1 = await mf.getD1Database('DB') as unknown as D1Database
await new D1RemoteStorage(d1, schema).initialize()

if (checkMode) {
  try {
    await runSelfCheck(mf)
  } finally {
    await mf.dispose()
  }
} else {
  const url = await mf.ready
  console.log(`Company PWA example running at ${url.origin}`)
  console.log('Open two browser tabs, toggle Offline in DevTools, and test live sync & rollbacks.')
  process.on('SIGINT', async () => {
    await mf.dispose()
    process.exit(0)
  })
}
