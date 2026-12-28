// @vitest-environment node
// createIdbStorage keeps a localStorage mirror for putSync (a write made inside pagehide). The mirror is promoted by the
// next get, and dropped by put, del and clear. IndexedDB is faked in memory; localStorage is a Map.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const idb = new Map<string, Map<string, unknown>>()
const store = (n: string) => {
  const m = idb.get(n) ?? new Map<string, unknown>()
  idb.set(n, m)
  return m
}
let stuck = false
let slowKeys: Promise<unknown> | undefined
let deleted: string[] = []
vi.mock('idb', () => ({
  openDB: async (db: string) => {
    const at = (s: string) => store(db === 'talos-app' ? s : `${db}/${s}`)
    return {
      get: async (s: string, k: string) => at(s).get(k),
      put: async (s: string, v: unknown, k: string) => void at(s).set(k, v),
      delete: async (s: string, k: string) => void at(s).delete(k),
      getAll: async (s: string) => [...at(s).values()],
      getAllKeys: async (s: string) => {
        if (db === 'talos-app') await slowKeys
        return [...at(s).keys()]
      },
      transaction: () => ({
        done: Promise.resolve(),
        abort: () => {},
        objectStore: (s: string) => ({
          getKey: async (k: string) => (at(s).has(k) ? k : undefined),
          put: async (v: unknown, k: string) => void at(s).set(k, v),
        }),
      }),
      clear: (s: string) => (stuck ? new Promise(() => {}) : Promise.resolve(at(s).clear())),
      close: () => {},
    }
  },
}))

import { createIdbStorage, EMPTY_WAIT_MS, type Storage } from '../src/lib/storage.ts'

const g = globalThis as Record<string, unknown>
const KEY = 'talos-app:pending:cache:snapshot'
let ls: Map<string, string>
let st: Storage

beforeEach(() => {
  idb.clear()
  ls = new Map()
  const methods = {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => void ls.set(k, v),
    removeItem: (k: string) => void ls.delete(k),
  }
  // Object.keys(localStorage) is how clear() finds mirrored keys: list the map's keys as own enumerable props
  g.localStorage = new Proxy(methods, {
    ownKeys: () => [...ls.keys()],
    getOwnPropertyDescriptor: (_t, p) =>
      typeof p === 'string' && ls.has(p) ? { enumerable: true, configurable: true, value: ls.get(p) } : undefined,
  })
  st = createIdbStorage()
})
afterEach(() => {
  stuck = false
  slowKeys = undefined
  deleted = []
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete g.localStorage
})

it('chats that can’t be emptied stay behind in the old database: a new one takes over, with the device key only', async () => {
  vi.useFakeTimers()
  store('keys').set('device', 'mine')
  store('schedules').set('s', 'of the last person')
  stuck = true
  const done = st.empty?.(['cache', 'schedules'])
  await vi.advanceTimersByTimeAsync(EMPTY_WAIT_MS)
  await done
  vi.useRealTimers()
  stuck = false
  const next = createIdbStorage()
  expect([await st.get('schedules', 's'), await next.get('schedules', 's')]).toEqual([undefined, undefined])
  expect(await next.get('keys', 'device')).toBe('mine')
})

it('a move whose copy is slow or fails leaves nothing behind, and a late copy never writes over a new key', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('indexedDB', { deleteDatabase: (n: string) => (deleted.push(n), {}) })
  const left = () => JSON.parse(ls.get('talos-app:left-dbs') ?? '[]') as string[]
  store('keys').set('device', 'old')
  stuck = true
  let read = () => {}
  slowKeys = new Promise<void>((r) => (read = r))
  const tooSlow = expect(st.empty?.(['cache'])).rejects.toThrow() // unsent messages were to be kept
  await vi.advanceTimersByTimeAsync(EMPTY_WAIT_MS)
  expect(left()).toHaveLength(1) // listed while it is being filled
  await vi.advanceTimersByTimeAsync(EMPTY_WAIT_MS)
  await tooSlow
  expect(deleted).toEqual(left())
  const signedOut = st.empty?.(['cache', 'outbox'])
  await vi.advanceTimersByTimeAsync(2 * EMPTY_WAIT_MS)
  await signedOut
  await st.put('keys', 'device', 'new')
  read()
  await vi.advanceTimersByTimeAsync(1)
  expect(await st.get('keys', 'device')).toBe('new')
  await st.del('keys', 'device')
  await vi.advanceTimersByTimeAsync(1)
  expect(await st.get('keys', 'device')).toBeUndefined()
  expect(left()).not.toContain(ls.get('talos-app:db'))
  expect(left()).toContain('talos-app')
})

describe('putSync mirror', () => {
  it('putSync writes the mirror at once, then IndexedDB, then drops the mirror', async () => {
    st.putSync?.('cache', 'snapshot', { a: 1 })
    expect(ls.get(KEY)).toBe('{"a":1}')
    await vi.waitFor(() => expect(store('cache').get('snapshot')).toEqual({ a: 1 }))
    await vi.waitFor(() => expect(ls.has(KEY)).toBe(false))
  })

  it('get promotes a leftover mirror into IndexedDB and drops it', async () => {
    store('cache').set('snapshot', { a: 'old' })
    ls.set(KEY, '{"a":"new"}')
    expect(await st.get('cache', 'snapshot')).toEqual({ a: 'new' })
    expect(store('cache').get('snapshot')).toEqual({ a: 'new' })
    expect(ls.has(KEY)).toBe(false)
  })

  it('put drops the mirror, so an older mirror cannot beat the newer put', async () => {
    ls.set(KEY, '{"a":"mirror"}')
    await st.put('cache', 'snapshot', { a: 'put' })
    expect(ls.has(KEY)).toBe(false)
    expect(await st.get('cache', 'snapshot')).toEqual({ a: 'put' })
  })

  it('del drops the mirror, so a deleted key is not promoted back', async () => {
    ls.set(KEY, '{"a":"mirror"}')
    await st.del('cache', 'snapshot')
    expect(ls.has(KEY)).toBe(false)
    expect(await st.get('cache', 'snapshot')).toBeUndefined()
  })

  it('clear drops every mirrored key of that store only', async () => {
    ls.set(KEY, '{"a":1}')
    ls.set('talos-app:pending:cache:me', '{"b":1}')
    ls.set('talos-app:pending:drafts:x', '{"c":1}')
    await st.clear('cache')
    expect(ls.has(KEY)).toBe(false)
    expect(ls.has('talos-app:pending:cache:me')).toBe(false)
    expect(ls.has('talos-app:pending:drafts:x')).toBe(true)
    expect(await st.get('cache', 'snapshot')).toBeUndefined()
  })

  it('a stale putSync completion does not drop a newer mirror', async () => {
    st.putSync?.('cache', 'snapshot', { n: 1 })
    ls.set(KEY, '{"n":2}') // a newer mirror lands before the first IndexedDB put resolves
    await vi.waitFor(() => expect(store('cache').get('snapshot')).toEqual({ n: 1 }))
    await new Promise((r) => setTimeout(r, 10))
    expect(ls.get(KEY)).toBe('{"n":2}')
  })
})
