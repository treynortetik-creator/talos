// @vitest-environment jsdom
// @vitest-environment-options {"storageQuota":5242880}
import { Message, newId } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createSocketClient } from '../src/lib/socketClient.ts'
import { createIdbStorage, EMPTY_WAIT_MS, type Storage } from '../src/lib/storage.ts'
import { scriptedSockets } from './helpers/scripted-socket.ts'
import { AT, STAMP } from './helpers/socket-frames.ts'

let idb: Record<string, Map<string, unknown>>
const store = (n: string) => (idb[n] ??= new Map())
let stuck = false
let slowKeys: Promise<unknown> | undefined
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
      transaction: (name: string) => ({
        store: { get: (k: string) => at(name).get(k), put: (v: unknown, k: string) => at(name).set(k, v) },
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

const KEY = 'talos-app:pending:cache:snapshot'
let st: Storage

beforeEach(() => {
  idb = Object.create(null)
  localStorage.clear()
  st = createIdbStorage()
})
afterEach(() => {
  stuck = false
  slowKeys = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('chats that can’t be emptied stay behind in the old database: a new one takes over, with the device key only', async () => {
  vi.useFakeTimers()
  store('keys').set('device', 'mine')
  store('schedules').set('s', 'of the last person')
  stuck = true
  const done = st.empty?.(['cache', 'schedules'])
  await vi.advanceTimersByTimeAsync(EMPTY_WAIT_MS)
  await done
  const next = createIdbStorage()
  expect([await st.get('schedules', 's'), await next.get('schedules', 's')]).toEqual([undefined, undefined])
  expect(await next.get('keys', 'device')).toBe('mine')
})

it('a move whose copy is slow or fails leaves nothing behind, and a late copy never writes over a new key', async () => {
  vi.useFakeTimers()
  const deleteDatabase = vi.fn((_name: string) => ({}))
  vi.stubGlobal('indexedDB', { deleteDatabase })
  const left = () => JSON.parse(localStorage.getItem('talos-app:left-dbs') ?? '[]') as string[]
  store('keys').set('device', 'old')
  stuck = true
  let read = () => {}
  slowKeys = new Promise<void>((r) => (read = r))
  const tooSlow = expect(st.empty?.(['cache'])).rejects.toThrow() // unsent messages were to be kept
  await vi.advanceTimersByTimeAsync(EMPTY_WAIT_MS)
  expect(left()).toHaveLength(1) // listed while it is being filled
  await vi.advanceTimersByTimeAsync(EMPTY_WAIT_MS)
  await tooSlow
  expect(deleteDatabase.mock.calls.flat()).toEqual(left())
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
  expect(left()).not.toContain(localStorage.getItem('talos-app:db'))
  expect(left()).toContain('talos-app')
})

describe('putSync mirror', () => {
  it.each(['offline', 'pinned', 'pairing'])('recover a hidden page with 8,000 messages, %s', async (mode) => {
    const c = createSocketClient({ storage: st, isOnline: () => false, cacheLimit: 8000 })
    const { deviceId } = await c.ensureDevice()
    await c.start({ pinned: true })
    const row = Message.parse({ id: newId('m'), thread_id: 'general', author: 'agent', kind: 'text', created_at: AT })
    const local = { ...row, id: newId('m'), author: 'system' as const }
    const sent = { ...row, id: newId('m'), author: 'owner' as const, text: 'keep me', receipt: 'sent' as const, seq: 8 }
    const waiting = { ...sent, id: newId('m'), receipt: 'waiting' as const, seq: 9 }
    const marks = { unread: { general: 2 }, readUpto: { general: 7 }, lastUsed: { general: 10 } }
    const large = { ...row, thread_id: 'big', text: 'x'.repeat(500) }
    const big = Array.from({ length: 8000 }, (_, i) => ({ ...large, id: newId('m'), seq: i + 10 }))
    c.store.setState({ messages: { big, general: [sent, waiting, local] }, lastSeq: 8009, ...marks })
    window.dispatchEvent(new Event('pagehide'))
    c.close()
    const raw = localStorage.getItem(KEY)
    expect(raw?.length).toBeLessThan(1024)
    await vi.waitFor(() => expect(localStorage.getItem(KEY)).toBeNull())
    expect(store('cache').get('snapshot')).toMatchObject({ lastSeq: 8009, messages: { big } })
    store('cache').clear() // the page closed before IndexedDB finished
    const threads = [{ id: 'general', title: 'General' }]
    const notice = { ...row, id: newId('m'), author: 'system' }
    const general = [{ ...row, seq: 6 }, sent, notice]
    const offline = mode === 'offline'
    const done = offline && st.putSync?.('cache', 'snapshot', { threads, messages: { general }, lastSeq: 8 })
    localStorage.setItem(KEY, String(raw)) // another tab's older write may still finish
    await done
    const rig = scriptedSockets({ server_seq: 8009, not_delivered: [sent.id] })
    const storage = createIdbStorage()
    const client = createSocketClient({ storage, WebSocketImpl: rig.Impl, isOnline: () => !offline })
    onTestFinished(() => client.close())
    await client.start({ pinned: mode !== 'pairing' })
    expect(localStorage.getItem(KEY)).toBeNull()
    if (offline) {
      expect(client.store.getState()).toMatchObject({ threads, lastSeq: 8, catchingUp: true, ...marks })
      expect(client.store.getState().messages.general).toMatchObject([general[0], sent, { id: waiting.id }, local])
      return
    }
    expect(rig.sent('hello')).toMatchObject([{ last_seq: 0 }])
    if (mode === 'pairing') {
      expect(rig.sent('catchup.request')).toEqual([])
      rig.push(mkFrame('device.pinned', { device_id: deviceId, ok: true }))
    }
    expect(rig.sent('catchup.request')).toMatchObject([{ since_seq: 0 }])
    expect(client.store.getState().messages.general?.[0]).toMatchObject({ text: sent.text, receipt: 'not_delivered' })
    rig.push({ ...mkFrame('reply', { message: { ...row, thread_id: 'other' } }), ...STAMP(8010) })
    expect(client.store.getState().lastSeq).toBe(0)
    const frames = [{ ...mkFrame('reply', { message: row }), ...STAMP(1) }]
    rig.push(mkFrame('catchup.batch', { from_seq: 1, to_seq: 1, frames, more: false }))
    expect(client.store.getState().messages.general?.[0]?.seq).toBe(1)
    expect(client.store.getState().lastSeq).toBe(8010)
  })

  it.each(['get', 'put', 'del', 'clear'] as const)('%s drops only the mirrors it handles', async (op) => {
    localStorage.setItem(KEY, '{"a":1}')
    localStorage.setItem('talos-app:pending:cache:me', '{"b":1}')
    localStorage.setItem('talos-app:pending:drafts:x', '{"c":1}')
    if (op === 'clear') await st.clear('cache')
    else if (op === 'del' || op === 'get') await st[op]('cache', 'snapshot')
    else await st.put('cache', 'snapshot', 'put')
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(localStorage.getItem('talos-app:pending:cache:me') === null).toBe(op === 'clear')
    expect(localStorage.getItem('talos-app:pending:drafts:x')).not.toBeNull()
    expect(await st.get('cache', 'snapshot')).toEqual(op === 'get' ? { a: 1 } : op === 'put' ? 'put' : undefined)
  })
})
