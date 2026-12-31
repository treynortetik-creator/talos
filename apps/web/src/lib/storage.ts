// Small async key/value layer over IndexedDB (db `talos-app`). The device key, the signed-bytes outbox, offline voice
// blobs, the render cache and composer drafts all live here. Tests use `createMemoryStorage()`.
import { type DBSchema, type IDBPDatabase, openDB } from 'idb'
import { SNAPSHOT } from './socket-constants.ts'
import { mergeSnapshot } from './socket-state.ts'

export type StoreName = 'keys' | 'outbox' | 'blobs' | 'cache' | 'drafts' | 'schedules' | 'problems'
export const STORE_NAMES: readonly StoreName[] = ['keys', 'outbox', 'blobs', 'cache', 'drafts', 'schedules', 'problems']

/** A stored draft that still reads `was` becomes `now` ('' is no draft). `changed`: called once it has, not where it read otherwise. */
export type DraftSwap = { key: string; was: string; now: string; changed(): void }

export interface Storage {
  get<T>(store: StoreName, key: string): Promise<T | undefined>
  /** With `draft`, the row and the change of that draft are stored together or not at all. */
  put(store: StoreName, key: string, value: unknown, draft?: DraftSwap): Promise<void>
  del(store: StoreName, key: string): Promise<void>
  /**
   * Like `put`, with an immediate local copy when available. Resolves false if neither store took it.
   */
  putSync?(store: StoreName, key: string, value: unknown, mirror?: unknown): undefined | Promise<boolean>
  /** Every value in the store, in key order. */
  all<T>(store: StoreName): Promise<T[]>
  /** Includes drafts saved just as the last page closed, without reading any file contents. */
  draftKeys?(): Promise<string[]>
  clear(store: StoreName): Promise<void>
  /**
   * Clears all of these within a limit. A write that a page left open as it went away can block every other write to its database for
   * good (WebKit, until the app is quit): then a new database takes over, with what the other stores hold, and the old one is never
   * read again and deleted as soon as the browser lets it. Optional, like `putSync`.
   */
  empty?(stores: readonly StoreName[]): Promise<void>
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
/** In localStorage: the name of the main database once it had to be a new one (`empty`). The Mac app's scripts read it too. */
export const DB_AT = 'talos-app:db'
const PROBLEMS_AT = 'talos-app:problems-db'
/** The names of the databases left behind, until they are deleted. */
const LEFT = 'talos-app:left-dbs'
export const EMPTY_WAIT_MS = 2500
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

/** False when it took longer than the limit; a failure is thrown. */
const inTime = async (work: Promise<unknown>): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), EMPTY_WAIT_MS)
  })
  work.catch(() => {})
  return await Promise.race([work.then(() => true), late]).finally(() => clearTimeout(timer))
}
const placeOf = (key: string, base: string): string => {
  try {
    return ls()?.getItem(key) || base
  } catch {
    return base
  }
}
const leftDbs = (): string[] => {
  try {
    return JSON.parse(ls()?.getItem(LEFT) ?? '[]') as string[]
  } catch {
    return []
  }
}
/** A database this young may still be filled by another tab (`moveOn`, which gives up long before). */
const FILLING_MS = 4 * EMPTY_WAIT_MS
const isYoung = (name: string): boolean =>
  name !== DB_NAME &&
  name !== PROBLEMS_DB_NAME &&
  Math.abs(Date.now() - Number.parseInt(name.slice(name.lastIndexOf('-') + 1), 36)) < FILLING_MS
/**
 * The request waits by itself until nothing holds the database; what a page can't finish the next one asks again. `given`: one this
 * page has just given up, however young.
 */
function deleteLeft(given?: string) {
  if (typeof indexedDB === 'undefined') return
  const inUse = [placeOf(DB_AT, DB_NAME), placeOf(PROBLEMS_AT, PROBLEMS_DB_NAME)]
  for (const name of leftDbs().filter((n) => !inUse.includes(n))) {
    if (name !== given && isYoung(name)) {
      setTimeout(deleteLeft, FILLING_MS)
      continue
    }
    indexedDB.deleteDatabase(name).onsuccess = () => {
      try {
        ls()?.setItem(LEFT, JSON.stringify(leftDbs().filter((n) => n !== name)))
      } catch {}
    }
  }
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
    return { db, forget, name, stores }
  }
  type Holder = ReturnType<typeof holder>
  const holders = new Map<string, Holder>()
  /** Asked each time: another tab may have gone to a new one. */
  const at = (key: string, base: string, version: number, stores: readonly StoreName[]) => {
    const name = placeOf(key, base)
    const h = holders.get(name) ?? holder(name, version, stores)
    holders.set(name, h)
    return h
  }
  const mainDb = () => at(DB_AT, DB_NAME, DB_VERSION, MAIN_STORES)
  const problemsDb = () => at(PROBLEMS_AT, PROBLEMS_DB_NAME, PROBLEMS_DB_VERSION, SEPARATE_STORES)
  const now = (old: Holder) => (old.stores === MAIN_STORES ? mainDb() : problemsDb())
  /** The moves under way, by the database that is being left. */
  const moves = new Map<Holder, Promise<void>>()
  /** A new database takes over from `old`, with what its stores hold that were not to be emptied. */
  const moveOn = async (old: Holder, stores: readonly StoreName[]) => {
    const l = ls()
    if (!l) throw new Error('storage could not be emptied')
    const isMain = old.stores === MAIN_STORES
    const keep = old.stores.filter((n) => !stores.includes(n))
    const name = `${isMain ? DB_NAME : PROBLEMS_DB_NAME}-${Date.now().toString(36)}`
    const list = (names: string[]) => l.setItem(LEFT, JSON.stringify([...new Set(names)]))
    list([...leftDbs(), name]) // before anything is in it: whatever stops this, it gets deleted
    const fresh = holder(name, isMain ? DB_VERSION : PROBLEMS_DB_VERSION, old.stores)
    const opened = fresh.db()
    let late = false
    let abort = () => {}
    /** From here on the copy writes nothing more: a key made since must not give way to the old one. */
    const stopCopy = () => {
      late = true
      try {
        abort()
      } catch {} // it was through
    }
    const copy = async () => {
      const [from, to] = await Promise.all([old.db(), opened])
      const rows: { n: StoreName; k: string; v: unknown }[] = []
      for (const n of keep) {
        const [keys, values] = await Promise.all([from.getAllKeys(n), from.getAll(n)])
        // null: a key WebKit can't read (deviceKey.ts)
        for (const [i, k] of keys.entries()) if (values[i] !== null) rows.push({ n, k, v: values[i] })
      }
      if (late || !rows.length) return
      const tx = to.transaction(keep, 'readwrite')
      tx.done.catch(() => {})
      abort = () => tx.abort()
      for (const { n, k, v } of rows) {
        const there = await tx.objectStore(n).getKey(k)
        if (!late && there === undefined) await tx.objectStore(n).put(v, k)
      }
      await tx.done
      if ((await fresh.db()) !== to) throw new Error('the new database was closed')
    }
    const giveUp = () => {
      stopCopy()
      void opened.then(
        (d) => d.close(),
        () => {},
      )
      deleteLeft(name)
    }
    try {
      // unsent messages are never left behind; a sign-in alone is, and this device connects anew
      if (!(await inTime(copy()))) {
        stopCopy()
        if (keep.includes('outbox')) throw new Error('what is kept could not be read')
      }
      if (now(old) !== old)
        giveUp() // another tab was first, and this copy is not needed
      else {
        list([...leftDbs(), old.name])
        l.setItem(isMain ? DB_AT : PROBLEMS_AT, name)
        holders.set(name, fresh)
        list(leftDbs().filter((n) => n !== name))
      }
    } catch (e) {
      giveUp()
      throw e
    }
    void old.db().then(
      (d) => d.close(),
      () => {},
    )
    deleteLeft()
  }
  deleteLeft()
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
    const db = SEPARATE_STORES.includes(store) ? problemsDb : mainDb
    await moves.get(db())?.catch(() => {})
    const h = db()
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
  const putWithDraft = async (
    d: IDBPDatabase<TalosDB>,
    store: StoreName,
    key: string,
    value: unknown,
    { key: at, was, now: next, changed }: DraftSwap,
  ) => {
    const tx = d.transaction([store, 'drafts'], 'readwrite')
    tx.done.catch(() => {})
    await tx.objectStore(store).put(value, key)
    const drafts = tx.objectStore('drafts')
    const stored = (await drafts.get(at)) ?? ''
    let mirror: string | null | undefined
    try {
      mirror = ls()?.getItem(pendingKey('drafts', at))
    } catch {}
    const same = (mirror ? mirror === JSON.stringify(was) : stored === was) && was !== next
    if (same) {
      // The next page reads the mirror first: it goes before the commit where the database has the same words.
      if (mirror && stored === was) dropPending('drafts', at, mirror)
      await (next ? drafts.put(next, at) : drafts.delete(at))
    }
    await tx.done
    if (same && mirror) dropPending('drafts', at, mirror)
    if (same) changed()
  }
  let gone: ReadonlySet<string> = new Set()
  const refused = (store: StoreName, key: string) => store === 'drafts' && isDraftOf(gone, key)
  const clear = async (store: StoreName) => {
    try {
      const l = ls()
      if (l) {
        const prefix = `${PENDING}${store}:`
        for (const k of Object.keys(l)) if (k.startsWith(prefix)) l.removeItem(k)
      }
    } catch {}
    await run(store, (d) => d.clear(store), { clear: true })
  }
  return {
    async get<T>(store: StoreName, key: string) {
      if (refused(store, key)) return undefined
      try {
        const raw = ls()?.getItem(pendingKey(store, key))
        if (raw) {
          // A write made as the last page went away: newer than anything in IndexedDB. Promote it, then drop the mirror.
          const mirror = JSON.parse(raw)
          let value: unknown = mirror
          try {
            if (store === 'cache' && key === SNAPSHOT && mirror?.partial === true) {
              // Another tab can save a full snapshot between separate read and write transactions.
              const promote = async (d: IDBPDatabase<TalosDB>) => {
                const tx = d.transaction(store, 'readwrite')
                tx.done.catch(() => {})
                value = await tx.store.get(key)
                if (ls()?.getItem(pendingKey(store, key)) !== raw) return
                value = mergeSnapshot(value, mirror)
                await tx.store.put(value, key)
                await tx.done
              }
              await run(store, promote, key)
            } else await run(store, (d) => d.put(store, value, key), key)
            dropPending(store, key, raw)
          } catch {
            // The local copy is still the newest even if the database is full.
          }
          return value as T
        }
      } catch {}
      return (await run(store, (d) => d.get(store, key))) as T | undefined
    },
    async put(store, key, value, draft) {
      if (refused(store, key)) return
      dropPending(store, key)
      if (!draft || refused('drafts', draft.key)) {
        await run(store, (d) => d.put(store, value, key), key)
        return
      }
      bump(keyWrites, `drafts:${draft.key}`) // an older save of it that is still parked is stale now
      await run(store, (d) => putWithDraft(d, store, key, value, draft), key)
    },
    async putSync(store, key, value, mirror = value) {
      if (refused(store, key)) return false
      let raw: string | undefined
      const local = ls()
      try {
        if (local) {
          raw = JSON.stringify(mirror)
          local.setItem(pendingKey(store, key), raw)
        }
      } catch {
        raw = undefined
        dropPending(store, key)
      }
      try {
        await run(store, (d) => d.put(store, value, key), key)
        if (raw !== undefined) dropPending(store, key, raw)
        return true
      } catch {
        return raw !== undefined
      }
    },
    async del(store, key) {
      dropPending(store, key)
      await run(store, (d) => d.delete(store, key), key)
    },
    async all<T>(store: StoreName) {
      return (await run(store, (d) => d.getAll(store))) as T[]
    },
    async draftKeys() {
      const prefix = pendingKey('drafts', '')
      const keys = (await run('drafts', (d) => d.getAllKeys('drafts'))) ?? []
      for (const k of Object.keys(ls() ?? {})) if (k.startsWith(prefix)) keys.push(k.slice(prefix.length))
      return keys
    },
    clear,
    async empty(stores) {
      const one = async (old: Holder) => {
        const mine = stores.filter((n) => old.stores.includes(n))
        const all = () => inTime(Promise.all(mine.map(clear)))
        if (await all()) return
        const running = moves.get(old)
        if (!running && now(old) === old) {
          const move = moveOn(old, mine).finally(() => moves.delete(old))
          moves.set(old, move)
          return await move
        }
        // it was left meanwhile, by a call that may have kept more
        await running
        if (!(await all())) throw new Error('storage could not be emptied')
      }
      for (const r of await Promise.allSettled([one(mainDb()), one(problemsDb())]))
        if (r.status === 'rejected') throw r.reason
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
    async put(store, key, value, draft) {
      if (!refused(store, key)) s(store).set(key, value)
      if (!draft || (s('drafts').get(draft.key) ?? '') !== draft.was) return
      if (!draft.now) s('drafts').delete(draft.key)
      else if (!refused('drafts', draft.key)) s('drafts').set(draft.key, draft.now)
      draft.changed()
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
    async draftKeys() {
      return [...s('drafts').keys()]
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
