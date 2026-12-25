// @vitest-environment jsdom
// The real App: a paired phone whose key read fails must not land on the pairing screen, and one that is on it leaves
// by itself once the key reads. A key that is really gone still shows pairing.
import { FakeRelay, NodeWebSocket, t } from '@talos-app/testkit'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: t(30_000) })

let relay: FakeRelay
const clients: { close(): void }[] = []
beforeEach(async () => {
  vi.resetModules()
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
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ signed_in: true, device_pinned: true })),
  )
})
afterEach(async () => {
  const logs = vi.spyOn(console, 'info')
  cleanup()
  for (const c of clients.splice(0)) c.close()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  await relay.stop()
  // a client left open logs its dropped link (and redials) after the test: nothing may log once the test is over
  await new Promise((r) => setTimeout(r, t(300))) // timing-ok: waits past the redial delay to see a late log
  const late = logs.mock.calls.length
  logs.mockRestore()
  expect(late).toBe(0)
})

const PAIRING = /^Connect this device$/

async function app(opts: { path?: string; paired?: boolean } = {}) {
  const { App } = await import('../../src/App.tsx')
  const { createSocketClient } = await import('../../src/lib/socketClient.ts')
  const { createMemoryStorage } = await import('../../src/lib/storage.ts')
  const { ensureDeviceKey } = await import('../../src/lib/deviceKey.ts')
  const inner = createMemoryStorage()
  const phone = { readable: true }
  const storage = {
    ...inner,
    get: (async (store, key) =>
      store === 'keys' && !phone.readable ? null : inner.get(store, key)) as typeof inner.get,
  }
  const client = createSocketClient({
    storage,
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    WebSocketImpl: NodeWebSocket as unknown as typeof WebSocket,
  })
  // saved straight to storage, as an earlier launch left it: this client has nothing in memory
  if (opts.paired !== false) await ensureDeviceKey(inner)
  if (opts.path) window.history.pushState({}, '', opts.path)
  clients.push(client)
  const show = () => render(<App client={client} storage={storage} />)
  return { client, storage, phone, show }
}

const online = (client: { store: { getState(): { connection: string } } }) =>
  waitFor(() => expect(client.store.getState().connection).toBe('online'), { timeout: t(10_000) })

describe('a paired phone whose key read fails', () => {
  it(
    'waits instead of showing pairing, and opens when the read works again',
    async () => {
      const { client, phone, show } = await app()
      phone.readable = false
      show()
      // the retries run out: the owner is told, and pairing is only offered, never forced
      await waitFor(
        () => expect(screen.getByRole('heading', { name: /can't read this device's sign-in/i })).toBeDefined(),
        {
          timeout: t(15_000),
        },
      )
      expect(window.location.pathname).toBe('/')
      expect(screen.queryByRole('heading', { name: PAIRING })).toBeNull()
      phone.readable = true
      // the app comes to the front: it reads again by itself (sent until the screen's listener has had one)
      await waitFor(
        () => {
          document.dispatchEvent(new Event('visibilitychange'))
          expect(screen.queryByRole('heading', { name: /can't read this device's sign-in/i })).toBeNull()
        },
        { timeout: t(10_000), interval: 500 },
      )
      await online(client)
      await waitFor(() => expect(window.location.pathname).toBe('/t/general'), { timeout: t(10_000) })
    },
    t(45_000),
  )

  it('leaves the pairing screen by itself when it was left there and the key reads', async () => {
    const { client, show } = await app({ path: '/enroll' })
    show()
    await waitFor(() => expect(window.location.pathname).toBe('/t/general'), { timeout: t(10_000) })
    await online(client)
  })

  it('on the pairing screen, it leaves when the app comes to the front and the key reads again', async () => {
    const { phone, show } = await app({ path: '/enroll' })
    phone.readable = false
    show()
    expect(screen.getByRole('heading', { name: PAIRING })).toBeDefined()
    phone.readable = true
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(window.location.pathname).toBe('/t/general'), { timeout: t(10_000) })
  })
})

describe('a phone whose key is really gone', () => {
  it('shows pairing and stays there', async () => {
    const { show } = await app({ paired: false })
    show()
    await waitFor(() => expect(screen.getByRole('heading', { name: PAIRING })).toBeDefined(), { timeout: t(15_000) })
    document.dispatchEvent(new Event('visibilitychange'))
    await new Promise((r) => setTimeout(r, 50)) // timing-ok: lets the re-check answer; the screen must not change
    expect(window.location.pathname).toBe('/enroll')
  })
})

it.each([
  ['never connected: asks for the link at once', false, 'Paste link', false],
  ['connected before: the sign-in page, as in any browser', true, 'Sign in', false],
  ['chats left that could not be removed: the page that says so', false, 'Sign in', true],
])('signed out, opened from an iPhone Home Screen, %s', async (_, paired, name, uncleared) => {
  const { setPlatform, webPlatform } = await import('../../src/lib/platform.ts')
  setPlatform({ ...webPlatform, isIos: () => true, installState: () => 'installed' })
  vi.stubGlobal('fetch', async () => Response.json({ error: 'unauthorized' }, { status: 401 }))
  const { show, storage } = await app({ paired })
  if (uncleared) storage.clear = async () => Promise.reject(new Error('blocked'))
  show()
  await screen.findByRole('button', { name }, { timeout: t(10_000) })
  if (uncleared) await screen.findByText(/could not be removed from this device/)
})
