// @vitest-environment node

import { FakeRelay, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { clearLocalData, ME_WAIT_MS, useSession } from '../../src/features/auth/session.ts'
import { deleteDeviceKey } from '../../src/lib/deviceKey.ts'
import { createHttp } from '../../src/lib/http.ts'
import { HttpsSocket } from '../../src/lib/https-socket.ts'
import type { SocketCtx } from '../../src/lib/socket-ctx.ts'
import { probeSession } from '../../src/lib/socket-retry.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'

vi.setConfig({ testTimeout: t(80_000) })

const RELAY = () => Response.json({ error: 'unauthorized', reason: 'logged_out' }, { status: 401 })

/** What a company proxy or a sign-in portal answers in the relay's place. */
const PROXY = () => new Response('<h1>Sign in to the network</h1>', { status: 401 })

// A 401 on /api/me wipes the cache (but keeps queued messages and voice notes, which go out after sign-in). The socket client must be stopped first, or its save timer and its pagehide flush
// write the chats straight back into the cache that was just emptied.
describe('session 401 stops client', () => {
  beforeEach(() => useSession.setState({ status: 'authed', me: null, offline: false }))
  afterEach(() => vi.unstubAllGlobals())

  const unauthorized = (body: Record<string, unknown>) =>
    vi.fn(
      async () => new Response(JSON.stringify(body), { status: 401, headers: { 'content-type': 'application/json' } }),
    )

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
        vi.stubGlobal('fetch', unauthorized({ error: 'unauthorized', ...body }))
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
        await vi.waitFor(
          () => expect(cleared.sort()).toEqual(['blobs', 'cache', 'drafts', 'outbox', 'problems', 'schedules']),
          {
            timeout: t(5000),
          },
        )
        expect(stopped).toEqual([{ keepQueue: false }]) // the client is told to drop its queue too, not only the stores
      }
    })

    it('stops the client before it clears the stores, and before status turns anon (an expired session keeps the queue)', async () => {
      vi.stubGlobal('fetch', unauthorized({ error: 'unauthorized', reason: 'expired' }))
      const storage = createMemoryStorage()
      await storage.put('cache', 'snapshot', { messages: {} })
      const order: string[] = []
      const realClear = storage.clear.bind(storage)
      storage.clear = async (n) => {
        order.push(`clear:${n}`)
        return realClear(n)
      }
      const status = await useSession
        .getState()
        .refresh(storage, (opts) =>
          order.push(`stop(status=${useSession.getState().status},keepQueue=${opts.keepQueue})`),
        )
      expect(status).toBe('anon')
      await vi.waitFor(() =>
        expect(order.filter((o) => o.startsWith('clear')).sort()).toEqual([
          'clear:cache',
          'clear:drafts',
          'clear:schedules',
        ]),
      )
      expect(order[0]).toBe('stop(status=authed,keepQueue=true)') // an expired session tells the client to keep its queue
    })

    it('a 401 from a proxy or a sign-in portal opens the app as offline and erases nothing', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('<h1>Sign in to the network</h1>', { status: 401 })),
      )
      const storage = createMemoryStorage()
      await storage.put('cache', 'me', { device_pinned: true })
      await storage.put('outbox', 'm1', { text: 'not sent yet' })
      const stop = vi.fn()
      expect(await useSession.getState().refresh(storage, stop)).toBe('authed')
      expect(useSession.getState().offline).toBe(true)
      expect(stop).not.toHaveBeenCalled()
      expect(await storage.all('outbox')).toHaveLength(1)
    })

    it('does not stop the client when the network is merely down', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Promise.reject(new TypeError('offline'))),
      )
      const stop = vi.fn()
      await useSession.getState().refresh(createMemoryStorage(), stop)
      expect(stop).not.toHaveBeenCalled()
    })
  })
})

// What the owner already sent but nothing has delivered yet survives a session expiry and goes out after sign-in, once
// each and in typed order. Sign-out and revoke still empty everything, and a different identity never inherits the queue.
// The real client and the real session code run against FakeRelay; only the network is switched.
describe('session expiry unsent', () => {
  let relay: FakeRelay
  let storage: Storage
  let online = false
  let client: SocketClient

  const make = () =>
    createSocketClient({
      storage,
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => online,
      // media uploads go to the fake relay's own HTTP side
      fetchImpl: ((url: string, init?: RequestInit) => fetch(`${relay.httpUrl}${url}`, init)) as typeof fetch,
    })

  beforeEach(async () => {
    relay = await new FakeRelay().start()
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
    await relay.stop()
  })

  const owned = () => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'message')
  const sentSummary = () => owned().map((f) => String(f.raw.text))

  /**
   * "Nothing was sent", checked after the client has had its chance to send. The outbox flush starts after the socket reads
   * as online, so checking right then passes even when a late flush follows. A probe message is sent and the whole queue
   * must drain, so anything left in it has reached the relay before this looks, and the probe shows sending works at all.
   */
  async function expectNothingSentButProbe() {
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    await client.sendMessage({ threadId: 'general', text: 'probe' })
    await waitFor(() => sentSummary().includes('probe'), 8000, 'probe delivered')
    await waitFor(() => client.outboxSize() === 0, 8000, 'queue drained')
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
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'unauthorized', ...(reason ? { reason } : {}) }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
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
      await waitFor(() => client.outboxSize() === 0, 8000, 'queue empty after acks')
      expect(sentSummary()).toEqual(['first', 'second', 'third'])

      // another reconnect must not send any of them again
      const hellos = relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'hello').length
      relay.dropApps()
      await waitFor(
        () => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'hello').length > hellos,
        4000,
        'reconnect',
      )
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
      expect(owned()).toHaveLength(3)
    })
  })

  describe('sign-out and revoke still empty everything', () => {
    it('sign-out: nothing queued survives, and a fresh client sends nothing', async () => {
      await queueThree()
      client.close()
      await clearLocalData(storage) // what "Sign out of this device" runs
      expect((await storage.all('outbox')).length).toBe(0)
      expect((await storage.all('blobs')).length).toBe(0)
      online = true
      client = make()
      await client.start({ pinned: true })
      await expectNothingSentButProbe()
    })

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

  describe('a sign-in that proves a different identity', () => {
    it('never flushes the old queue, removes it, and tells the owner', async () => {
      await queueThree()
      await expireSession()
      // a different device key is in this storage now (the old queue was signed by the previous one)
      const other = make()
      const { deleteDeviceKey } = await import('../../src/lib/deviceKey.ts')
      await deleteDeviceKey(storage)
      await other.ensureDevice()
      online = true
      client = make()
      await client.start({ pinned: true })
      await expectNothingSentButProbe()
      expect((await storage.all('outbox')).length).toBe(0)
      expect((await storage.all('blobs')).length).toBe(0)
      const notice = Object.values(client.store.getState().messages)
        .flat()
        .find((m) => m.author === 'system')
      expect(notice?.text).toMatch(/3 messages that were waiting were removed/)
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

  describe('only a session that ran out of time keeps the queue', () => {
    it.each([['revoked'], ['logged_out'], ['logged_out_everywhere'], [null]])(
      'a 401 that says %s empties the queue, and a fresh client sends nothing',
      async (reason) => {
        await queueThree()
        await expireSession(reason)
        await vi.waitFor(async () => {
          expect((await storage.all('outbox')).length).toBe(0)
          expect((await storage.all('blobs')).length).toBe(0)
        })
        online = true
        client = make()
        await client.start({ pinned: true })
        await expectNothingSentButProbe()
      },
    )
  })

  describe('what is waiting is visible again after the cache was cleared', () => {
    it('every kept message gets its row back, shown as waiting, and delivery marks it sent', async () => {
      await queueThree()
      await expireSession()
      online = false
      client = make()
      await client.start({ pinned: true })
      const rows = (client.store.getState().messages.general ?? []).filter((m) => m.author === 'owner')
      expect(rows.map((m) => m.text).sort()).toEqual(['first', 'second', 'third'])
      expect(client.meta.getState().queuedIds).toHaveLength(3)

      // a row exists for each, so one that fails later can be seen and retried, and delivery marks them sent
      online = true
      client.close()
      client = make()
      await client.start({ pinned: true })
      await waitFor(() => owned().length === 3, 8000, 'delivered')
      await waitFor(() => client.outboxSize() === 0, 8000, 'acked')
      expect(
        (client.store.getState().messages.general ?? []).filter((m) => m.author === 'owner' && m.receipt === 'sent'),
      ).toHaveLength(3)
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
    let answer!: () => void
    const held = new Promise<void>((r) => {
      answer = r
    })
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
    it('marks the live session as signed out', async () => {
      const { client, answer } = setup()
      const p = upload(client)
      answer()
      await p
      expect(client.meta.getState()).toMatchObject({ authFailed: true, authReason: 'logged_out' })
      client.close()
    })

    it("signs nobody out when it is not the relay's, nor does the check after refused connections or the link over HTTPS", async () => {
      const { client, answer } = setup(PROXY)
      const p = upload(client)
      answer()
      expect(await p).toMatchObject({ status: 401 })
      expect(client.meta.getState().authFailed).toBe(false)
      client.close()
      for (const [reply, said] of [
        [PROXY, 0],
        [RELAY, 1],
      ] as const) {
        const setMeta = vi.fn()
        const http = createHttp((async () => reply()) as typeof fetch)
        await probeSession({ http, setMeta, set: vi.fn(), closed: false } as unknown as SocketCtx)
        expect(setMeta).toHaveBeenCalledTimes(said)
        // the live connection over HTTPS (#2320) asks all the time, on just such networks
        const code = await new Promise((r) => {
          new HttpsSocket(http).onclose = (ev) => r(ev.code)
        })
        expect(code).toBe(said ? 4401 : 1006)
      }
    })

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

// Review finding #9: after a 4401/4403 close and a re-login the app must reconnect without a page reload. The shell
// calls `start()` again when the session is back, and "Retry" on the offline banner calls `reconnect()`.
describe('web auth reconnect', () => {
  let relay: FakeRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const sockets: WebSocket[] = []
  class TrackedWebSocket extends WebSocket {
    constructor(url: string | URL) {
      super(url)
      sockets.push(this)
    }
  }

  let jar: Storage
  async function authFailedClient() {
    relay = await new FakeRelay().start()
    jar = createMemoryStorage()
    const client = createSocketClient({
      storage: jar,
      wsUrl: `${relay.wsBase}/ws`,
      WebSocketImpl: TrackedWebSocket as never,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    // The relay closes the app socket with 4401 (session expired).
    const live = sockets.at(-1)
    if (!live) throw new Error('no socket')
    live.onclose?.({ code: 4401 } as CloseEvent)
    expect(client.store.getState().connection).toBe('offline')
    expect(client.meta.getState().authFailed).toBe(true)
    return client
  }

  describe('reconnect after an auth close', () => {
    it('start() again (after the re-login) reconnects and clears authFailed', async () => {
      const client = await authFailedClient()
      await client.start({ pinned: true })
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'back online')
      expect(client.meta.getState().authFailed).toBe(false)
      client.close()
    })

    it('close() clears the old authFailed flag, so the next sign-in is not bounced by it (audit D21 follow-up)', async () => {
      const client = await authFailedClient()
      client.close()
      expect(client.meta.getState().authFailed).toBe(false)
    })

    it('close() forgets the cached device key: a key deleted from storage is not handed back (audit D9 follow-up)', async () => {
      const client = await authFailedClient()
      expect(await client.deviceKey()).not.toBeNull()
      client.close()
      await deleteDeviceKey(jar)
      expect(await client.deviceKey()).toBeNull()
    })

    it('reconnect() (the banner Retry) works after an auth close', async () => {
      const client = await authFailedClient()
      client.reconnect()
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'back online')
      client.close()
    })
  })

  describe('an expired session seen only as refused upgrades', () => {
    async function refusedClient(me: number) {
      // The relay answers the upgrade with HTTP 401, so the browser only ever sees close code 1006.
      relay = await new FakeRelay({ appAuth: { header: 'x-session', value: 'good' } }).start()
      const probes: string[] = []
      const client = createSocketClient({
        storage: createMemoryStorage(),
        wsUrl: `${relay.wsBase}/ws`,
        backoff: { baseMs: 10, maxMs: 20 },
        isOnline: () => true,
        fetchImpl: (async (url: string) => {
          probes.push(String(url))
          return Response.json(me === 401 ? { error: 'unauthorized' } : {}, { status: me })
        }) as never,
      })
      await client.ensureDevice()
      await client.start({ pinned: true })
      return { client, probes }
    }

    it('flags authFailed once /api/me answers 401, so the shell can send the owner to sign in', async () => {
      const { client, probes } = await refusedClient(401)
      await waitFor(() => client.meta.getState().authFailed, 4000, 'authFailed')
      expect(probes.some((u) => u.includes('/api/me'))).toBe(true)
      client.close()
    })

    it('keeps retrying (no authFailed) while /api/me still says signed in', async () => {
      const { client } = await refusedClient(200)
      await new Promise((r) => setTimeout(r, t(400)))
      expect(client.meta.getState().authFailed).toBe(false)
      expect(client.store.getState().connection).not.toBe('online')
      client.close()
    })
  })
})
