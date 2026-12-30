import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { defineSchema, equal, lessThanOrEqual, Type } from '@mintcd/sync-engine/schema'
import { createDatabase, createQueryBuilder } from '@mintcd/sync-engine/database'
import {
  createSyncEngine, type BroadcastChannelLike, type ConflictEvent, type LockManagerLike,
  type ServiceWorkerBridge, type SyncUpdateEvent,
} from '@mintcd/sync-engine'
import { DirectSyncTransport } from '@mintcd/sync-engine/client'
import { D1RemoteStorage, IndexedDBLocalStorage } from '@mintcd/sync-engine/storage'
import {
  attachSyncWorker, syncScopeTag, type ServiceWorkerGlobalLike,
} from '@mintcd/sync-engine/worker'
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

// In-memory BroadcastChannel hub mimicking browser same-origin BroadcastChannel semantics
// (delivers to all *other* open channel handles on the same name).
function createChannelHub() {
  const peers = new Map<string, Set<BroadcastChannelLike>>()
  return (name: string): BroadcastChannelLike => {
    let set = peers.get(name)
    if (!set) {
      set = new Set()
      peers.set(name, set)
    }
    const handle: BroadcastChannelLike = {
      onmessage: null,
      postMessage(message: unknown) {
        for (const peer of set!) {
          if (peer === handle) continue
          const copy = structuredClone(message)
          queueMicrotask(() => peer.onmessage?.({ data: copy }))
        }
      },
      close() {
        set!.delete(handle)
      },
    }
    set.add(handle)
    return handle
  }
}

// In-memory exclusive Web Locks manager tracking concurrent-entry counts.
function createMemoryLocks() {
  const queues = new Map<string, Promise<unknown>>()
  let active = 0
  let maxConcurrent = 0
  const locks: LockManagerLike = {
    async request<T>(name: string, callback: () => Promise<T>): Promise<T> {
      const prev = queues.get(name) ?? Promise.resolve()
      let release!: () => void
      const next = new Promise<void>(resolve => { release = resolve })
      const tail = prev.then(() => next)
      queues.set(name, tail)
      await prev
      active += 1
      maxConcurrent = Math.max(maxConcurrent, active)
      try {
        return await callback()
      } finally {
        active -= 1
        release()
      }
    },
  }
  return { locks, getMaxConcurrent: () => maxConcurrent }
}

// Minimal mock ServiceWorkerGlobalScope capturing registered listeners and waitUntil promises.
function createMockWorkerGlobal() {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const workerGlobal: ServiceWorkerGlobalLike = {
    addEventListener(type, listener) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(listener)
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener)
    },
  }

  async function dispatch(type: string, payload: Record<string, unknown>): Promise<void> {
    const waited: Promise<unknown>[] = []
    const event = { ...payload, waitUntil: (p: Promise<unknown>) => { waited.push(p) } }
    for (const listener of listeners.get(type) ?? []) listener(event)
    await Promise.all(waited)
  }

  return {
    workerGlobal,
    registeredEvents: () => [...listeners.keys()],
    dispatch,
  }
}

test('Service Worker handles tab postMessage sync, BroadcastChannel UC002 refresh, K3 conflicts, and post-close Background Sync', async () => {
  const mf = localWorker()
  const idb = createMemoryIDBFactory()
  const createChannel = createChannelHub()
  const { locks, getMaxConcurrent } = createMemoryLocks()

  try {
    const d1 = await mf.getD1Database('DB') as unknown as D1Database
    const remote = new D1RemoteStorage(d1, company)
    await remote.initialize()

    const adminDb = createDatabase(company, remote.driver('acme', { origin: 'admin' }))
    await adminDb.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
      tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
    })

    const mockSw = createMockWorkerGlobal()
    const sw = attachSyncWorker(mockSw.workerGlobal, {
      schema: company,
      dbName: 'pwa-shared-db',
      replica: 'partial',
      replicaId: 'phone-sw',
      indexedDB: idb,
      keyRange: MemoryIDBKeyRange,
      remote: new DirectSyncTransport(remote),
      locks,
      createChannel,
    })

    // Must never hijack static-asset `fetch` caching!
    assert.deepEqual(mockSw.registeredEvents().sort(), ['message', 'sync'])

    const registeredTags: string[] = []
    const swBridge: ServiceWorkerBridge = {
      postSync(scope) {
        void mockSw.dispatch('message', { data: { type: 'sync-engine:sync', scope } })
        return true
      },
      async registerBackgroundSync(scope) {
        registeredTags.push(syncScopeTag(scope))
        return true
      },
    }

    const tabLocal = new IndexedDBLocalStorage(company, {
      name: 'pwa-shared-db',
      replica: 'partial',
      replicaId: 'phone-sw',
      indexedDB: idb,
      keyRange: MemoryIDBKeyRange,
    })
    const updates: SyncUpdateEvent[] = []
    const conflicts: ConflictEvent[] = []

    const tab = createSyncEngine({
      schema: company,
      scope: 'acme',
      local: tabLocal,
      remote: new DirectSyncTransport(remote),
      locks,
      channel: createChannel(syncScopeTag('acme')),
      serviceWorker: swBridge,
      onConflict: c => conflicts.push(c),
    })
    tab.onUpdate(ev => updates.push(ev))

    await tab.initialize()
    const qb = createQueryBuilder(company)
    await tab.subscribe(qb.from('Employee').select().whereId('sam').toStream('sam-pt'))

    // 1. Tab writes optimistically to IndexedDB, then delegates sync() to the Service Worker!
    const write1 = await tab.database.from('Employee').update({ salary: 80 }).whereId('sam').exec()
    assert.equal(write1.ok, true)
    assert.ok(registeredTags.includes('sync-engine:acme'))

    // Another user raises Ada's salary remotely before SW syncs.
    await adminDb.from('Employee').update({ salary: 105 }).whereId('ada').exec()

    const syncRes = await tab.sync()
    assert.equal(syncRes.conflicts.length, 0)
    assert.equal(tab.status().pendingCount, 0)
    assert.ok(updates.some(u => u.source === 'broadcast'))
    assert.equal((await adminDb.from('Employee').select().whereId('sam').exec()).rows[0].values.salary, 80)

    // 2. Partial K3 violation pushed by SW -> D1 rejects -> SW broadcasts conflict & restores Sam to 80!
    const badWrite = await tab.database.from('Employee').update({ salary: 150 }).whereId('sam').exec()
    assert.equal(badWrite.ok, true)
    await tab.sync()
    assert.equal(conflicts.length, 1)
    assert.equal((await tab.database.from('Employee').select().whereId('sam').exec()).rows[0].values.salary, 80)

    // 3. Background Sync API (`sync` event) AFTER the tab is completely closed!
    const offlineWrite = await tab.database.from('Employee').update({ salary: 88 }).whereId('sam').exec()
    assert.equal(offlineWrite.ok, true)
    tab.close()

    // OS wakes SW with Background Sync tag while no tab is open.
    await mockSw.dispatch('sync', { tag: 'sync-engine:acme' })
    assert.equal((await adminDb.from('Employee').select().whereId('sam').exec()).rows[0].values.salary, 88)

    // Reopening a fresh tab sees zero pending transactions and confirmed salary 88!
    const tab2 = createSyncEngine({
      schema: company,
      scope: 'acme',
      local: new IndexedDBLocalStorage(company, {
        name: 'pwa-shared-db',
        replica: 'partial',
        indexedDB: idb,
        keyRange: MemoryIDBKeyRange,
      }),
      remote: new DirectSyncTransport(remote),
      locks,
    })
    await tab2.initialize()
    assert.equal(tab2.status().pendingCount, 0)
    assert.equal((await tab2.database.from('Employee').select().whereId('sam').exec()).rows[0].values.salary, 88)

    // 4. Web Lock guarantees concurrent SW sync triggers never overlap.
    await Promise.all([sw.syncScope('acme'), sw.syncScope('acme')])
    assert.equal(getMaxConcurrent(), 1)

    tab2.close()
    sw.detach()
  } finally {
    await mf.dispose()
  }
})
