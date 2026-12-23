// @vitest-environment node
// #2306: a share is sent from the /share page on a bad link. The relay takes it, the answer never comes back, the page
// says to try again. The owner corrects the note, then taps Send. Real ShareScreen, real socket
// client, real relay, a local TCP proxy that loses the answer.
import net from 'node:net'
import { FakeBridge, t, waitFor as until } from '@talos-app/testkit'
// @ts-expect-error jsdom ships no types
import { JSDOM } from 'jsdom'
import { afterEach, expect, it } from 'vitest'
// @ts-expect-error ws's own entry file has no types; the web app does not depend on ws
import { WebSocket as NodeWs } from '../../../relay/node_modules/ws/wrapper.mjs'
import { startTestRelay } from '../../../relay/test/core/harness.ts'

// The relay needs the node environment (it reads its migrations by file URL), so the page's window is made here, before React loads.
const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const k of [
  'window',
  'document',
  'navigator',
  'localStorage',
  'sessionStorage',
  'HTMLElement',
  'HTMLTextAreaElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLButtonElement',
  'Element',
  'Node',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'location',
  'history',
  'DocumentFragment',
  'SVGElement',
  'DOMParser',
])
  Object.defineProperty(globalThis, k, {
    value: k === 'window' ? dom.window : (dom.window as never)[k],
    configurable: true,
    writable: true,
  })
dom.window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never
Object.defineProperty(globalThis, 'matchMedia', { value: dom.window.matchMedia, configurable: true })
const { cleanup, fireEvent, render, waitFor, within } = await import('@testing-library/react')
const screen = within(document.body)
const { MemoryRouter, Route, Routes } = await import('react-router')
const { ShareScreen } = await import('../../src/features/share/index.tsx')
const { memoryPendingStore } = await import('../../src/features/share/shareTarget.ts')
const { ClientProvider } = await import('../../src/lib/client.ts')
const { createSocketClient } = await import('../../src/lib/socketClient.ts')
const { createMemoryStorage } = await import('../../src/lib/storage.ts')

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  cleanup()
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function world() {
  const relay = await startTestRelay({ env: { SHARE_ENABLED: '1' } })
  cleanups.push(() => relay.stop())
  const bridge = new FakeBridge({
    relayWs: relay.wsBase,
    key: relay.bridgeKey,
    features: ['share/1'],
    verifyOwner: false,
    autoReply: false,
  } as never)
  await bridge.connect()
  cleanups.push(() => bridge.close())
  // the bad link: while `lossy`, what the app sends arrives and nothing comes back on the connections open at that moment
  const live = new Set<{ mute: boolean; a: net.Socket; b: net.Socket }>()
  const proxy = net.createServer((a) => {
    const b = net.connect(relay.relay.port, '127.0.0.1')
    const p = { mute: false, a, b }
    live.add(p)
    a.on('data', (d) => b.write(d))
    b.on('data', (d) => void (p.mute || a.write(d)))
    for (const s of [a, b])
      s.on('error', () => {}).on('close', () => {
        a.destroy()
        b.destroy()
      })
  })
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
  cleanups.push(() => {
    for (const p of live) p.a.destroy()
    proxy.close()
  })
  const storage = createMemoryStorage()
  let deviceId = 'none'
  let dials = 0
  class Ws extends (NodeWs as unknown as new (u: string, o: object) => WebSocket) {
    constructor(url: string) {
      super(url, { headers: relay.deviceHeaders?.(deviceId) })
      dials++
    }
  }
  for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'] as const)
    Object.defineProperty(Ws, k, { value: (NodeWs as never)[k] })
  const client = createSocketClient({
    storage,
    WebSocketImpl: Ws as unknown as typeof WebSocket,
    wsUrl: `ws://127.0.0.1:${(proxy.address() as net.AddressInfo).port}/ws`,
    isOnline: () => true,
    isVisible: () => true,
    clientInfo: { version: '0.0.0', standalone: true, platform: 'desktop' },
  })
  deviceId = (await client.ensureDevice()).deviceId
  await client.start({ pinned: true })
  cleanups.push(() => client.close())
  await until(() => client.store.getState().connection === 'online', 5000, 'online')
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/share?text=the+hotel+booking']}>
        <Routes>
          <Route path="/share" element={<ShareScreen store={memoryPendingStore()} />} />
          <Route path="/t/:thread" element={<p data-testid="landed">thread</p>} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
  const got = () =>
    bridge.rec.frames
      .map((e) => e.raw)
      .filter((f) => f.type === 'message')
      .map((f) => `${f.thread_id}: ${f.text}`)
  const loseAnswers = () => {
    for (const p of live) p.mute = true
  }
  return { client, got, loseAnswers, dials: () => dials }
}

const note = () => screen.getByLabelText(/What should .* do\?/)
/**
 * Types into the note. A setup file loads React before the window above exists, and React then never listens for text input,
 * so the field's own onChange is called, as React calls it for a keystroke.
 */
async function type(value: string) {
  const el = note() as unknown as Record<string, { onChange(e: unknown): void }>
  const props = Object.keys(el).find((k) => k.startsWith('__reactProps$')) as string
  el[props]?.onChange({ target: { value } })
  await waitFor(() => expect((note() as HTMLTextAreaElement).value).toBe(value))
}
const send = () => screen.getByRole('button', { name: 'Send' })

async function firstTry(w: Awaited<ReturnType<typeof world>>) {
  await screen.findByRole('button', { name: 'Send' })
  await type('Cancel this booking')
  w.loseAnswers()
  fireEvent.click(send())
  await until(() => new Set(w.got()).size === 1, 5000, 'the relay handing the first try to the Mac')
  await screen.findByRole('alert', {}, { timeout: 25_000 })
  await until(() => w.dials() > 1 && w.client.store.getState().connection === 'online', 25_000, 'the link back')
  expect((note() as HTMLTextAreaElement).value).toBe('Cancel this booking')
  await waitFor(() => expect((send() as HTMLButtonElement).disabled).toBe(false))
}

it(
  'a corrected note sent after a lost answer reaches the Mac',
  async () => {
    const w = await world()
    await firstTry(w)
    await type('Keep this booking, only move it to Friday')
    fireEvent.click(send())
    await screen.findByTestId('landed', {}, { timeout: 10_000 }) // the page leaves as it does for a share that was sent
    await new Promise((r) => setTimeout(r, t(1000)))
    expect(w.got()).toContain('general: Keep this booking, only move it to Friday')
  },
  t(70_000),
)
