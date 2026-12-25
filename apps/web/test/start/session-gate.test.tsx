import { FakeRelay, NodeWebSocket, t } from '@talos-app/testkit'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real App and Gate. The relay closes the live socket with 4401 and says why; only a session that ran out of time, was
// signed in again, or a tab holding an old device key keeps what the owner had queued. Revoked, signed out everywhere, or no reason (an older relay) empties the queue.
describe('gate session end', () => {
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: FakeRelay
  beforeEach(async () => {
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    Element.prototype.scrollIntoView = () => {}
    window.history.pushState({}, '', '/')
    relay = await new FakeRelay().start()
  })
  afterEach(async () => {
    cleanup()
    vi.unstubAllGlobals()
    window.localStorage.clear()
    await relay.stop()
  })

  async function liveApp(opts: { meReason?: string } = {}) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        opts.meReason !== undefined && String(url).endsWith('/api/me')
          ? Response.json({ error: 'unauthorized', reason: opts.meReason }, { status: 401 })
          : Response.json({ signed_in: true, device_pinned: true }),
      ),
    )
    const { App } = await import('../../src/App.tsx')
    const { useSession } = await import('../../src/features/auth/session.ts')
    useSession.setState(useSession.getInitialState(), true)
    const { createSocketClient } = await import('../../src/lib/socketClient.ts')
    const { createMemoryStorage } = await import('../../src/lib/storage.ts')
    const storage = createMemoryStorage()
    const client = createSocketClient({
      storage,
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
      // jsdom's own WebSocket cannot be used against the node test server; the client takes any implementation
      WebSocketImpl: NodeWebSocket as unknown as typeof WebSocket,
    })
    await client.ensureDevice()
    // one message is already waiting on this device
    await storage.put('outbox', '01JZ0000000000000000000001', {
      id: '01JZ0000000000000000000001',
      order: 1,
      kind: 'message',
      clientMsgId: 'm_01JZ0000000000000000000001',
      threadId: 'general',
      bytes: '{}',
    })
    const close = vi.spyOn(client, 'close')
    render(<App client={client} storage={storage} />)
    if (opts.meReason === undefined)
      await waitFor(() => expect(client.store.getState().connection).toBe('online'), { timeout: t(10_000) })
    return { client, storage, close }
  }

  const counts = async (s: { all: (n: 'outbox') => Promise<unknown[]> }) => ({
    outbox: (await s.all('outbox')).length,
  })

  describe('the Gate on a 4401 close', () => {
    it('expired: the queue stays, the cached chats go', async () => {
      const { storage } = await liveApp()
      await storage.put('cache', 'snapshot', { messages: { general: [{ text: 'cached' }] } })
      relay.closeApps(4401, 'expired')
      await waitFor(() => expect(window.location.pathname).toBe('/login'), { timeout: t(10_000) })
      await waitFor(async () => expect((await storage.all('cache')).length).toBe(0))
      expect(await counts(storage)).toEqual({ outbox: 1 })
    })

    // This tab held a device key the owner has since replaced, or this browser has just signed in over its session. The storage
    // it shares belongs to the tab that did that, so the chats, drafts and schedules in it are that tab's: this tab leaves
    // without touching them.
    it.each([['device_changed'], ['signed_in_again']])(
      'closed with reason %j: the queue, chats, drafts and schedules stay',
      async (reason) => {
        const { storage } = await liveApp()
        await storage.put('cache', 'snapshot', { messages: { general: [{ text: 'cached' }] } })
        await storage.put('drafts', 'general', 'half a thought')
        await storage.put('schedules', 's1', { id: 's1' })
        relay.closeApps(4401, reason)
        await waitFor(() => expect(window.location.pathname).toBe('/login'), { timeout: t(10_000) })
        expect(await storage.get('cache', 'snapshot')).toBeDefined()
        expect(await storage.get('drafts', 'general')).toBe('half a thought')
        expect((await storage.all('schedules')).length).toBe(1)
        expect(await counts(storage)).toEqual({ outbox: 1 })
        expect(window.localStorage.getItem('talos-app:wipe-pending')).toBeNull()
      },
    )

    it.each([['revoked'], ['logged_out_everywhere'], ['']])(
      'closed with reason %j: the queue is wiped too',
      async (reason) => {
        const { storage } = await liveApp()
        relay.closeApps(4401, reason)
        await waitFor(() => expect(window.location.pathname).toBe('/login'), { timeout: t(10_000) })
        await waitFor(async () => expect(await counts(storage)).toEqual({ outbox: 0 }), { timeout: t(10_000) })
      },
    )
  })

  // What the client is told when it is stopped matters for a write that is in flight at that moment: an expired session
  // keeps the one copy, anything else takes it back out. These pin the two places the Gate stops the client.
  describe('what the Gate tells the client when it stops it', () => {
    it.each([
      ['expired', true],
      ['revoked', false],
      ['', false],
    ])('a 4401 close with reason %j: keepQueue is %s', async (reason, keep) => {
      const { close } = await liveApp()
      relay.closeApps(4401, reason)
      await waitFor(() => expect(window.location.pathname).toBe('/login'), { timeout: t(10_000) })
      expect(close).toHaveBeenCalledWith({ keepQueue: keep })
      expect(close).not.toHaveBeenCalledWith({ keepQueue: !keep })
    })

    it.each([
      ['expired', true],
      ['revoked', false],
    ])('a 401 on /api/me at open, reason %j: keepQueue is %s', async (reason, keep) => {
      const { close } = await liveApp({ meReason: reason })
      await waitFor(() => expect(window.location.pathname).toBe('/login'), { timeout: t(10_000) })
      expect(close).toHaveBeenCalledWith({ keepQueue: keep })
      expect(close).not.toHaveBeenCalledWith({ keepQueue: !keep })
    })
  })
})

// The real App and Gate with a client whose storage will not open. The owner must see an error with a way forward, not
// an endless splash, and "Try again" must work once storage comes back.
describe('startup storage failure', () => {
  vi.setConfig({ testTimeout: t(30_000) })

  beforeEach(() => {
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    Element.prototype.scrollIntoView = () => {}
    window.history.pushState({}, '', '/')
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  async function mount(
    storageBroken: { value: boolean },
    opts: {
      keyed?: boolean
      queued?: boolean
      hang?: boolean
      clearBroken?: boolean
      offline?: boolean
      /** Collects every clear and del the app asks the storage for. */
      removed?: string[]
    } = {},
  ) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (opts.offline) throw new TypeError('Failed to fetch') // the relay cannot be reached
        return Response.json({ signed_in: true, device_pinned: true })
      }),
    )
    const { App } = await import('../../src/App.tsx')
    const { useSession } = await import('../../src/features/auth/session.ts')
    useSession.setState(useSession.getInitialState(), true)
    const { createSocketClient } = await import('../../src/lib/socketClient.ts')
    const { createMemoryStorage } = await import('../../src/lib/storage.ts')
    const inner = createMemoryStorage()
    if (opts.queued)
      await inner.put('outbox', '01JZ0000000000000000000001', {
        id: '01JZ0000000000000000000001',
        order: 1,
        kind: 'message',
        clientMsgId: 'm_01JZ0000000000000000000001',
        threadId: 'general',
        bytes: '{}',
      })
    const refuse = () => {
      if (storageBroken.value) throw new DOMException('The database connection is closing.', 'InvalidStateError')
    }
    const storage = {
      ...inner,
      async get(...a: Parameters<typeof inner.get>) {
        if (opts.hang) return new Promise<never>(() => {}) // the open never answers
        if (!opts.keyed) refuse()
        return inner.get(...a)
      },
      async del(...a: Parameters<typeof inner.del>) {
        opts.removed?.push(`del ${a.join(' ')}`)
        return inner.del(...a)
      },
      async clear(...a: Parameters<typeof inner.clear>) {
        opts.removed?.push(`clear ${a.join(' ')}`)
        if (opts.clearBroken) throw new DOMException('The database connection is closing.', 'InvalidStateError')
        return inner.clear(...a)
      },
      async all(...a: Parameters<typeof inner.all>) {
        refuse()
        return inner.all(...a)
      },
    } as typeof inner
    const client = createSocketClient({ storage, wsUrl: 'ws://127.0.0.1:1/ws', isOnline: () => false })
    if (opts.keyed) await client.ensureDevice() // the key is already there; only reading the queue fails
    render(<App client={client} storage={storage} />)
    return client
  }

  describe('startup with unreadable storage', () => {
    it('a queue that cannot be read when the socket starts shows the same error, and Try again starts it', async () => {
      const broken = { value: true }
      const deleted = vi.fn()
      vi.stubGlobal('indexedDB', { deleteDatabase: deleted })
      const removed: string[] = []
      const client = await mount(broken, { keyed: true, queued: true, removed })
      const retry = await screen.findByRole('button', { name: /try again/i }, { timeout: 10_000 })
      expect(client.store.getState().deviceId).not.toBeNull() // the key loaded; only start() failed
      expect(client.outboxSize()).toBe(0)
      expect(screen.getByText(/clear this site's data/i)).toBeTruthy()
      expect(screen.queryByRole('button', { name: /reset|delete/i })).toBeNull()
      fireEvent.click(retry)
      const retryAgain = await screen.findByRole('button', { name: /try again/i }, { timeout: 10_000 })
      expect(deleted).not.toHaveBeenCalled()
      expect(removed).toEqual([])

      broken.value = false
      fireEvent.click(retryAgain)
      await waitFor(() => expect(screen.queryByRole('button', { name: /try again/i })).toBeNull(), {
        timeout: t(10_000),
      })
      // start() ran to the end this time: the saved queue is loaded again, so the waiting message is not forgotten
      await waitFor(() => expect(client.outboxSize()).toBe(1), { timeout: t(10_000) })
    })
  })

  describe('the recovery screens at the Gate', () => {
    it('an unfinished wipe that kept the queue says so on the screen the Gate shows', async () => {
      window.localStorage.setItem('talos-app:wipe-pending', 'keep')
      await mount({ value: false }, { keyed: true, clearBroken: true })
      expect((await screen.findByRole('alert', {}, { timeout: 10_000 })).textContent).toMatch(
        /unsent messages are kept/i,
      )
    })
  })

  describe('storage that never answers while the relay cannot be reached', () => {
    it('ends on the offline screen with a Retry button that works once storage answers', async () => {
      // The cache read has the same deadline as /api/me. Let that deadline elapse without a real eight-second wait.
      const { ME_WAIT_MS } = await import('../../src/features/auth/session.ts')
      const { KEY_REREAD_MS } = await import('../../src/features/auth/startClient.ts')
      const real = globalThis.setTimeout
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) =>
        real(fn, ms === ME_WAIT_MS || KEY_REREAD_MS.some((k) => k === ms) ? 0 : ms, ...a)) as typeof setTimeout)
      const opts = { hang: true, offline: true }
      await mount({ value: false }, opts)
      const retry = await screen.findByRole('button', { name: /retry/i }, { timeout: 10_000 })
      expect(screen.getByText(/offline/i)).toBeTruthy()
      opts.hang = false // storage comes back and so does the relay
      opts.offline = false
      fireEvent.click(retry)
      await waitFor(() => expect(screen.queryByRole('button', { name: /retry/i })).toBeNull(), { timeout: t(10_000) })
      await waitFor(() => expect(window.location.pathname).toBe('/enroll'), { timeout: t(10_000) }) // authed, no key yet
    })
  })
})
