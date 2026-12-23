// In the Mac app's own window the owner sits at the Mac: "Your Mac is offline" is false there (#1875). It says what is known: macOS
// reports no network, only the server can't be reached, or only the agent's link is down. A phone or a browser keeps its words.
// The outages run the real socket client with its real keepalive and the real waits of lib/linkShown.ts, because which banner an
// outage reaches is decided there: a store pinned to "online" never sees it.
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from '../helpers/fake-ws.ts'

const shell = vi.hoisted(() => ({ on: true }))
vi.mock('../../src/lib/native/shell.ts', async (original) => ({
  ...(await original<typeof import('../../src/lib/native/shell.ts')>()),
  getShell: () => (shell.on ? { kind: 'desktop' } : null),
}))

beforeEach(() => {
  shell.on = true
  resetLinkShownForTests()
  localStorage.setItem('talos.host', 'mac')
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  setLinkGraceForTests(0)
  localStorage.clear()
})

const NO_INTERNET = /no internet connection/
const NO_SERVER = "This Mac can't reach your server."
const AGENT_LINK = /Talos on this Mac lost its connection to your server/
const IF_DOWN = "If this Mac's internet is down, your agent can't reach Claude or your phone either."
const MAC_OFFLINE = /Mac is offline|asleep|Wake the Mac/
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const page = () => document.body.textContent ?? ''
const more = () => act(() => screen.getByRole('button', { name: 'More' }).click())

describe('an outage, with the real client and the real waits', () => {
  let client: SocketClient
  let network = true // what macOS reports (navigator.onLine)
  let answering = true // whether the relay answers this window's keepalive

  async function start() {
    network = true
    answering = true
    setLinkGraceForTests(null)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Load failed'))),
    )
    resetFakeSockets()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { random: () => 0.5 },
      isOnline: () => network,
      now: () => Date.now(),
      fetchImpl: (async () => Promise.reject(new TypeError('Load failed'))) as typeof fetch,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    render(
      <MemoryRouter>
        <MetaProvider store={client.meta}>
          <ClientProvider client={client}>
            <Banners />
          </ClientProvider>
        </MetaProvider>
      </MemoryRouter>,
    )
    act(() => FakeWs.all.at(-1)?.up(5_000)) // the desktop's 5 s keepalive
    await run(20)
    expect(page()).toBe('') // healthy: nothing to say
  }
  afterEach(() => client.close())

  /** Lets `seconds` pass, the relay answering pings if it still does. Returns what the page said at the end of each second. */
  async function run(seconds: number): Promise<string[]> {
    const said: string[] = []
    for (let i = 0; i < seconds; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000)
        const s = FakeWs.all.at(-1)
        if (answering && s?.readyState === FakeWs.OPEN) s.pong()
      })
      said.push(page())
    }
    return said
  }
  const macGone = () =>
    act(() => FakeWs.all.at(-1)?.deliver('presence', { bridge_online: false, last_seen: ago(0), queue_depth: 0 }))
  const macosSays = (up: boolean) =>
    act(() => {
      network = up
      window.dispatchEvent(new Event(up ? 'online' : 'offline'))
    })

  it("everything goes silent, macOS still reports a network: this Mac can't reach the server, and what that may mean", async () => {
    await start()
    answering = false
    const said = await run(180)
    expect(said.join()).not.toMatch(NO_INTERNET)
    expect(said.join()).not.toMatch(MAC_OFFLINE)
    for (const s of said.slice(35)) expect(s).toContain(NO_SERVER) // steady across the reconnect attempts
    expect(screen.getByRole('button', { name: 'Retry now' })).toBeTruthy()
    more()
    expect(page()).toContain(IF_DOWN)
  })

  it('macOS reports no network: this Mac has no internet, what that stops, and Retry', async () => {
    await start()
    answering = false
    macosSays(false)
    const said = await run(180)
    expect(said[5]).toBe('') // a blip shows nothing
    expect(said.join()).not.toMatch(MAC_OFFLINE)
    for (const s of said.slice(11)) expect(s).toMatch(NO_INTERNET)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    more()
    expect(page()).toContain("Your agent can't reach Claude or your phone until it's back.")
  })

  it("only the agent's link is down, every other request fails or hangs: never claims the internet is down", async () => {
    await start()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    )
    macGone()
    const said = await run(240)
    expect(said.join()).not.toMatch(NO_INTERNET)
    expect(said.join()).not.toContain(NO_SERVER)
    expect(said.join()).not.toMatch(MAC_OFFLINE)
    for (const s of said.slice(31)) expect(s).toMatch(AGENT_LINK)
    more()
    expect(page()).toContain(IF_DOWN)
    expect(page()).toMatch(/Your messages wait on the server for up to 7 days\./)
  })
})

function mount(state: Record<string, unknown>, lastSeen: string | null, ui = <Banners />, networkOffline = false) {
  const client = createFakeClient()
  const meta = createMetaStore()
  meta.setState({ networkOffline })
  client.store.setState((s) => ({
    connection: 'online',
    presence: { ...s.presence, bridge_online: false, last_seen: lastSeen },
    ...state,
  }))
  render(
    <MemoryRouter>
      <MetaProvider store={meta}>
        <ClientProvider client={client}>{ui}</ClientProvider>
      </MetaProvider>
    </MemoryRouter>,
  )
}
const stubStatus = (status: unknown) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => (status === null ? new Response('nope', { status: 500 }) : new Response(JSON.stringify(status)))),
  )

it("a phone or a browser keeps today's words for the Mac", () => {
  shell.on = false
  stubStatus(null)
  mount({}, ago(30_000))
  expect(page()).toMatch(/Your Mac is offline\. Last seen .* ago\./)
  more()
  expect(page()).toContain('Its connection to the server just dropped.')
  expect(page()).toMatch(/Your messages wait on the server for up to 7 days\./)
  expect(page()).not.toMatch(/internet/)
})
