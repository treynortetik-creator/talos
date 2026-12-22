// @vitest-environment node
// A notification tap goes to an app window; a relay-served tab (org page, media, download) cannot route the message.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGIN = 'https://talos.example.com'
type Listener = (e: unknown) => void
const listeners = new Map<string, Listener[]>()
class FakeExtendableEvent {}
class FakeFetchEvent extends FakeExtendableEvent {}

type Win = {
  url: string
  focused: boolean
  posted: unknown[]
  focus: () => Promise<Win>
  postMessage: (m: unknown) => void
}
const win = (path: string): Win => {
  const w: Win = {
    url: `${ORIGIN}${path}`,
    focused: false,
    posted: [],
    focus: async () => {
      w.focused = true
      return w
    },
    postMessage: (m) => void w.posted.push(m),
  }
  return w
}
let windows: Win[] = []
let opened: string[] = []
const fakeClients = {
  claim: async () => {},
  matchAll: async () => windows,
  openWindow: async (u: string) => void opened.push(u),
}

afterAll(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('PROD', true)
  vi.stubGlobal('FetchEvent', FakeFetchEvent)
  vi.stubGlobal('ExtendableEvent', FakeExtendableEvent)
  Object.assign(globalThis, {
    __WB_MANIFEST: [{ url: 'index.html', revision: 'r1' }],
    location: new URL(`${ORIGIN}/sw.js`),
    registration: { scope: `${ORIGIN}/` },
    clients: fakeClients,
    skipWaiting: async () => {},
    addEventListener: (t: string, fn: Listener) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
  })
  Object.assign(globalThis, { self: globalThis })
  await import('../../src/sw.ts')
})

beforeEach(() => {
  windows = []
  opened = []
})

async function click(navigate = '/t/work') {
  const waits: Promise<unknown>[] = []
  for (const fn of listeners.get('notificationclick') ?? [])
    fn({
      action: '',
      notification: { close() {}, data: { navigate } },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    })
  await Promise.all(waits)
}

describe('notificationclick window choice', () => {
  it.each(['/p/pg_01JBF3V7Q8K2M4N6P8R0S2T4E0', '/media/x.png', '/api/files/f1/download'])(
    'skips a relay-served tab %s and focuses the app window',
    async (path) => {
      const relayTab = win(path) // most recently focused
      const app = win('/t/general')
      windows = [relayTab, app]
      await click()
      expect(relayTab.focused).toBe(false)
      expect(relayTab.posted).toEqual([])
      expect(app.focused).toBe(true)
      expect(app.posted).toEqual([{ type: 'talos:navigate', url: '/t/work' }])
      expect(opened).toEqual([])
    },
  )
  it('opens a new window when only relay-served tabs are open', async () => {
    const relayTab = win('/p/pg_1')
    windows = [relayTab]
    await click()
    expect(relayTab.focused).toBe(false)
    expect(opened).toEqual(['/t/work'])
  })
  it('still uses the most recent app window', async () => {
    const a = win('/t/a')
    const b = win('/t/b')
    windows = [a, b]
    await click()
    expect(a.focused).toBe(true)
    expect(b.focused).toBe(false)
  })
})
