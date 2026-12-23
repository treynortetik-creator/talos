// @vitest-environment jsdom
// The relay drops a device's push address when the device pairs again under a new passkey (#2212). The real App must send
// it again by itself on the next open, although the browser never lost its subscription, or the owner silently gets no pushes.
import { FakeRelay, NodeWebSocket, t } from '@talos-app/testkit'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: t(30_000) })

const SUB = { endpoint: 'https://push.example.com/abc', keys: { p256dh: 'p', auth: 'a' } }
let relay: FakeRelay
let posts: unknown[] = []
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
  relay = await new FakeRelay().start()
  posts = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/push/subscribe' && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)))
        return new Response(null, { status: 204 })
      }
      return Response.json({ signed_in: true, device_pinned: true, vapid_public_key: 'k' })
    }),
  )
})
afterEach(async () => {
  cleanup()
  for (const c of clients.splice(0)) c.close()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  await relay.stop()
})

async function open(path: string) {
  const { App } = await import('../../src/App.tsx')
  const { createSocketClient } = await import('../../src/lib/socketClient.ts')
  const { createMemoryStorage } = await import('../../src/lib/storage.ts')
  const { ensureDeviceKey } = await import('../../src/lib/deviceKey.ts')
  const { setPlatform, webPlatform } = await import('../../src/lib/platform.ts')
  setPlatform({
    ...webPlatform,
    push: { ...webPlatform.push, permission: () => 'granted', resubscribe: async () => SUB },
  })
  const storage = createMemoryStorage()
  await ensureDeviceKey(storage)
  const client = createSocketClient({
    storage,
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    WebSocketImpl: NodeWebSocket as unknown as typeof WebSocket,
  })
  clients.push(client)
  window.history.pushState({}, '', path)
  return render(<App client={client} storage={storage} />)
}

it('coming home from the pairing screen sends the push address again, with no reload and no tap', async () => {
  await open('/enroll')
  // pairing ends at "/", which goes straight on to the main thread
  await waitFor(() => expect(window.location.pathname).toMatch(/^\/($|t\/|threads)/), { timeout: t(10_000) })
  await waitFor(() => expect(posts).toContainEqual(SUB), { timeout: t(10_000) })
})

it('every later open sends it again too', async () => {
  const first = await open('/')
  await waitFor(() => expect(posts).toContainEqual(SUB), { timeout: t(10_000) })
  first.unmount()
  posts = []
  await open('/')
  await waitFor(() => expect(posts).toContainEqual(SUB), { timeout: t(10_000) })
})
