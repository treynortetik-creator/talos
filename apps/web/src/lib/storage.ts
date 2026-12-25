// Small async key/value layer over IndexedDB (db `talos-app`). The device key, the signed-bytes outbox, offline voice
// blobs, the render cache and composer drafts all live here. Tests use `createMemoryStorage()`.
import { type DBSchema, type IDBPDatabase, openDB } from 'idb'

export type StoreName = 'keys' | 'outbox' | 'blobs' | 'cache' | 'drafts' | 'schedules' | 'problems'
export const STORE_NAMES: readonly StoreName[] = ['keys', 'outbox', 'blobs', 'cache', 'drafts', 'schedules', 'problems']

export interface Storage {
  get<T>(store: StoreName, key: string): Promise<T | undefined>
  put(store: StoreName, key: string, value: unknown): Promise<void>
  del(store: StoreName, key: string): Promise<void>
  /**
   * Like `put`, but the value is durable the moment this returns. For a page that is going away (pagehide): an IndexedDB
   * request issued then is not reliably delivered before the renderer is torn down. Optional; callers fall back to `put`.
   */
  putSync?(store: StoreName, key: string, value: unknown): void
  /** Every value in the store, in key order. */
  all<T>(store: StoreName): Promise<T[]>
  clear(store: StoreName): Promise<void>
  /**
   * Deletes everything the message boxes of these (deleted) threads kept in `drafts`, and refuses later writes for them: a box still
   * open on one saves its words as it closes. The list given last is the one that counts. Optional, like `putSync`.
   */
  forgetDrafts?(threads: ReadonlySet<string>): Promise<void>
}

/** A key in `drafts` is a thread's id, or `<what>:<thread id>` (a thread id never holds a colon). */
const isDraftOf = (threads: ReadonlySet<string>, key: string): boolean =>
  threads.has(key.slice(key.lastIndexOf(':') + 1))

export const DB_NAME = 'talos-app'
const DB_VERSION = 2 // 2: the `schedules` store (docs/SCHEDULES.md S5.2)
/**
 * The problem-report queue lives in its own database. A second store in `talos-app` would need version 3, and a browser
 * that has opened version 3 refuses every older build with a VersionError on all of it, the device key and the outbox
 * included. Rolling this build back must not cost the owner either of those.
 */
export const PROBLEMS_DB_NAME = 'talos-app-problems'
const PROBLEMS_DB_VERSION = 1
const SEPARATE_STORES: readonly StoreName[] = ['problems']
const MAIN_STORES = STORE_NAMES.filter((n) => !SEPARATE_STORES.includes(n))

interface TalosDB extends DBSchema {
  keys: { key: string; value: unknown }
  outbox: { key: string; value: unknown }
  blobs: { key: string; value: unknown }
  cache: { key: string; value: unknown }
  drafts: { key: string; value: unknown }
  schedules: { key: string; value: unknown }
  problems: { key: string; value: unknown }
}

// Mirror for `putSync`: localStorage is synchronous, so a write made inside `pagehide` is there for the next page load.
const PENDING = 'talos-app:pending:'
const pendingKey = (store: StoreName, key: string) => `${PENDING}${store}:${key}`
const ls = (): globalThis.Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}
function dropPending(store: StoreName, key: string, only?: string) {
  try {
    const l = ls()
    if (!l) return
    if (only !== undefined && l.getItem(pendingKey(store, key)) !== only) return
    l.removeItem(pendingKey(store, key))
  } catch {}
}

/** A connection the browser has closed or lost (a WebKit tab that sat in the background, a deleted database). */
const isDeadConnection = (e: unknown): boolean =>
  e instanceof DOMException && (e.name === 'InvalidStateError' || e.name === 'UnknownError')

const isHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'
const untilVisible = (): Promise<void> =>
  new Promise((resolve) => {
    const on = () => {
      if (isHidden()) return
      document.removeEventListener('visibilitychange', on)
      resolve()
    }
    document.addEventListener('visibilitychange', on)
  })

export function createIdbStorage(): Storage {
  /** One connection per database, opened on first use and reopened after a refused open or a dead connection. */
  const holder = (name: string, version: number, stores: readonly StoreName[]) => {
    let dbp: Promise<IDBPDatabase<TalosDB>> | null = null
    /** Drops the cached connection; with `failed`, only if it is still that one (a newer one stays). */
    const forget = (failed?: Promise<IDBPDatabase<TalosDB>>) => {
      if (failed === undefined || dbp === failed) dbp = null
    }
    const db = () => {
      if (!dbp) {
        const opened: Promise<IDBPDatabase<TalosDB>> = openDB<TalosDB>(name, version, {
          upgrade(d) {
            for (const n of stores) if (!d.objectStoreNames.contains(n)) d.createObjectStore(n)
          },
          // The browser dropped the connection, or another tab needs it closed for an upgrade: do not keep handing it out.
          terminated: () => {
            if (dbp === opened) forget()
          },
          blocking: () => {
            if (dbp === opened) forget()
            void opened.then((d) => d.close()).catch(() => {})
          },
        })
        dbp = opened
        // A refused open is not remembered either: the next call opens again, so a retry can work.
        opened.catch(() => {
          if (dbp === opened) forget()
        })
      }
      return dbp
    }
    return { db, forget }
  }
  const main = holder(DB_NAME, DB_VERSION, MAIN_STORES)
  const problems = holder(PROBLEMS_DB_NAME, PROBLEMS_DB_VERSION, SEPARATE_STORES)
  /**
   * Write counters, so a write parked while the app was hidden can tell it went stale: per key (puts and deletes), per
   * store for clears, and per store for any write at all.
   */
  const keyWrites = new Map<string, number>()
  const clears = new Map<StoreName, number>()
  const storeWrites = new Map<StoreName, number>()
  const bump = <K>(m: Map<K, number>, k: K) => {
    const n = (m.get(k) ?? 0) + 1
    m.set(k, n)
    return n
  }
  /**
   * Runs one operation. A connection that opened fine but has since died fails here, at transaction time: the cached
   * handle is dropped and the operation is tried once on a fresh connection, so Try again and sends recover on their own.
   * `write` is the key a put or delete changes, or `{ clear: true }`; reads leave it out.
   */
  const run = async <T>(
    store: StoreName,
    op: (d: IDBPDatabase<TalosDB>) => Promise<T>,
    write?: string | { clear: true },
  ): Promise<T | undefined> => {
    const h = SEPARATE_STORES.includes(store) ? problems : main
    let stale = () => false
    if (write !== undefined) {
      const all = bump(storeWrites, store)
      if (typeof write === 'string') {
        const k = `${store}:${write}`
        const mine = bump(keyWrites, k)
        const cleared = clears.get(store) ?? 0
        stale = () => keyWrites.get(k) !== mine || (clears.get(store) ?? 0) !== cleared
      } else {
        bump(clears, store)
        stale = () => storeWrites.get(store) !== all // anything written after this clear began must survive it
      }
    }
    const first = h.db()
    try {
      return await op(await first)
    } catch (e) {
      if (!isDeadConnection(e)) throw e
      h.forget(first)
      const second = h.db()
      try {
        return await op(await second)
      } catch (e2) {
        // WebKit closes IndexedDB while the iPhone app is in the background ("... without an in-progress transaction"):
        // the retry fails too. Run it once more when the app is back in front, so the write is not lost; unless a newer
        // write to the same key (or a clear of the store) started meanwhile, which already says what the row should be.
        if (!isDeadConnection(e2) || !isHidden()) throw e2
        await untilVisible()
        if (stale()) return undefined
        h.forget(second)
        return op(await h.db())
      }
    }
  }
  let gone: ReadonlySet<string> = new Set()
  const refused = (store: StoreName, key: string) => store === 'drafts' && isDraftOf(gone, key)
  return {
    async get<T>(store: StoreName, key: string) {
      if (refused(store, key)) return undefined
      try {
        const raw = ls()?.getItem(pendingKey(store, key))
        if (raw) {
          // A write made as the last page went away: newer than anything in IndexedDB. Promote it, then drop the mirror.
          const value = JSON.parse(raw) as T
          await run(store, (d) => d.put(store, value, key), key)
          dropPending(store, key, raw)
          return value
        }
      } catch {}
      return (await run(store, (d) => d.get(store, key))) as T | undefined
    },
    async put(store, key, value) {
      if (refused(store, key)) return
      dropPending(store, key)
      await run(store, (d) => d.put(store, value, key), key)
    },
    putSync(store, key, value) {
      if (refused(store, key)) return
      let raw: string | undefined
      try {
        raw = JSON.stringify(value)
        ls()?.setItem(pendingKey(store, key), raw)
      } catch {
        raw = undefined // over quota or no localStorage: the IndexedDB put below is all there is
      }
      void run(store, (d) => d.put(store, value, key), key)
        .then(() => {
          if (raw !== undefined) dropPending(store, key, raw)
        })
        .catch(() => {})
    },
    async del(store, key) {
      dropPending(store, key)
      await run(store, (d) => d.delete(store, key), key)
    },
    async all<T>(store: StoreName) {
      return (await run(store, (d) => d.getAll(store))) as T[]
    },
    async clear(store) {
      try {
        const l = ls()
        if (l) {
          const prefix = `${PENDING}${store}:`
          for (const k of Object.keys(l)) if (k.startsWith(prefix)) l.removeItem(k)
        }
      } catch {}
      await run(store, (d) => d.clear(store), { clear: true })
    },
    async forgetDrafts(threads) {
      gone = threads
      if (threads.size === 0) return
      try {
        const l = ls()
        const prefix = pendingKey('drafts', '')
        for (const k of l ? Object.keys(l) : [])
          if (k.startsWith(prefix) && isDraftOf(threads, k.slice(prefix.length))) l?.removeItem(k)
      } catch {}
      const keys = (await run('drafts', (d) => d.getAllKeys('drafts'))) ?? []
      await Promise.all(
        keys.filter((k) => isDraftOf(threads, k)).map((k) => run('drafts', (d) => d.delete('drafts', k), k)),
      )
    },
  }
}

export function createMemoryStorage(): Storage {
  const stores = new Map<StoreName, Map<string, unknown>>()
  const s = (n: StoreName) => {
    const found = stores.get(n)
    if (found) return found
    const m = new Map<string, unknown>()
    stores.set(n, m)
    return m
  }
  let gone: ReadonlySet<string> = new Set()
  const refused = (store: StoreName, key: string) => store === 'drafts' && isDraftOf(gone, key)
  return {
    async get<T>(store: StoreName, key: string) {
      return s(store).get(key) as T | undefined
    },
    async put(store, key, value) {
      if (!refused(store, key)) s(store).set(key, value)
    },
    async del(store, key) {
      s(store).delete(key)
    },
    putSync(store, key, value) {
      if (!refused(store, key)) s(store).set(key, value)
    },
    async all<T>(store: StoreName) {
      return [...s(store).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v as T)
    },
    async clear(store) {
      s(store).clear()
    },
    async forgetDrafts(threads) {
      gone = threads
      for (const k of [...s('drafts').keys()]) if (isDraftOf(threads, k)) s('drafts').delete(k)
    },
  }
}
