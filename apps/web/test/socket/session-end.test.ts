// @vitest-environment node

import { mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ME_WAIT_MS, useSession } from '../../src/features/auth/session.ts'
import { startOwnerClient } from '../../src/features/auth/startClient.ts'
import { deleteDeviceKey, ensureDeviceKey } from '../../src/lib/deviceKey.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'

vi.setConfig({ testTimeout: t(80_000) })

const RELAY = () => Response.json({ error: 'unauthorized', reason: 'logged_out' }, { status: 401 })

// A 401 on /api/me wipes the cache (but keeps queued messages and voice notes, which go out after sign-in). The socket client must be stopped first, or its save timer and its pagehide flush
// write the chats straight back into the cache that was just emptied.
describe('session 401 stops client', () => {
  beforeEach(() => useSession.setState({ status: 'authed', me: null, offline: false }))
  afterEach(() => vi.unstubAllGlobals())

  describe('useSession.refresh on a 401', () => {
    it('opens on the saved identity while the server is asked, but never while a wipe is owed', async () => {
      let owed: string | null = 'all'
      vi.stubGlobal('localStorage', { getItem: () => owed })
      vi.stubGlobal('fetch', () => new Promise(() => {}))
      const storage = createMemoryStorage()
      await storage.put('cache', 'me', { device_pinned: true })
      const open = async () => {
        useSession.setState({ status: 'loading', me: null })
        void useSession.getState().refresh(storage)
        for (let i = 0; i < 3; i++) await storage.get('cache', 'me') // the app's own read has landed by then
        return useSession.getState().status
      }
      expect(await open()).toBe('loading')
      owed = null
      expect(await open()).toBe('authed')
    })

    it.each([0, ME_WAIT_MS + 1])('a 401 %i ms after the saved chats are shown empties them', async (late) => {
      vi.useFakeTimers()
      onTestFinished(() => void vi.useRealTimers())
      const answer = Promise.withResolvers<Response>()
      vi.stubGlobal('fetch', () => answer.promise)
      const storage = createMemoryStorage()
      await storage.put('cache', 'me', { device_pinned: true })
      useSession.setState({ status: 'loading' })
      const stop = vi.fn()
      void useSession.getState().refresh(storage, stop)
      await vi.waitFor(() => expect(useSession.getState().status).toBe('authed'))
      await vi.advanceTimersByTimeAsync(late)
      answer.resolve(Response.json({ error: 'unauthorized', reason: 'revoked' }, { status: 401 }))
      await vi.waitFor(() => expect(useSession.getState().status).toBe('anon'))
      expect(stop).toHaveBeenCalledWith({ keepQueue: false })
      await vi.waitFor(async () => expect(await storage.all('cache')).toEqual([]))
    })

    it('a revoke, a sign-out and a 401 that says nothing all empty every store, the queue included', async () => {
      for (const body of [{ reason: 'revoked' }, { reason: 'logged_out_everywhere' }, { reason: 'who knows' }, {}]) {
        vi.stubGlobal('fetch', async () => Response.json({ error: 'unauthorized', ...body }, { status: 401 }))
        const storage = createMemoryStorage()
        const cleared: string[] = []
        const realClear = storage.clear.bind(storage)
        storage.clear = async (n) => {
          cleared.push(n)
          return realClear(n)
        }
        useSession.setState({ status: 'authed', me: null, offline: false })
        const stopped: Array<{ keepQueue: boolean }> = []
        expect(await useSession.getState().refresh(storage, (opts) => stopped.push(opts))).toBe('anon')
        const stores = ['blobs', 'cache', 'drafts', 'outbox', 'problems', 'schedules']
        await vi.waitFor(() => expect(cleared.sort()).toEqual(stores), { timeout: t(5000) })
        expect(stopped).toEqual([{ keepQueue: false }]) // the client is told to drop its queue too, not only the stores
      }
    })

    it('a 401 from a proxy or a sign-in portal opens the app as offline and erases nothing', async () => {
      vi.stubGlobal('fetch', async () => new Response('<h1>Sign in to the network</h1>', { status: 401 }))
      const storage = createMemoryStorage()
      await storage.put('cache', 'me', { device_pinned: true })
      await storage.put('outbox', 'm1', { text: 'not sent yet' })
      const stop = vi.fn()
      expect(await useSession.getState().refresh(storage, stop)).toBe('authed')
      expect(useSession.getState().offline).toBe(true)
      expect(stop).not.toHaveBeenCalled()
      expect(await storage.all('outbox')).toHaveLength(1)
    })
  })
})

// What the owner already sent but nothing has delivered yet survives a session expiry and goes out after sign-in, once
// each and in typed order. Sign-out and revoke still empty everything, and a different identity never inherits the queue.

describe('session expiry unsent', () => {
  let rig: ReturnType<typeof scriptedSockets>
  let storage: Storage
  let online = false
  let client: SocketClient

  const make = () =>
    createSocketClient({
      storage,
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
      isOnline: () => online,
    })
  beforeEach(async () => {
    rig = scriptedSockets()
    storage = createMemoryStorage()
    online = false
    useSession.setState({ status: 'authed', me: null, offline: false })
    client = make()
    await client.ensureDevice()
    await client.start({ pinned: true })
  })
  afterEach(async () => {
    client.close()
    vi.unstubAllGlobals()
  })
  const owned = () => rig.sent('message')
  const sentSummary = () => owned().map((f) => f.text)
  async function acknowledge() {
    for (const { id } of owned()) rig.push(mkFrame('ack', { ref: id }))
    await waitFor(() => client.outboxSize() === 0, 3000, 'queue drained')
  }
  async function expectNothingSentButProbe() {
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    await client.sendMessage({ threadId: 'general', text: 'probe' })
    await waitFor(() => sentSummary().includes('probe'), 8000, 'probe delivered')
    await acknowledge()
    expect(sentSummary()).toEqual(['probe'])
  }

  async function queueThree() {
    await client.sendMessage({ threadId: 'general', text: 'first' })
    await client.sendMessage({ threadId: 'general', text: 'second' })
    await client.sendMessage({ threadId: 'general', text: 'third' })
    expect(client.outboxSize()).toBe(3)
  }

  /** The app opened with an expired cookie: /api/me says 401, and the session code stops the client first. */
  async function expireSession(reason: string | null = 'expired', wipes = true) {
    const body = { error: 'unauthorized', ...(reason ? { reason } : {}) }
    vi.stubGlobal('fetch', async () => Response.json(body, { status: 401 }))
    await storage.put('cache', 'snapshot', { messages: {} }) // something the wipe must remove, to know when it has run
    expect(await useSession.getState().refresh(storage, () => client.close())).toBe('anon')
    vi.unstubAllGlobals()
    // This browser signing in over the session (`signed_in_again`) leaves the shared stores to the tab that did it.
    if (wipes) await vi.waitFor(async () => expect((await storage.all('cache')).length).toBe(0))
  }

  describe('a session that expires with messages waiting', () => {
    it('keeps the queue and sends each message once, in typed order, after sign-in', async () => {
      await queueThree()
      await expireSession()
      expect((await storage.all('outbox')).length).toBe(3)
      expect(owned()).toHaveLength(0)

      // sign in again: the page starts a client on the same storage, with the network back
      online = true
      client = make()
      await client.start({ pinned: true })
      await waitFor(() => owned().length === 3, 8000, 'all three delivered')
      await acknowledge()
      expect(sentSummary()).toEqual(['first', 'second', 'third'])

      client.close()
      client = make()
      await client.start({ pinned: true })
      await client.sendMessage({ threadId: 'general', text: 'after' })
      await waitFor(() => sentSummary().includes('after'), 4000, 'after')
      await acknowledge()
      expect(sentSummary()).toEqual(['first', 'second', 'third', 'after'])
    })
  })

  describe('sign-out and revoke still empty everything', () => {
    it('revoke after a 401 already kept the queue: the new key wipes it and nothing is sent', async () => {
      await queueThree()
      await expireSession()
      expect((await storage.all('outbox')).length).toBe(3)
      // the relay refuses the old key (revoked); signing in makes a new one
      await make().ensureDevice({ replace: true })
      expect((await storage.all('outbox')).length).toBe(0)
      expect((await storage.all('blobs')).length).toBe(0)
      online = true
      client = make()
      await client.start({ pinned: true })
      await expectNothingSentButProbe()
    })
  })

  describe('a session replaced by a fresh sign-in keeps the queue', () => {
    it('another tab whose cookie was replaced by signing in again does not wipe what is waiting', async () => {
      await queueThree()
      await expireSession('signed_in_again', false)
      expect((await storage.all('outbox')).length).toBe(3)
      expect((await storage.all('cache')).length).toBe(1) // the newer sign-in's chats are not emptied either
    })
  })

  describe('a message that cannot be saved is not queued and leaves no row', () => {
    it('sendMessage whose save fails removes its row and queues nothing', async () => {
      const real = storage.put.bind(storage)
      storage.put = async (store, key, value) => {
        if (store === 'outbox') throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
        return real(store, key, value)
      }
      await expect(client.sendMessage({ threadId: 'general', text: 'hello' })).rejects.toThrow()
      expect(client.outboxSize()).toBe(0)
      expect(client.store.getState().messages.general ?? []).toHaveLength(0)
      storage.put = real
      online = true
      client.close()
      client = make()
      await client.start({ pinned: true })
      await expectNothingSentButProbe()
    })
  })

  describe('a revoked key', () => {
    it('replacing a revoked key tells the owner what was removed, and a wipe that fails is an error, not a silence', async () => {
      await queueThree()
      client.close()
      const other = make()
      await other.ensureDevice({ replace: true })
      const notice = Object.values(other.store.getState().messages)
        .flat()
        .find((m) => m.author === 'system')
      expect(notice?.text).toMatch(/3 messages that were waiting were removed/)

      const real = storage.clear.bind(storage)
      storage.clear = async (n) => {
        if (n === 'outbox') throw new Error('disk')
        return real(n)
      }
      await expect(make().ensureDevice({ replace: true })).rejects.toThrow('disk')
    })
  })
})

// An upload that was already going when the session ended gets its 401 later. That answer belongs to the session that
// ended: it must not mark the next session as signed out (it would wipe it, queue included).
describe('late upload 401 after close', () => {
  function setup(reply = RELAY) {
    const { promise: held, resolve: answer } = Promise.withResolvers<void>()
    const client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://127.0.0.1:9/ws',
      isOnline: () => false,
      fetchImpl: (async () => {
        await held
        return reply()
      }) as typeof fetch,
    })
    return { client, answer }
  }
  const upload = (c: ReturnType<typeof setup>['client']) =>
    c.uploadMedia(new Blob(['x'], { type: 'text/plain' }), { name: 'a.txt' }).catch((e: unknown) => e)

  describe('a 401 that answers an upload', () => {
    it('does nothing to a new session that started after the close', async () => {
      const { client, answer } = setup()
      const p = upload(client)
      client.close()
      await client.ensureDevice()
      await client.start({ pinned: true }).catch(() => {})
      answer()
      await p
      expect(client.meta.getState().authFailed).toBe(false)
      client.close()
    })
  })
})

it('opens saved chats in two rounds of reads on a paired phone', async () => {
  const saved = createMemoryStorage()
  await ensureDeviceKey(saved)
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: `m_${i}`, seq: i + 1, text: 'saved' }))
  const chats = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`chat${i}`, rows]))
  await saved.put('cache', 'snapshot', { messages: { general: rows, ...chats }, lastSeq: 200 })
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  const read = <T>(p: Promise<T>) => new Promise<T>((resolve) => setTimeout(() => resolve(p), 30))
  const storage: Storage = { ...saved, get: (s, k) => read(saved.get(s, k)), all: (s) => read(saved.all(s)) }
  const client = createSocketClient({ storage, isOnline: () => false })
  onTestFinished(() => client.close())
  const began = Date.now()
  const opening = startOwnerClient({ client, storage, pinned: true, isGone: () => false })
  const elapsed = opening.then((result) => [result, Date.now() - began])
  await vi.runAllTimersAsync()
  expect(await elapsed).toEqual(['started', 60])
  const { messages, lastSeq } = client.store.getState()
  expect(messages.general?.[0]?.text).toBe('saved')
  expect(Object.values(messages).map((m) => m.length)).toEqual([...Array(5).fill(200), ...Array(6).fill(30)])
  expect(messages.chat9?.at(-1)?.seq).toBe(200)
  expect(lastSeq).toBe(200)
})

it('closing a client forgets a device key deleted from storage', async () => {
  const storage = createMemoryStorage()
  const client = createSocketClient({ storage, isOnline: () => false })
  await client.ensureDevice()
  const asked = client.deviceKey()
  client.close()
  expect(await asked).not.toBeNull() // the sign-in page asks just before the close: this phone is still a paired one
  await deleteDeviceKey(storage)
  expect(await client.deviceKey()).toBeNull()
})
