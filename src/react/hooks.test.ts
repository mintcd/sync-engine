import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import type { D1Database } from '@cloudflare/workers-types'
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import { createDatabase } from '@mintcd/sync-engine/database'
import {
  canonicalQueryKey, createSyncEngine, defineSyncConfig,
} from '@mintcd/sync-engine'
import {
  accountDbName, createBrowserEngineRegistry, DirectSyncTransport,
} from '@mintcd/sync-engine/client'
import { D1RemoteStorage, IndexedDBLocalStorage } from '@mintcd/sync-engine/storage'
import {
  createSyncReactHooks, type ReactContextLike, type ReactElementLike, type ReactHooksLike,
} from '@mintcd/sync-engine/react/hooks'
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

const syncConfig = defineSyncConfig({
  schema: company,
  framework: 'vinext',
  binding: 'DB',
  endpoint: '/api/sync',
  dbName: 'company-app',
  replica: 'partial',
})

type TestContext<T> = ReactContextLike<T> & {
  value: T
  readonly defaultValue: T
  readonly subscribers: Set<() => void>
}

type ProviderElement = ReactElementLike & {
  readonly $$provider: true
  readonly ctx: TestContext<unknown>
  readonly value: unknown
  readonly children: unknown
}

// Minimal spec-faithful React 18/19 runtime supporting multiple components, Context, SSR, and useSyncExternalStore.
function createReactRuntime(isServer = false) {
  type Fiber = {
    readonly slots: unknown[]
    readonly effectCleanups: Map<number, () => void>
    readonly storeCleanups: Map<number, () => void>
    readonly contextCleanups: Set<() => void>
    readonly pendingEffects: { idx: number, effect: () => void | (() => void) }[]
    cursor: number
    scheduleRerender: () => void
  }

  let activeFiber: Fiber | undefined

  function currentFiber(): Fiber {
    if (!activeFiber) throw new Error('Hook called outside render')
    return activeFiber
  }

  function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
    if (!prev || !next || prev.length !== next.length) return true
    return prev.some((v, i) => !Object.is(v, next[i]))
  }

  const react: ReactHooksLike = {
    useState<T>(initial: T | (() => T)) {
      const f = currentFiber()
      const idx = f.cursor++
      if (f.slots[idx] === undefined) {
        f.slots[idx] = { value: typeof initial === 'function' ? (initial as () => T)() : initial }
      }
      const cell = f.slots[idx] as { value: T }
      const setState = (next: T | ((prev: T) => T)) => {
        const computed = typeof next === 'function' ? (next as (prev: T) => T)(cell.value) : next
        if (Object.is(computed, cell.value)) return
        cell.value = computed
        f.scheduleRerender()
      }
      return [cell.value, setState] as const
    },
    useRef<T>(initial: T) {
      const f = currentFiber()
      const idx = f.cursor++
      if (f.slots[idx] === undefined) f.slots[idx] = { current: initial }
      return f.slots[idx] as { current: T }
    },
    useMemo<T>(factory: () => T, deps: readonly unknown[]) {
      const f = currentFiber()
      const idx = f.cursor++
      const prev = f.slots[idx] as { deps: readonly unknown[], value: T } | undefined
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory()
        f.slots[idx] = { deps, value }
        return value
      }
      return prev.value
    },
    useEffect(effect, deps) {
      const f = currentFiber()
      const idx = f.cursor++
      if (isServer) return
      const prev = f.slots[idx] as { deps?: readonly unknown[] } | undefined
      if (!prev || depsChanged(prev.deps, deps)) {
        f.slots[idx] = { deps }
        f.pendingEffects.push({ idx, effect })
      }
    },
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ): T {
      const f = currentFiber()
      const idx = f.cursor++
      if (isServer) return (getServerSnapshot ?? getSnapshot)()
      const prev = f.slots[idx] as { subscribe: typeof subscribe, snap: T } | undefined
      const snap = getSnapshot()
      if (!prev || prev.subscribe !== subscribe) {
        f.storeCleanups.get(idx)?.()
        const unsub = subscribe(() => {
          const nextSnap = getSnapshot()
          const cell = f.slots[idx] as { subscribe: typeof subscribe, snap: T }
          if (!Object.is(cell.snap, nextSnap)) {
            cell.snap = nextSnap
            f.scheduleRerender()
          }
        })
        f.storeCleanups.set(idx, unsub)
      }
      f.slots[idx] = { subscribe, snap }
      return snap
    },
    createContext<T>(defaultValue: T): ReactContextLike<T> {
      const ctx: TestContext<T> = {
        defaultValue,
        value: defaultValue,
        subscribers: new Set(),
        Provider: null as unknown,
      }
      ;(ctx as { Provider: unknown }).Provider = { $$providerToken: true, ctx }
      return ctx
    },
    useContext<T>(context: ReactContextLike<T>): T {
      const f = currentFiber()
      const ctx = context as TestContext<T>
      if (!isServer) {
        const listener = f.scheduleRerender
        if (!ctx.subscribers.has(listener)) {
          ctx.subscribers.add(listener)
          f.contextCleanups.add(() => ctx.subscribers.delete(listener))
        }
      }
      return ctx.value
    },
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): ReactElementLike {
      if (typeof type === 'object' && type !== null && (type as { $$providerToken?: boolean }).$$providerToken) {
        const ctx = (type as { ctx: TestContext<unknown> }).ctx
        const el: ProviderElement = {
          type,
          props: props ?? {},
          key: null,
          $$provider: true,
          ctx,
          value: props?.value,
          children: children.length <= 1 ? children[0] : children,
        }
        return el
      }
      return { type, props: { ...(props ?? {}), children }, key: null }
    },
  }

  function mount<Props, Result>(renderFn: (props: Props) => Result) {
    let currentProps!: Props
    let lastResult!: Result
    let renderCount = 0
    let mounted = false
    let scheduled = false
    let providedCtx: TestContext<unknown> | undefined

    const fiber: Fiber = {
      slots: [],
      effectCleanups: new Map(),
      storeCleanups: new Map(),
      contextCleanups: new Set(),
      pendingEffects: [],
      cursor: 0,
      scheduleRerender() {
        if (scheduled || !mounted) return
        scheduled = true
        queueMicrotask(() => {
          scheduled = false
          if (mounted) rerender(currentProps)
        })
      },
    }

    function flushEffects() {
      while (fiber.pendingEffects.length > 0) {
        const batch = fiber.pendingEffects.splice(0, fiber.pendingEffects.length)
        for (const { idx, effect } of batch) {
          fiber.effectCleanups.get(idx)?.()
          const cleanup = effect()
          if (typeof cleanup === 'function') fiber.effectCleanups.set(idx, cleanup)
          else fiber.effectCleanups.delete(idx)
        }
      }
    }

    function rerender(props: Props): Result {
      currentProps = props
      fiber.cursor = 0
      renderCount += 1
      const prevFiber = activeFiber
      activeFiber = fiber
      try {
        lastResult = renderFn(props)
      } finally {
        activeFiber = prevFiber
      }
      mounted = true
      if (typeof lastResult === 'object' && lastResult !== null && (lastResult as unknown as Partial<ProviderElement>).$$provider) {
        const el = lastResult as unknown as ProviderElement
        providedCtx = el.ctx
        if (!Object.is(el.ctx.value, el.value)) {
          el.ctx.value = el.value
          for (const notify of el.ctx.subscribers) notify()
        }
      }
      flushEffects()
      return lastResult
    }

    function unmount() {
      mounted = false
      for (const off of fiber.effectCleanups.values()) off()
      fiber.effectCleanups.clear()
      for (const off of fiber.storeCleanups.values()) off()
      fiber.storeCleanups.clear()
      for (const off of fiber.contextCleanups) off()
      fiber.contextCleanups.clear()
      if (providedCtx) {
        providedCtx.value = providedCtx.defaultValue
      }
    }

    return {
      render: rerender,
      get current() { return lastResult },
      get renderCount() { return renderCount },
      unmount,
    }
  }

  return { react, mount }
}

function createHookRenderer<Props, Result>(renderFn: (props: Props) => Result, isServer = false) {
  const rt = createReactRuntime(isServer)
  const mounted = rt.mount(renderFn)
  return {
    react: rt.react,
    render: mounted.render,
    get current() { return mounted.current },
    get renderCount() { return mounted.renderCount },
    unmount: mounted.unmount,
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('engine.watch() deduplicates queries, auto-subscribes partial streams, skips unrelated entities and avoids redundant emits', async () => {
  const mf = localWorker()
  const idb = createMemoryIDBFactory()
  try {
    const d1 = await mf.getD1Database('DB') as unknown as D1Database
    const remote = new D1RemoteStorage(d1, company)
    await remote.initialize()
    const adminDb = createDatabase(company, remote.driver('acme', { origin: 'admin' }))
    await adminDb.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
      tx.from('Department').insert('eng', { secretary: 'jo', departmentName: 'Engineering' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
      tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
      tx.from('Employee').insert('jo', { manager: 'jo', worksIn: 'eng', salary: 110 })
    })

    const local = new IndexedDBLocalStorage(company, {
      name: 'live-query-db',
      replica: 'partial',
      replicaId: 'phone-1',
      indexedDB: idb,
      keyRange: MemoryIDBKeyRange,
    })
    const engine = createSyncEngine({
      schema: company,
      scope: 'acme',
      local,
      remote: new DirectSyncTransport(remote),
    })
    await engine.initialize()

    // Order-independent canonical query keys deduplicate identical queries.
    const q1 = engine.watch(db => db.from('Employee').select().where('worksIn', '=', 'sales').where('salary', '>=', 70))
    const q2 = engine.watch(db => db.from('Employee').select().where('salary', '>=', 70).where('worksIn', '=', 'sales'))
    assert.equal(q1.key, q2.key)
    assert.equal(q1.key, canonicalQueryKey(q2.query))

    let emissions = 0
    const unsub1 = q1.subscribe(() => { emissions += 1 })

    // Auto-subscribe pulls the covering stream from real D1 and marks complete: true!
    await waitFor(() => q1.getSnapshot().complete && q1.getSnapshot().rows.length === 2)
    assert.deepEqual(q1.getSnapshot().rows.map(r => r.id), ['ada', 'sam'])
    const emissionsAfterBoot = emissions

    // Remote change to unrelated Department does NOT re-emit Employee live query!
    await adminDb.from('Department').update({ departmentName: 'Sales Global' }).whereId('sales').exec()
    await engine.sync()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(emissions, emissionsAfterBoot)

    // Remote change to Jo in 'eng' (outside 'sales' result) does NOT re-emit sales live query!
    await adminDb.from('Employee').update({ salary: 120 }).whereId('jo').exec()
    await engine.sync()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(emissions, emissionsAfterBoot)

    // Local optimistic edit to Sam immediately updates the live query!
    await engine.database.from('Employee').update({ salary: 85 }).whereId('sam').exec()
    await waitFor(() => q1.getSnapshot().rows.find(r => r.id === 'sam')?.values.salary === 85)
    assert.equal(emissions, emissionsAfterBoot + 1)

    unsub1()
    q2.close()
    engine.close()
  } finally {
    await mf.dispose()
  }
})

test('BrowserEngineRegistry shares engines by ref-count and isolates accounts cleanly', async () => {
  const mf = localWorker()
  const idb = createMemoryIDBFactory()
  const registry = createBrowserEngineRegistry()
  try {
    const d1 = await mf.getD1Database('DB') as unknown as D1Database
    const remote = new D1RemoteStorage(d1, company)
    await remote.initialize()
    const transport = new DirectSyncTransport(remote)

    const a1 = registry.acquire(syncConfig, {
      scope: 'acme', account: 'alice', autoSync: false, serviceWorker: false,
      indexedDB: idb, keyRange: MemoryIDBKeyRange, remote: transport,
    })
    const a2 = registry.acquire(syncConfig, {
      scope: 'acme', account: 'alice', autoSync: false, serviceWorker: false,
      indexedDB: idb, keyRange: MemoryIDBKeyRange, remote: transport,
    })
    assert.strictEqual(a1.engine, a2.engine)
    assert.equal(registry.size(), 1)
    assert.equal(accountDbName(syncConfig.dbName, 'alice'), 'company-app:alice')

    await a1.ready
    await a1.engine.database.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'ada', departmentName: 'Sales' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
    })

    // Different account gets an isolated IndexedDB with zero rows from Alice.
    const bob = registry.acquire(syncConfig, {
      scope: 'acme', account: 'bob', autoSync: false, serviceWorker: false,
      indexedDB: idb, keyRange: MemoryIDBKeyRange, remote: transport,
    })
    await bob.ready
    assert.equal(registry.size(), 2)
    assert.deepEqual((await bob.engine.database.from('Employee').select().exec()).rows, [])

    a1.release()
    assert.equal(registry.size(), 2) // a2 still holds Alice's engine
    a2.release()
    assert.equal(registry.size(), 1) // Alice closed cleanly
    bob.release()
    assert.equal(registry.size(), 0)
  } finally {
    registry.clear()
    await mf.dispose()
  }
})

test('React useSyncEngine and useLiveQuery are SSR-safe, reactive on writes/syncs, and switch filters/accounts cleanly', async () => {
  const mf = localWorker()
  const idb = createMemoryIDBFactory()
  const registry = createBrowserEngineRegistry()
  try {
    const d1 = await mf.getD1Database('DB') as unknown as D1Database
    const remote = new D1RemoteStorage(d1, company)
    await remote.initialize()
    const adminDb = createDatabase(company, remote.driver('acme', { origin: 'admin' }))
    await adminDb.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
      tx.from('Department').insert('eng', { secretary: 'jo', departmentName: 'Engineering' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
      tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
      tx.from('Employee').insert('jo', { manager: 'jo', worksIn: 'eng', salary: 110 })
    })

    // 1. SSR render (no indexedDB): returns stable idle/loading snapshots without throwing.
    const ssrHarness = createHookRenderer(({ dept }: { dept: string }) => {
      const { useSyncEngine, useLiveQuery } = createSyncReactHooks(ssrHarness.react)
      const eng = useSyncEngine(syncConfig, { scope: 'acme', account: 'alice', registry })
      const list = useLiveQuery(eng, db => db.from('Employee').select().where('worksIn', '=', dept))
      return { eng, list }
    }, true)
    const ssrOut = ssrHarness.render({ dept: 'sales' })
    assert.equal(ssrOut.eng.ready, false)
    assert.equal(ssrOut.eng.status.state, 'idle')
    assert.equal(ssrOut.list.status, 'loading')
    assert.deepEqual(ssrOut.list.rows, [])
    await assert.rejects(() => ssrOut.eng.database.from('Employee').select().exec(), /not mounted/)

    // 2. Client render: mounts, auto-subscribes `sales`, updates live on local write & filter switch!
    const transport = new DirectSyncTransport(remote)
    const client = createHookRenderer(({ dept, account }: { dept: string, account: string }) => {
      const { useSyncEngine, useLiveQuery } = createSyncReactHooks(client.react)
      const eng = useSyncEngine(syncConfig, {
        scope: 'acme',
        account,
        registry,
        autoSync: false,
        serviceWorker: false,
        indexedDB: idb,
        keyRange: MemoryIDBKeyRange,
        remote: transport,
      })
      const list = useLiveQuery(eng, db => db.from('Employee').select().where('worksIn', '=', dept))
      return { eng, list }
    })

    client.render({ dept: 'sales', account: 'alice' })
    await waitFor(() => client.current.eng.ready && client.current.list.complete)
    assert.deepEqual(client.current.list.rows.map(r => r.id), ['ada', 'sam'])

    // Re-rendering with the same `dept` and an inline callback does NOT loop or tear down the query!
    const countBefore = client.renderCount
    client.render({ dept: 'sales', account: 'alice' })
    assert.equal(client.renderCount, countBefore + 1)

    // Optimistic write updates live query automatically.
    await client.current.eng.database.from('Employee').update({ salary: 88 }).whereId('sam').exec()
    await waitFor(() => client.current.list.rows.find(r => r.id === 'sam')?.values.salary === 88)
    assert.equal(client.current.eng.status.pendingCount, 1)

    // Switching filter prop `sales -> eng` dynamically subscribes and loads Engineering!
    client.render({ dept: 'eng', account: 'alice' })
    await waitFor(() => client.current.list.complete && client.current.list.rows.some(r => r.id === 'jo'))
    assert.deepEqual(client.current.list.rows.map(r => r.id), ['jo'])

    // Switching account `alice -> bob` cleanly releases Alice's engine and isolates Bob!
    client.render({ dept: 'sales', account: 'bob' })
    await waitFor(() => client.current.eng.ready && client.current.list.complete)
    assert.equal(client.current.eng.status.pendingCount, 0)
    assert.equal(client.current.list.rows.find(r => r.id === 'sam')?.values.salary, 70)

    client.unmount()
    assert.equal(registry.size(), 0)
  } finally {
    registry.clear()
    await mf.dispose()
  }
})

test('createTypedSyncHooks provides SyncProvider with SW registration and re-render isolation across child hooks', async () => {
  const mf = localWorker()
  const idb = createMemoryIDBFactory()
  const registry = createBrowserEngineRegistry()
  const swRegistrations: { url: string, opts?: { type?: string } }[] = []
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      serviceWorker: {
        register: (url: string, opts?: { type?: string }) => {
          swRegistrations.push({ url, opts })
          return Promise.resolve({})
        },
      },
    },
  })

  try {
    const d1 = await mf.getD1Database('DB') as unknown as D1Database
    const remote = new D1RemoteStorage(d1, company)
    await remote.initialize()
    const adminDb = createDatabase(company, remote.driver('acme', { origin: 'admin' }))
    await adminDb.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
      tx.from('Department').insert('eng', { secretary: 'jo', departmentName: 'Engineering' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
      tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
      tx.from('Employee').insert('jo', { manager: 'jo', worksIn: 'eng', salary: 110 })
    })

    const rt = createReactRuntime(false)
    const { createTypedSyncHooks } = createSyncReactHooks(rt.react)
    const { SyncProvider, useDatabase, useLiveQuery, useSyncStatus, useSyncEngine } = createTypedSyncHooks(syncConfig)

    // 1. Calling typed hooks outside <SyncProvider> throws a clear message.
    assert.throws(() => rt.mount(() => useDatabase()).render(undefined), /useDatabase\(\) must be called inside <SyncProvider>/)
    assert.throws(() => rt.mount(() => useSyncStatus()).render(undefined), /useSyncStatus\(\) must be called inside <SyncProvider>/)
    assert.throws(() => rt.mount(() => useSyncEngine()).render(undefined), /useSyncEngine\(\) must be called inside <SyncProvider>/)
    assert.throws(
      () => rt.mount(() => useLiveQuery(db => db.from('Employee').select())).render(undefined),
      /useLiveQuery\(\) must be called inside <SyncProvider>/,
    )

    // 2. Mount <SyncProvider> (auto-registers '/sync-sw.js') + 3 independent child components.
    const transport = new DirectSyncTransport(remote)
    const provider = rt.mount(SyncProvider)
    provider.render({
      scope: 'acme',
      account: 'alice',
      registry,
      autoSync: false,
      serviceWorker: false,
      indexedDB: idb,
      keyRange: MemoryIDBKeyRange,
      remote: transport,
    })
    assert.deepEqual(swRegistrations, [{ url: '/sync-sw.js', opts: { type: 'module' } }])

    const salesList = rt.mount(({ dept }: { dept: string }) =>
      useLiveQuery(db => db.from('Employee').select().where('worksIn', '=', dept)),
    )
    const raiseButton = rt.mount(() => useDatabase())
    const syncBadge = rt.mount(() => useSyncStatus())

    salesList.render({ dept: 'sales' })
    raiseButton.render(undefined)
    syncBadge.render(undefined)

    await waitFor(() => syncBadge.current.ready && salesList.current.complete && salesList.current.rows.length === 2)
    // Allow any final mount microtasks to settle before measuring isolation.
    await new Promise(resolve => setTimeout(resolve, 25))

    const providerBefore = provider.renderCount
    const salesBefore = salesList.renderCount
    const buttonBefore = raiseButton.renderCount
    const badgeBefore = syncBadge.renderCount

    // 3. Unrelated remote edit + full sync(): ONLY <SyncBadge> re-renders (idle -> syncing -> idle & confirmedSeq++)!
    await adminDb.from('Department').update({ departmentName: 'Global Sales' }).whereId('sales').exec()
    const seqBefore = syncBadge.current.status.confirmedSeq
    await syncBadge.current.sync()
    await waitFor(() => syncBadge.current.status.confirmedSeq > seqBefore && syncBadge.current.status.state === 'idle')
    await new Promise(resolve => setTimeout(resolve, 25))

    assert.ok(syncBadge.renderCount > badgeBefore, 'useSyncStatus component should re-render on sync status updates')
    assert.equal(provider.renderCount, providerBefore, '<SyncProvider> must NOT re-render on sync status updates')
    assert.equal(raiseButton.renderCount, buttonBefore, 'useDatabase() component must NOT re-render on sync status updates')
    assert.equal(salesList.renderCount, salesBefore, 'useLiveQuery() component must NOT re-render on status / unrelated entity updates')

    // 4. Local mutation via useDatabase() updates <SalesList> and <SyncBadge> without re-rendering <RaiseButton> or <SyncProvider>!
    await raiseButton.current.from('Employee').update({ salary: 85 }).whereId('sam').exec()
    await waitFor(() => salesList.current.rows.find(r => r.id === 'sam')?.values.salary === 85)
    assert.equal(salesList.renderCount, salesBefore + 1)
    assert.equal(raiseButton.renderCount, buttonBefore)
    assert.equal(provider.renderCount, providerBefore)
    assert.equal(syncBadge.current.status.pendingCount, 1)

    salesList.unmount()
    raiseButton.unmount()
    syncBadge.unmount()
    provider.unmount()
    assert.equal(registry.size(), 0)

    // 5. Passing swUrl={false} skips automatic Service Worker registration.
    const swCountBefore = swRegistrations.length
    const noSwProvider = rt.mount(SyncProvider)
    noSwProvider.render({
      scope: 'acme',
      account: 'alice',
      swUrl: false,
      registry,
      autoSync: false,
      serviceWorker: false,
      indexedDB: idb,
      keyRange: MemoryIDBKeyRange,
      remote: transport,
    })
    assert.equal(swRegistrations.length, swCountBefore)
    noSwProvider.unmount()
    assert.equal(registry.size(), 0)
  } finally {
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc)
    else delete (globalThis as Record<string, unknown>).navigator
    registry.clear()
    await mf.dispose()
  }
})

test('@mintcd/sync-engine/react bundles cleanly for browser/vinext with react as an external peer', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'sync-engine-react-'))
  try {
    const entry = join(workDir, 'app.ts')
    writeFileSync(entry, [
      `export { createTypedSyncHooks, useSyncEngine, useLiveQuery } from '@mintcd/sync-engine/react'`,
    ].join('\n'))
    const bundled = await build({
      entryPoints: [entry],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      external: ['react'],
      absWorkingDir: process.cwd(),
      alias: {
        '@mintcd/sync-engine/react': join(process.cwd(), 'src/react/index.ts'),
      },
    })
    const code = bundled.outputFiles[0].text
    assert.match(code, /from "react"/)
    assert.doesNotMatch(code, /node:/)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})
