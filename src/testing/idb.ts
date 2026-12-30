import type {
  IDBCursorWithValueLike, IDBDatabaseLike, IDBFactoryLike, IDBKeyRangeConstructor,
  IDBKeyRangeLike, IDBObjectStoreLike, IDBOpenDBRequestLike, IDBRequestLike, IDBTransactionLike,
} from '../storage/indexeddb/runtime.ts'

/**
 * Minimal W3C IndexedDB 3.0 compatible in-memory harness for Node.js tests.
 *
 * Implements W3C key ordering (`number < Date < string < binary < array`), `IDBKeyRange`,
 * `structuredClone` isolation, and atomic transaction commit/rollback on `abort()`.
 */

function keyTypeRank(key: unknown): number {
  if (typeof key === 'number') return 1
  if (key instanceof Date) return 2
  if (typeof key === 'string') return 3
  if (key instanceof Uint8Array || key instanceof ArrayBuffer || ArrayBuffer.isView(key)) return 4
  if (Array.isArray(key)) return 5
  throw new TypeError(`Invalid IndexedDB key: ${String(key)}`)
}

function toBytes(val: unknown): Uint8Array {
  if (val instanceof Uint8Array) return val
  if (val instanceof ArrayBuffer) return new Uint8Array(val)
  const view = val as ArrayBufferView
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
}

/** Exact W3C IndexedDB key comparison returning `-1`, `0`, or `1`. */
export function compareIDBKeys(a: unknown, b: unknown): number {
  const rankA = keyTypeRank(a)
  const rankB = keyTypeRank(b)
  if (rankA !== rankB) return rankA < rankB ? -1 : 1
  if (rankA === 1) return (a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0
  if (rankA === 2) {
    const ta = (a as Date).getTime()
    const tb = (b as Date).getTime()
    return ta < tb ? -1 : ta > tb ? 1 : 0
  }
  if (rankA === 3) return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0
  if (rankA === 4) {
    const ba = toBytes(a)
    const bb = toBytes(b)
    const min = Math.min(ba.byteLength, bb.byteLength)
    for (let i = 0; i < min; i++) {
      if (ba[i] !== bb[i]) return ba[i] < bb[i] ? -1 : 1
    }
    return ba.byteLength < bb.byteLength ? -1 : ba.byteLength > bb.byteLength ? 1 : 0
  }
  const aa = a as unknown[]
  const ab = b as unknown[]
  const min = Math.min(aa.length, ab.length)
  for (let i = 0; i < min; i++) {
    const cmp = compareIDBKeys(aa[i], ab[i])
    if (cmp !== 0) return cmp
  }
  return aa.length < ab.length ? -1 : aa.length > ab.length ? 1 : 0
}

function inRange(key: unknown, range?: IDBKeyRangeLike | null): boolean {
  if (!range) return true
  if (range.lower !== undefined) {
    const cmp = compareIDBKeys(key, range.lower)
    if (cmp < 0 || (cmp === 0 && range.lowerOpen)) return false
  }
  if (range.upper !== undefined) {
    const cmp = compareIDBKeys(key, range.upper)
    if (cmp > 0 || (cmp === 0 && range.upperOpen)) return false
  }
  return true
}

export const MemoryIDBKeyRange: IDBKeyRangeConstructor = {
  bound(lower, upper, lowerOpen = false, upperOpen = false): IDBKeyRangeLike {
    return { lower, upper, lowerOpen, upperOpen }
  },
  only(value): IDBKeyRangeLike {
    return { lower: value, upper: value, lowerOpen: false, upperOpen: false }
  },
}

type Entry = { key: unknown, value: unknown }

class MemoryStoreData {
  entries: Entry[] = []

  clone(): MemoryStoreData {
    const copy = new MemoryStoreData()
    copy.entries = this.entries.map(e => ({ key: structuredClone(e.key), value: structuredClone(e.value) }))
    return copy
  }

  private findIndex(key: unknown): number {
    for (let i = 0; i < this.entries.length; i++) {
      if (compareIDBKeys(this.entries[i].key, key) === 0) return i
    }
    return -1
  }

  get(key: unknown): unknown {
    const idx = this.findIndex(key)
    return idx >= 0 ? structuredClone(this.entries[idx].value) : undefined
  }

  put(value: unknown, key: unknown): void {
    const clonedKey = structuredClone(key)
    const clonedVal = structuredClone(value)
    const idx = this.findIndex(clonedKey)
    if (idx >= 0) {
      this.entries[idx].value = clonedVal
      return
    }
    let insertAt = this.entries.length
    for (let i = 0; i < this.entries.length; i++) {
      if (compareIDBKeys(clonedKey, this.entries[i].key) < 0) {
        insertAt = i
        break
      }
    }
    this.entries.splice(insertAt, 0, { key: clonedKey, value: clonedVal })
  }

  delete(key: unknown): void {
    const idx = this.findIndex(key)
    if (idx >= 0) this.entries.splice(idx, 1)
  }

  scan(range?: IDBKeyRangeLike | null): Entry[] {
    return this.entries
      .filter(e => inRange(e.key, range))
      .map(e => ({ key: structuredClone(e.key), value: structuredClone(e.value) }))
  }
}

type StoredDB = {
  version: number
  stores: Map<string, MemoryStoreData>
}

class MemoryTransaction implements IDBTransactionLike {
  error: unknown = null
  oncomplete: ((event: unknown) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onabort: ((event: unknown) => void) | null = null

  private readonly db: StoredDB
  private readonly mode: 'readonly' | 'readwrite'
  private readonly allowed: Set<string>
  private readonly working: Map<string, MemoryStoreData>
  private pendingRequests = 0
  private finished = false
  private aborted = false
  private finishScheduled = false

  constructor(db: StoredDB, storeNames: readonly string[], mode: 'readonly' | 'readwrite') {
    this.db = db
    this.mode = mode
    this.allowed = new Set(storeNames)
    this.working = new Map()
    for (const name of this.allowed) {
      const data = db.stores.get(name)
      if (!data) throw new Error(`Object store "${name}" does not exist`)
      this.working.set(name, mode === 'readwrite' ? data.clone() : data)
    }
    this.scheduleFinishCheck()
  }

  private scheduleFinishCheck(): void {
    if (this.finishScheduled || this.finished) return
    this.finishScheduled = true
    queueMicrotask(() => {
      this.finishScheduled = false
      if (this.finished) return
      if (this.aborted) {
        this.finished = true
        this.onabort?.({})
        return
      }
      if (this.pendingRequests === 0) {
        this.finished = true
        if (this.mode === 'readwrite') {
          for (const [name, data] of this.working) this.db.stores.set(name, data)
        }
        this.oncomplete?.({})
      }
    })
  }

  abort(): void {
    if (this.finished || this.aborted) return
    this.aborted = true
    this.scheduleFinishCheck()
  }

  enqueue<T>(op: () => T): IDBRequestLike<T> {
    if (this.finished || this.aborted) throw new Error('TransactionInactiveError')
    const req: {
      result: T
      error: unknown
      onsuccess: ((event: unknown) => void) | null
      onerror: ((event: unknown) => void) | null
    } = {
      result: undefined as T,
      error: null,
      onsuccess: null,
      onerror: null,
    }
    this.pendingRequests += 1
    queueMicrotask(() => {
      try {
        if (this.aborted) return
        req.result = op()
        req.onsuccess?.({ target: req })
      } catch (err) {
        req.error = err
        this.error = err
        this.aborted = true
        req.onerror?.({ target: req })
      } finally {
        this.pendingRequests -= 1
        this.scheduleFinishCheck()
      }
    })
    return req
  }

  objectStore(name: string): IDBObjectStoreLike {
    if (!this.allowed.has(name)) throw new Error(`Store "${name}" is not in transaction scope`)
    const data = this.working.get(name)!
    return {
      get: key => this.enqueue(() => data.get(key)),
      put: (value, key) => {
        if (this.mode !== 'readwrite') throw new Error('ReadOnlyError')
        return this.enqueue(() => { data.put(value, key); return key })
      },
      delete: key => {
        if (this.mode !== 'readwrite') throw new Error('ReadOnlyError')
        return this.enqueue(() => { data.delete(key); return undefined })
      },
      openCursor: range => {
        const snapshot = data.scan(range)
        let idx = 0
        const req: {
          result: IDBCursorWithValueLike | null
          error: unknown
          onsuccess: ((event: unknown) => void) | null
          onerror: ((event: unknown) => void) | null
        } = {
          result: null,
          error: null,
          onsuccess: null,
          onerror: null,
        }

        const step = () => {
          this.pendingRequests += 1
          queueMicrotask(() => {
            try {
              if (this.aborted) return
              if (idx >= snapshot.length) {
                req.result = null
              } else {
                const entry = snapshot[idx++]
                req.result = {
                  key: entry.key,
                  value: entry.value,
                  continue: () => step(),
                }
              }
              req.onsuccess?.({ target: req })
            } catch (err) {
              req.error = err
              this.error = err
              this.aborted = true
              req.onerror?.({ target: req })
            } finally {
              this.pendingRequests -= 1
              this.scheduleFinishCheck()
            }
          })
        }

        step()
        return req
      },
    }
  }
}

/** Create an isolated in-memory W3C-compatible `IDBFactory` for testing {@link IndexedDBLocalStorage}. */
export function createMemoryIDBFactory(): IDBFactoryLike {
  const databases = new Map<string, StoredDB>()

  return {
    open(name: string, version = 1): IDBOpenDBRequestLike {
      const req: {
        result: IDBDatabaseLike
        error: unknown
        onsuccess: ((event: unknown) => void) | null
        onerror: ((event: unknown) => void) | null
        onupgradeneeded: ((event: unknown) => void) | null
      } = {
        result: undefined as unknown as IDBDatabaseLike,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      }

      queueMicrotask(() => {
        try {
          let stored = databases.get(name)
          const needsUpgrade = !stored || version > stored.version
          if (!stored) {
            stored = { version: 0, stores: new Map() }
            databases.set(name, stored)
          }
          const dbHandle: IDBDatabaseLike = {
            objectStoreNames: { contains: storeName => stored!.stores.has(storeName) },
            createObjectStore(storeName: string): IDBObjectStoreLike {
              if (!stored!.stores.has(storeName)) stored!.stores.set(storeName, new MemoryStoreData())
              return {
                get: () => { throw new Error('Use transaction()') },
                put: () => { throw new Error('Use transaction()') },
                delete: () => { throw new Error('Use transaction()') },
                openCursor: () => { throw new Error('Use transaction()') },
              }
            },
            transaction(storeNames, mode = 'readonly') {
              const names = typeof storeNames === 'string' ? [storeNames] : storeNames
              return new MemoryTransaction(stored!, names, mode)
            },
            close() {},
          }
          req.result = dbHandle
          if (needsUpgrade) {
            stored.version = version
            req.onupgradeneeded?.({ target: req })
          }
          req.onsuccess?.({ target: req })
        } catch (err) {
          req.error = err
          req.onerror?.({ target: req })
        }
      })

      return req
    },
  }
}
