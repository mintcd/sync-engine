import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import type { D1Database } from '@cloudflare/workers-types'
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import { createQueryBuilder } from '@mintcd/sync-engine/database'
import { createSyncEngine } from '@mintcd/sync-engine'
import { HttpSyncClient, SyncHttpError } from '@mintcd/sync-engine/client'
import { D1RemoteStorage, IndexedDBLocalStorage } from '@mintcd/sync-engine/storage'
import { generateClientHooks, generateD1Migration, generateEndpoint, generateServiceWorker } from '@mintcd/sync-engine/compiler'
import { createMemoryIDBFactory, MemoryIDBKeyRange } from '../testing/idb.ts'
import { localWorker } from '../testing/miniflare.ts'

const company = defineSchema({
  Employee: { manager: 'Employee', worksIn: 'Department', salary: Type.Int },
  Department: { secretary: 'Employee', departmentName: Type.String },
}, ({ Employee, Department }) => [
  equal(Employee.manager.worksIn, Employee.worksIn),
  equal(Department.secretary.worksIn, Department),
  lessThanOrEqual(Employee.salary, Employee.manager.salary),
])

test('generateEndpoint emits a vinext App Router POST handler using cloudflare:workers env', () => {
  const code = generateEndpoint(company, {
    binding: 'MY_DB',
    framework: 'vinext',
    authorizeModule: './auth.ts',
  })
  assert.match(code, /import \{ env \} from "cloudflare:workers"/)
  assert.match(code, /import \{ authorize \} from "\.\/auth\.ts"/)
  assert.match(code, /export async function POST\(request\)/)
  assert.match(code, /env\["MY_DB"\]/)
  assert.match(code, /\{ path: null \}/)
  assert.match(code, /lessThanOrEqual\(entities\["Employee"\]\["salary"\], entities\["Employee"\]\["manager"\]\["salary"\]\)/)
})

test('generateClientHooks emits a use-client vinext hooks module exporting SyncProvider and typed hooks', () => {
  const code = generateClientHooks({ configModule: '../sync.config.ts' })
  assert.ok(code.startsWith(`'use client';\n`), 'directive must appear on line 1')
  assert.match(code, /import syncConfig from "\.\.\/sync\.config\.ts"/)
  assert.match(code, /import \{ createTypedSyncHooks \} from "@mintcd\/sync-engine\/react"/)
  assert.match(code, /SyncProvider,/)
  assert.match(code, /useSyncEngine,/)
  assert.match(code, /useLiveQuery,/)
  assert.match(code, /useDatabase,/)
  assert.match(code, /useSyncStatus,/)
  assert.match(code, /createTypedSyncHooks\(syncConfig\)/)
})

test('generateServiceWorker emits a browser-bundleable Service Worker for vinext and cloudflare-worker', async () => {
  const vinextSw = generateServiceWorker(company, {
    framework: 'vinext',
    dbName: 'acme-pwa',
    replica: 'partial',
  })
  assert.match(vinextSw, /import \{ attachSyncWorker \} from "@mintcd\/sync-engine\/worker"/)
  assert.match(vinextSw, /endpoint: "\/api\/sync"/)
  assert.match(vinextSw, /dbName: "acme-pwa"/)
  assert.match(vinextSw, /credentials: "same-origin"/)

  // Verify the generated Service Worker bundles cleanly for the browser with zero Node imports.
  const workDir = mkdtempSync(join(tmpdir(), 'sync-engine-sw-'))
  try {
    const swFile = join(workDir, 'sync-sw.ts')
    writeFileSync(swFile, vinextSw)
    const bundled = await build({
      entryPoints: [swFile],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      absWorkingDir: process.cwd(),
      alias: {
        '@mintcd/sync-engine/schema': join(process.cwd(), 'src/core/schema.ts'),
        '@mintcd/sync-engine/worker': join(process.cwd(), 'src/worker/index.ts'),
      },
    })
    assert.ok(bundled.outputFiles[0].text.length > 0)
    assert.doesNotMatch(bundled.outputFiles[0].text, /node:/)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('bundled Cloudflare Worker serves two SyncEngine IndexedDB replicas over HTTP + D1', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'sync-engine-worker-'))
  const mfScript = (() => {
    const authFile = join(workDir, 'authorize.ts')
    writeFileSync(authFile, [
      `export function authorize(request, operation) {`,
      `  return request.headers.get('x-api-key') === 'secret-token' && operation.scope === 'acme';`,
      `}`,
    ].join('\n'))

    const workerFile = join(workDir, 'worker.ts')
    writeFileSync(workerFile, generateEndpoint(company, {
      binding: 'DB',
      framework: 'cloudflare-worker',
      path: '/sync',
      authorizeModule: './authorize.ts',
    }))
    return workerFile
  })()

  try {
    const bundled = await build({
      entryPoints: [mfScript],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2022',
      write: false,
      mainFields: ['module', 'main'],
      conditions: ['workerd', 'worker', 'browser', 'import'],
      absWorkingDir: process.cwd(),
      alias: {
        '@mintcd/sync-engine/schema': join(process.cwd(), 'src/core/schema.ts'),
        '@mintcd/sync-engine/storage': join(process.cwd(), 'src/storage/index.ts'),
        '@mintcd/sync-engine/server': join(process.cwd(), 'src/server/endpoint.ts'),
      },
    })
    const scriptText = bundled.outputFiles[0].text
    const mf = localWorker(scriptText)

    try {
      // Apply generated SQL migration directly to D1.
      const d1 = await mf.getD1Database('DB') as unknown as D1Database
      const migration = generateD1Migration(company)
      assert.ok(migration.includes('CREATE TABLE IF NOT EXISTS "app_Employee"'))
      const remoteStorage = new D1RemoteStorage(d1, company)
      await remoteStorage.initialize()

      const dispatch: typeof fetch = (input, init) =>
        mf.dispatchFetch(input as string, init as Parameters<typeof mf.dispatchFetch>[1]) as unknown as Promise<Response>

      // 1. Authorization & HTTP guard checks.
      const badMethod = await dispatch('http://localhost/sync', { method: 'GET' })
      assert.equal(badMethod.status, 405)

      const wrongPath = await dispatch('http://localhost/other', { method: 'POST', body: new Uint8Array([1]) })
      assert.equal(wrongPath.status, 404)

      const badBody = await dispatch('http://localhost/sync', { method: 'POST', body: new Uint8Array([99, 1, 2]) })
      assert.equal(badBody.status, 400)

      const unauthClient = new HttpSyncClient('http://localhost/sync', {
        fetch: (url, init) => dispatch(url, init),
      })
      const qb = createQueryBuilder(company)
      await assert.rejects(
        () => unauthClient.query('acme', qb.from('Employee').select().toQuery()),
        err => err instanceof SyncHttpError && err.status === 403,
      )

      // 2. Two independent IndexedDB SyncEngine replicas (phone & laptop) sync through the bundled Worker!
      const authClient = new HttpSyncClient('http://localhost/sync', {
        fetch: (url, init) => dispatch(url, init),
        headers: () => ({ 'x-api-key': 'secret-token' }),
      })

      const idb = createMemoryIDBFactory()
      const phone = createSyncEngine({
        schema: company,
        scope: 'acme',
        local: new IndexedDBLocalStorage(company, {
          name: 'phone-e2e', replica: 'complete', replicaId: 'phone', indexedDB: idb, keyRange: MemoryIDBKeyRange,
        }),
        remote: authClient,
      })
      const laptop = createSyncEngine({
        schema: company,
        scope: 'acme',
        local: new IndexedDBLocalStorage(company, {
          name: 'laptop-e2e', replica: 'complete', replicaId: 'laptop', indexedDB: idb, keyRange: MemoryIDBKeyRange,
        }),
        remote: authClient,
      })

      await phone.initialize()
      await laptop.initialize()

      const allDepts = qb.from('Department').select().toStream('all-depts')
      const allEmps = qb.from('Employee').select().toStream('all-emps')
      await phone.subscribe(allDepts)
      await phone.subscribe(allEmps)
      await laptop.subscribe(allDepts)
      await laptop.subscribe(allEmps)

      // Phone seeds cyclic company offline and syncs to Worker.
      const seedRes = await phone.database.transaction(tx => {
        tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
        tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
        tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
      })
      assert.equal(seedRes.ok, true)
      await phone.sync()

      // Laptop pulls seed, then BOTH phone and laptop make disjoint edits offline!
      await laptop.sync()
      assert.equal((await laptop.database.from('Employee').select().whereId('sam').exec()).rows[0].values.salary, 70)

      // Phone updates Sam's salary (70 -> 82); Laptop inserts Bob (salary 90) and updates Sam's manager (ada -> bob)!
      await phone.database.from('Employee').update({ salary: 82 }).whereId('sam').exec()
      await laptop.database.transaction(tx => {
        tx.from('Employee').insert('bob', { manager: 'ada', worksIn: 'sales', salary: 90 })
        tx.from('Employee').update({ manager: 'bob' }).whereId('sam')
      })

      // Push both and sync both to quiescence!
      await phone.sync()
      await laptop.sync()
      await phone.sync()

      // Quiescent convergence: phone, laptop, and remote Worker agree identically!
      const phoneEmps = (await phone.database.from('Employee').select().exec()).rows
      const laptopEmps = (await laptop.database.from('Employee').select().exec()).rows
      const remoteEmps = (await authClient.query('acme', qb.from('Employee').select().toQuery())).rows

      assert.deepEqual(phoneEmps, remoteEmps)
      assert.deepEqual(laptopEmps, remoteEmps)
      const sam = phoneEmps.find(r => r.id === 'sam')!
      assert.equal(sam.values.salary, 82)
      assert.equal(sam.values.manager, 'bob')
      assert.equal(phone.status().pendingCount, 0)
      assert.equal(laptop.status().pendingCount, 0)

      phone.close()
      laptop.close()
    } finally {
      await mf.dispose()
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})
