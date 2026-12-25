import { t } from '@talos-app/testkit'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HealthBanner } from '../../src/features/health/HealthBanner.tsx'
import { usePushState } from '../../src/features/pwa/push.ts'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { MetaProvider } from '../../src/lib/connectionMeta.ts'
import {
  RELAY_DOWN_GRACE_MS,
  RELAY_UP_STABLE_MS,
  resetLinkShownForTests,
  setLinkGraceForTests,
} from '../../src/lib/linkShown.ts'
import { getPlatform } from '../../src/lib/platform.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'
import { FakeWs, resetFakeSockets } from '../helpers/fake-ws.ts'

// A short drop of the relay link, or of the Mac, shows nothing (owner, 2026-11-15: "it flashes on and off pretty regularly");
// one that lasts RELAY_DOWN_GRACE_MS (10 s) says so (lib/linkShown.ts). Sending still reads the real state.
describe('link grace', () => {
  vi.setConfig({ testTimeout: t(65_000) })

  beforeEach(() => {
    resetLinkShownForTests()
    setLinkGraceForTests(null)
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })
  afterEach(() => {
    vi.useRealTimers()
    setLinkGraceForTests(0)
  })

  const offlineLine = /You're offline|Can't reach your server/

  describe('a drop of the relay link', () => {
    it('shorter than the grace shows nothing at all; a longer one says so once it has lasted that long', async () => {
      const client = setup({})
      renderWith(<Banners />, client, '/t/general', '/t/:thread')
      act(() => client.store.setState((s) => ({ ...s, connection: 'unreachable' })))
      act(() => {
        vi.advanceTimersByTime(RELAY_DOWN_GRACE_MS - 5_000)
      })
      expect(screen.queryByText(offlineLine)).toBeNull()
      // back, and stayed back: nothing was ever shown
      act(() => client.store.setState((s) => ({ ...s, connection: 'online' })))
      act(() => {
        vi.advanceTimersByTime(RELAY_UP_STABLE_MS + 100)
      })
      act(() => client.store.setState((s) => ({ ...s, connection: 'unreachable' })))
      act(() => {
        vi.advanceTimersByTime(RELAY_DOWN_GRACE_MS - 1_000)
      })
      expect(screen.queryByText(offlineLine)).toBeNull()
      act(() => {
        vi.advanceTimersByTime(2_000)
      })
      expect(screen.getByText(offlineLine)).toBeTruthy()
    })
  })

  const link = (client: ReturnType<typeof setup>, connection: 'online' | 'connecting' | 'unreachable') =>
    act(() => client.store.setState((s) => ({ ...s, connection })))

  describe('one steady state across reconnect attempts (#1766)', () => {
    it('the banner is up by about 10 s of a dial that never ends, and does not flicker between attempts', async () => {
      const client = setup({})
      link(client, 'online')
      renderWith(<Banners />, client, '/t/general', '/t/:thread')
      link(client, 'unreachable')
      act(() => {
        vi.advanceTimersByTime(RELAY_DOWN_GRACE_MS - 1_000)
      })
      expect(screen.queryByText(offlineLine)).toBeNull()
      act(() => {
        vi.advanceTimersByTime(2_000)
      })
      expect(screen.getByText(offlineLine)).toBeTruthy()
      // every retry flips the socket to 'connecting' for its dial and back to 'unreachable' when it fails: the line stays
      for (let i = 0; i < 4; i++) {
        link(client, 'connecting')
        expect(screen.getByText(offlineLine)).toBeTruthy()
        act(() => {
          vi.advanceTimersByTime(5_000)
        })
        expect(screen.getByText(offlineLine)).toBeTruthy()
        link(client, 'unreachable')
        expect(screen.getByText(offlineLine)).toBeTruthy()
      }
    })
  })

  describe('the first open on a network that leaves the socket hanging (#2319)', () => {
    const wait = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms)
      })

    it('says the server cannot be reached once the grace is over, and keeps saying it through the next dials', () => {
      const client = setup({})
      link(client, 'connecting') // the page's own first dial: it has never been online
      renderWith(<Banners />, client, '/t/general', '/t/:thread')
      wait(RELAY_DOWN_GRACE_MS - 1_000)
      expect(screen.queryByText(offlineLine)).toBeNull()
      wait(2_000)
      expect(screen.getByText("Can't reach your server.")).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Retry now' })).toBeTruthy()
      // each dial hangs until the client gives up on it, then a short wait, then the next one
      for (let i = 0; i < 3; i++) {
        wait(9_000)
        link(client, 'unreachable')
        expect(screen.getByText("Can't reach your server.")).toBeTruthy()
        wait(1_000)
        link(client, 'connecting')
        expect(screen.getByText("Can't reach your server.")).toBeTruthy()
      }
      link(client, 'online')
      wait(RELAY_UP_STABLE_MS + 200)
      expect(screen.queryByText(offlineLine)).toBeNull()
    })

    /** Moves the clock in small steps and says when (ms from now) the banner was up. */
    const shownDuring = (ms: number) => {
      const at: number[] = []
      for (let t = 100; t <= ms; t += 100) {
        wait(100)
        if (screen.queryByText(offlineLine)) at.push(t)
      }
      return at
    }

    it('a link that comes back after the grace clears it within the stable wait, with nothing else re-rendering', () => {
      const client = setup({})
      link(client, 'connecting')
      renderWith(<Banners />, client, '/t/general', '/t/:thread')
      expect(shownDuring(12_000)[0]).toBeLessThanOrEqual(RELAY_DOWN_GRACE_MS + 200)
      link(client, 'online')
      expect(shownDuring(20_000).at(-1)).toBeLessThanOrEqual(RELAY_UP_STABLE_MS + 200)
    })
  })
})

// A network that lets HTTPS through but not the live connection (hotel, office): the banner names it and gives the way out.
// The real socket client and the real Banners; the sockets and the relay's HTTPS answers are driven by the test, on fake time.
describe('live connection blocked', () => {
  const BLOCKED = /This network blocks Talos's live connection/
  const EITHER = /This network (blocks|may be blocking) Talos's live connection/
  const UNREACHABLE = /Can't reach your server/
  const WITHIN_MS = 15_000

  const me = () => Response.json({ device_pinned: true, has_passkey: true })
  const html = () => new Response('<html>Sign in to Hotel Wi-Fi</html>', { headers: { 'Content-Type': 'text/html' } })
  const down = async (): Promise<Response> => {
    throw new TypeError('Failed to fetch')
  }

  let https: (path: string) => Promise<Response>
  let onDial: (s: FakeWs) => void
  let calls: string[]
  /** The questions of the watch alone: a failed dial asks /api/me too, to learn whether the session ended. */
  let checks: number
  let visible: boolean
  let client: SocketClient
  let sockets: FakeWs[]

  /** How each kind of network in the issue treats a dial. */
  const refuse = (s: FakeWs) => void setTimeout(() => s.fail(1006), 50) // a refused upgrade and a sign-in page look the same here
  const hang = () => {}
  const silent = (s: FakeWs) => void setTimeout(() => s.open(), 50)
  const good = (s: FakeWs) => void setTimeout(() => s.up(), 50)

  class Ws extends FakeWs {
    constructor() {
      super()
      onDial(this)
    }
  }

  beforeEach(async () => {
    sockets = resetFakeSockets()
    resetLinkShownForTests()
    setLinkGraceForTests(null)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.spyOn(console, 'info').mockImplementation(() => {})
    calls = []
    checks = 0
    visible = true
    https = async () => me()
    onDial = good
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: Ws as unknown as typeof WebSocket,
      backoff: { random: () => 0.5 },
      isOnline: () => true,
      isVisible: () => visible,
      fetchImpl: (async (path: string, init?: RequestInit) => {
        calls.push(path)
        if (path === '/api/me' && init?.cache === 'no-store') checks++
        return https(path)
      }) as unknown as typeof fetch,
    })
    await client.ensureDevice()
  })
  afterEach(() => {
    cleanup()
    client.close()
    vi.useRealTimers()
    vi.restoreAllMocks()
    setLinkGraceForTests(0)
  })

  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  async function open(ui = <Banners />) {
    await client.start({ pinned: true })
    render(
      <MemoryRouter>
        <MetaProvider store={client.meta}>
          <ClientProvider client={client}>{ui}</ClientProvider>
        </MetaProvider>
      </MemoryRouter>,
    )
  }
  /** Online on a good network, then the network turns into `kind`. */
  async function thenNetwork(kind: (s: FakeWs) => void) {
    await open()
    await pass(5_000)
    expect(client.store.getState().connection).toBe('online')
    onDial = kind
    act(() => sockets.at(-1)?.fail(1006))
  }

  describe('HTTPS works and the live connection keeps failing', () => {
    const kinds = { 'refused or answered with a page': refuse, hanging: hang, 'open but silent': silent }
    for (const [name, kind] of Object.entries(kinds)) {
      it(`${name}: said within 15 s of losing the link, and it stays`, async () => {
        await thenNetwork(kind)
        await pass(RELAY_DOWN_GRACE_MS - 1_000)
        expect(screen.queryByText(EITHER)).toBeNull() // the no-flashing rule: nothing before the grace is over
        expect(screen.queryByText(UNREACHABLE)).toBeNull()
        await pass(WITHIN_MS - RELAY_DOWN_GRACE_MS + 1_000)
        expect(screen.getByText(EITHER)).toBeTruthy()
        for (let i = 0; i < 60; i++) {
          await pass(1_000)
          expect(screen.getByText(EITHER)).toBeTruthy()
          expect(screen.queryByText(UNREACHABLE)).toBeNull()
        }
      })
    }

    it('gives the way out, and says what happens to messages', async () => {
      await thenNetwork(refuse)
      await pass(WITHIN_MS)
      vi.useRealTimers()
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      expect(screen.getByText(/Your messages are kept/).textContent).toMatch(/another network, such as mobile data/)
      expect(screen.queryByText(/notification/)).toBeNull() // only the iPhone app answers from a notification by HTTPS
      expect(screen.getByRole('button', { name: 'Retry now' })).toBeTruthy()
    })

    it('goes away once the link is back and stays up, with no other notice in between', async () => {
      await thenNetwork(refuse)
      await pass(WITHIN_MS)
      onDial = good
      act(() => client.reconnect())
      for (let i = 0; i < 50; i++) {
        await pass(100)
        expect(screen.queryByText(UNREACHABLE)).toBeNull()
      }
      expect(screen.queryByText(BLOCKED)).toBeNull()
    })
  })

  describe('the server says over HTTPS that the Mac is away while the live connection is down (#2421)', () => {
    const MAC_AWAY = /is offline|asleep|agent is disconnected|[Ww]ake/
    const said = () => document.body.textContent ?? ''
    const screens = { Home: <HealthBanner />, 'a thread': <Banners /> }
    const kinds = { 'refused or answered with a page': refuse, hanging: hang, 'open but silent': silent }
    /** What `/api/status` says about the Mac. */
    let macAway: boolean

    beforeEach(() => {
      macAway = true
      vi.stubGlobal('fetch', async () => {
        if (https === down) return down() // no network at all: the status is not read either
        const at = new Date().toISOString()
        const gone = new Date(Date.now() - 3600_000).toISOString()
        const bridge = { online: false, last_seen: gone, down_since: gone }
        return Response.json(statusOf(macAway ? { at, mac_problems: ['bridge_offline'], bridge } : { at }))
      })
      // the server has the health feature, which the shared `ready` fixture does not list
      const health = (s: { relayFeatures: string[] }) => {
        if (!s.relayFeatures.includes('health/1')) client.store.setState({ relayFeatures: ['health/1'] })
      }
      client.store.subscribe(health)
      health(client.store.getState())
    })
    afterEach(() => vi.unstubAllGlobals())

    /** Never a word about the Mac, and the sentence about the network in time. */
    async function onlyTheNetwork() {
      for (let ms = 500; ms <= 40_000; ms += 500) {
        await pass(500)
        expect(said(), `after ${ms} ms`).not.toMatch(MAC_AWAY)
        if (ms >= WITHIN_MS) expect(screen.getByText(EITHER)).toBeTruthy()
      }
    }

    for (const [where, ui] of Object.entries(screens)) {
      for (const [name, kind] of Object.entries(kinds)) {
        it(`${where}, opened on such a network (${name}): the Mac is not blamed first`, async () => {
          onDial = kind
          await open(ui)
          await onlyTheNetwork()
        })
      }
    }
  })

  describe('the reconnect backoff holds', () => {
    /** Dials in each minute. */
    const perMinute = async (minutes: number, during: (s: number) => void = () => {}) => {
      const out: number[] = []
      for (let m = 0; m < minutes; m++) {
        const before = sockets.length
        for (let s = 0; s < 60; s++) {
          during(m * 60 + s)
          await pass(1_000)
        }
        out.push(sockets.length - before)
      }
      return out
    }

    for (const every of [1, 2, 5, 12, 20])
      it(`coming and going every ${every} s stays under the relay's 30 dials a minute`, async () => {
        await thenNetwork(refuse)
        const dials = await perMinute(4, (s) => {
          if (s % every) return
          visible = !visible
          document.dispatchEvent(new Event('visibilitychange'))
        })
        expect(Math.max(...dials), String(dials)).toBeLessThan(30)
      })
  })

  describe('the network is not blamed', () => {
    const never = async (ms: number) => {
      for (let t = 0; t < ms; t += 500) {
        await pass(500)
        expect(screen.queryByText(EITHER)).toBeNull()
      }
    }

    it('when HTTPS fails too, is answered by a sign-in page, or never answers', async () => {
      const answers = [down, async () => html(), () => new Promise<Response>(() => {})]
      for (const answer of answers) {
        https = answer
        await thenNetwork(refuse)
        await never(40_000)
        expect(screen.getByText(UNREACHABLE)).toBeTruthy()
        cleanup()
        onDial = good
        act(() => client.reconnect())
        await pass(5_000)
      }
    })

    it('when the session has ended: that is a sign-in, not the network', async () => {
      https = async () => Response.json({ error: 'unauthorized' }, { status: 401 })
      await thenNetwork(refuse)
      await never(40_000)
      expect(client.meta.getState().authFailed).toBe(true)
    })
  })
})

// The set-up card on the main thread's own screen: drawn once, and gone for good once dismissed.
describe('main top', () => {
  beforeEach(() => {
    localStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: false,
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }))
    // a browser that has not been asked about notifications yet
    vi.spyOn(getPlatform().push, 'permission').mockReturnValue('default')
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    usePushState.setState({ permission: 'default', off: false, refreshFailed: false, busy: false, message: null })
  })

  const open = (thread: string, client = setup({ cards: [] })) =>
    renderWith(
      <Routes>
        <Route path="t/:thread" element={<ThreadScreen />} />
      </Routes>,
      client,
      `/t/${thread}`,
    )

  it('the main thread shows the notification card once, and Not now takes it away for good', async () => {
    const client = setup({ cards: [] })
    open('general', client)
    expect(await screen.findByTestId('thread-screen')).toBeTruthy()
    expect(screen.queryByTestId('setup-card')).toBeNull() // not before the owner's first message
    await act(async () => void (await client.sendMessage({ threadId: 'general', text: 'Plan my day' })))
    expect(await screen.findAllByTestId('setup-card')).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(screen.queryByTestId('setup-card')).toBeNull()
    cleanup()
    open('general', client)
    expect(await screen.findByTestId('thread-screen')).toBeTruthy()
    expect(screen.queryByTestId('setup-card')).toBeNull()
  })

  it('a trouble notice is at the top of the main thread', async () => {
    const client = setup({ cards: [] })
    client.store.setState((s) => ({ ...s, connection: 'offline' }))
    renderWith(
      <Routes>
        <Route path="t/:thread" element={<ThreadScreen />} />
      </Routes>,
      client,
      '/t/general',
    )
    expect(await screen.findByText(/You're offline/)).toBeTruthy()
  })
})
