// @vitest-environment jsdom
// The real App against the fake relay: every top-level screen the owner is shown from the first render to the first usable
// one. The target is one launch screen, then the app.
import { FakeRelay, NodeWebSocket, t } from '@talos-app/testkit'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: t(30_000) })

let relay: FakeRelay
const clients: { close(): void }[] = []
const stops: (() => void)[] = []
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
})
afterEach(async () => {
  for (const s of stops.splice(0)) s()
  cleanup()
  for (const c of clients.splice(0)) c.close()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  await relay.stop()
})

/** What is on top right now, in the owner's terms. */
function onScreen(): string {
  if (document.querySelector('[data-boot-screen]')) return 'launch'
  const main = document.querySelector('main')
  const text = (main ?? document.body).textContent ?? ''
  // a page that is nothing but the word; a drawn thread fetching its older messages says it on a button
  if (/^\s*(Loading…|Opening…)\s*$/.test(text)) return 'loading'
  return text.trim() === '' ? 'blank' : 'app'
}
/** Every different screen in order, as each change to the page leaves it. */
function record(): string[] {
  const seen: string[] = []
  const note = () => {
    const now = onScreen()
    if (seen.at(-1) !== now) seen.push(now)
  }
  const watch = new MutationObserver(note)
  watch.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true })
  stops.push(() => watch.disconnect())
  return seen
}

async function coldStart(path: string, opts: { dial?: Promise<void>; ref?: () => Promise<Response> } = {}) {
  window.history.pushState({}, '', path)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).includes('/api/push/ref/') && opts.ref) return opts.ref()
      await new Promise((r) => setTimeout(r, 30)) // the sign-in check takes a moment, as on a phone
      return Response.json({ signed_in: true, device_pinned: true })
    }),
  )
  const { App } = await import('../../src/App.tsx')
  const { createSocketClient } = await import('../../src/lib/socketClient.ts')
  const { createMemoryStorage } = await import('../../src/lib/storage.ts')
  const { ensureDeviceKey } = await import('../../src/lib/deviceKey.ts')
  const storage = createMemoryStorage()
  await ensureDeviceKey(storage)
  class SlowSocket extends (NodeWebSocket as unknown as typeof WebSocket) {
    override send(data: Parameters<WebSocket['send']>[0]) {
      if (opts.dial) void opts.dial.then(() => super.send(data))
      else super.send(data)
    }
  }
  const client = createSocketClient({
    storage,
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    WebSocketImpl: SlowSocket as unknown as typeof WebSocket,
  })
  clients.push(client)
  const seen = record()
  render(<App client={client} storage={storage} />)
  return { client, seen }
}

describe('a cold start shows one launch screen, then the app', () => {
  it.each([['/'], ['/threads'], ['/t/general'], ['/settings']])('%s', async (path) => {
    const { seen, client } = await coldStart(path)
    await waitFor(() => expect(client.store.getState().readySeq).toBeDefined(), { timeout: t(10_000) })
    await waitFor(() => expect(onScreen()).toBe('app'), { timeout: t(10_000) })
    expect(seen).toEqual(['launch', 'app'])
  })
})

describe('the launch screen always ends', () => {
  it('a relay that never answers leaves the owner in the shell, not behind the logo', async () => {
    const real = globalThis.setTimeout
    // the cover's own limit, without a real eight-second wait
    const { COVER_MAX_MS } = await import('../../src/features/launch/useLaunchCover.ts')
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) =>
      real(fn, ms === COVER_MAX_MS ? 400 : ms, ...a)) as typeof setTimeout)
    await coldStart('/', { dial: new Promise<void>(() => {}) })
    await waitFor(() => expect(document.querySelector('.app-root')).not.toBeNull(), { timeout: t(10_000) })
    await waitFor(() => expect(document.querySelector('[data-boot-screen]')).toBeNull(), { timeout: t(10_000) })
    expect(document.querySelector('.app-root')?.hasAttribute('inert')).toBe(false)
    vi.restoreAllMocks()
  })
})
