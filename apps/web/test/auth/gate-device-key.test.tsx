// @vitest-environment jsdom
import { FakeRelay, NodeWebSocket, t } from '@talos-app/testkit'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: t(30_000) })

// The pauses between two reads of the key pass at once. Only these: the page's own three-second limit on that read stays.
vi.mock('../../src/features/auth/reread.ts', async (original) => ({
  ...(await original<typeof import('../../src/features/auth/reread.ts')>()),
  pauseBeforeReread: () => new Promise<void>((r) => setTimeout(r, 5)),
}))

let relay: FakeRelay
const clients: { close(): void }[] = []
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
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ signed_in: true, device_pinned: true })),
  )
})
afterEach(async () => {
  cleanup()
  for (const c of clients.splice(0)) c.close()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  await relay.stop()
})

const PAIRING = /^Connect this device$/

async function app() {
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
  await ensureDeviceKey(inner)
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
})
