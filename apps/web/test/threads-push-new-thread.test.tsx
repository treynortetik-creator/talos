// @vitest-environment jsdom
// A reply push for a thread made while this device was away. The real relay builds the push, the real socket client
// and the real App open its address. The owner must land in that thread, not on the thread list.
import { existsSync } from 'node:fs'
import { type FakeBridge, mkFrame, NodeWebSocket, t, waitFor as until } from '@talos-app/testkit'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../relay/src/core/default-config.ts'
import { startTestRelay, type TestRelay } from '../../relay/test/core/harness.ts'
import { kit, sub } from '../../relay/test/core/helpers.ts'
import { notificationClickTarget } from '../src/features/pwa/pushLogic.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../src/lib/storage.ts'

// The relay finds its migrations with `new URL(..., import.meta.url)`, which the web build rewrites to an address of the page.
vi.mock('node:url', async (orig) => {
  const real = await orig<typeof import('node:url')>()
  const fileURLToPath = (u: string | URL) => {
    const s = String(u)
    if (s.startsWith('file:')) return real.fileURLToPath(s)
    const p = decodeURIComponent(new real.URL(s, 'http://x').pathname).replace(/^\/@fs/, '')
    return existsSync(p) // a file outside the web root keeps its full path, wherever the checkout is
      ? p
      : real.fileURLToPath(new real.URL(`../..${p}`, `file://${process.cwd()}/apps/x/`))
  }
  return { ...real, default: { ...real, fileURLToPath }, fileURLToPath }
})

let lagMs = 0
let network = true
let r: TestRelay
let mac: FakeBridge
const clients: SocketClient[] = []
const general = DEFAULT_AGENT_CONFIG.threads.find((t) => t.id === 'general')!
const trip = { ...general, id: 'trip', name: 'Trip', kind: 'agent' as const, order: 9 }
const config = (rev: number, extra: unknown[] = []) => ({
  ...DEFAULT_AGENT_CONFIG,
  rev,
  threads: [...DEFAULT_AGENT_CONFIG.threads, ...extra],
})
const sync = (rev: number, extra: unknown[] = []) =>
  mac.send(mkFrame('config.sync', { rev, config: config(rev, extra) }) as never)
const reply = (thread_id: string, text: string) => mac.reply(thread_id, text)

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
  r = await startTestRelay()
  mac = await kit(r).bridge({ autoReply: false }).connect()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ signed_in: true, device_pinned: true })),
  )
})
afterEach(async () => {
  cleanup()
  for (const c of clients.splice(0)) c.close()
  await mac.close()
  await r.stop()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  lagMs = 0
  network = true
})

function phone(storage: Storage): SocketClient {
  // a phone's network: what the relay sends arrives `lagMs` later (loopback would beat the page's first render)
  class WS extends NodeWebSocket {
    constructor(url: string) {
      super(url, { headers: r.appHeaders })
    }
    override emit(ev: string | symbol, ...args: unknown[]): boolean {
      if (ev !== 'message' || lagMs === 0) return super.emit(ev, ...args)
      setTimeout(() => super.emit(ev, ...args), lagMs)
      return true
    }
  }
  const c = createSocketClient({
    storage,
    wsUrl: `${r.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => network,
    WebSocketImpl: WS as unknown as typeof WebSocket,
  })
  clients.push(c)
  return c
}

/** The phone is used once, saves its cache and is closed. Returns its storage. */
async function usedThenClosed(): Promise<Storage> {
  const storage = createMemoryStorage()
  sync(1)
  const first = phone(storage)
  await first.ensureDevice()
  await first.start({ pinned: true })
  await until(() => first.store.getState().config?.rev === 1, 8000, 'first config')
  reply('general', 'hello')
  await until(() => first.store.getState().lastSeq > 0, 8000, 'a seq')
  await vi.waitFor(
    async () => {
      const s = (await storage.get('cache', 'snapshot')) as { lastSeq?: number; threads?: unknown[] } | undefined
      expect(s?.lastSeq ?? 0).toBeGreaterThan(0)
      expect(s?.threads?.length ?? 0).toBeGreaterThan(0)
    },
    { timeout: t(12_000) },
  )
  first.close({ keepQueue: true })
  return storage
}

async function openAt(storage: Storage, path: string, whileAway?: (c: SocketClient) => Promise<void>) {
  window.history.pushState({}, '', path)
  lagMs = 300
  const { App } = await import('../src/App.tsx')
  const { useSession } = await import('../src/features/auth/session.ts')
  useSession.setState(useSession.getInitialState(), true)
  const c = phone(storage)
  render(<App client={c} storage={storage} />)
  if (whileAway) await whileAway(c)
  await waitFor(() => expect(c.store.getState().connection).toBe('online'), { timeout: t(12_000) })
  return c
}

const pushTarget = async (text: string) => {
  await until(() => r.transport.sent.length > 0, 8000, `push for ${text}`)
  const p = r.transport.sent.at(-1)!.payload
  return notificationClickTarget('', { navigate: p.notification.navigate, ...p.talos } as never, 'https://x.test')
}

it(
  'a push for a thread made while the phone was closed opens that thread',
  async () => {
    const storage = await usedThenClosed()
    sync(2, [trip])
    await until(() => r.runtime.store.getConfig()?.rev === 2, 8000, 'relay has the new thread')
    r.runtime.store.putSub(sub(1) as never)
    reply('trip', 'Booked the train')
    const url = await pushTarget('trip')
    expect(url).toContain('/t/trip')
    const c = await openAt(storage, '/t/trip')
    await waitFor(() => expect(c.store.getState().threads.some((t) => t.id === 'trip')).toBe(true))
    await new Promise((res) => setTimeout(res, t(500)))
    expect(window.location.pathname).toBe('/t/trip')
  },
  t(60_000),
)

// The phone or computer just woke and has no network for a while. Nothing about the thread is known until the relay answers.
it(
  'the same push opens that thread when the network only comes back after 3.5 s',
  async () => {
    const storage = await usedThenClosed()
    sync(2, [trip])
    await until(() => r.runtime.store.getConfig()?.rev === 2, 8000, 'relay has the new thread')
    network = false
    const c = await openAt(storage, '/t/trip', async (client) => {
      await waitFor(() => expect(client.store.getState().connection).toBe('offline'), { timeout: t(8000) })
      await waitFor(() => expect(client.store.getState().threads.length).toBeGreaterThan(0))
      await new Promise((res) => setTimeout(res, t(3500)))
      expect(window.location.pathname).toBe('/t/trip')
      expect(screen.getByText(/Talos is not connected/)).toBeTruthy()
      network = true
      client.reconnect()
    })
    await waitFor(() => expect(c.store.getState().threads.some((t) => t.id === 'trip')).toBe(true))
    await waitFor(() => expect(screen.getByTestId('thread-screen')).toBeTruthy())
    expect(window.location.pathname).toBe('/t/trip')
  },
  t(60_000),
)

// The second way out of the thread, which waiting for `ready` alone would not close: `ready` brings the new list, then the first
// catch-up page replays an older config.sync over it and the thread is missing until a later page.
it(
  'a long catch-up does not throw the owner out of a thread that `ready` already listed',
  async () => {
    const storage = await usedThenClosed()
    sync(2) // the Mac reconnected: the same list again
    for (let i = 0; i < 230; i++) reply('general', `line ${i}`)
    sync(3, [trip])
    await until(() => r.runtime.store.getConfig()?.rev === 3, 20_000, 'relay has the new thread')
    reply('trip', 'Booked the train')
    // the cached list already has the thread here, so only the catch-up can take it away
    const snap = (await storage.get('cache', 'snapshot')) as { threads: unknown[] }
    await storage.put('cache', 'snapshot', { ...snap, threads: [...snap.threads, trip] })
    const c = await openAt(storage, '/t/trip')
    await waitFor(() => expect(c.store.getState().config?.rev).toBe(3), { timeout: t(12_000) })
    await waitFor(() => expect(c.store.getState().messages.trip?.length ?? 0).toBeGreaterThan(0), {
      timeout: t(12_000),
    })
    await new Promise((res) => setTimeout(res, t(500)))
    expect(window.location.pathname).toBe('/t/trip')
  },
  t(90_000),
)
