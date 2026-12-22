// A network that lets HTTPS through but not the live connection (hotel, office): the banner names it and gives the way out.
// The real socket client and the real Banners; the sockets and the relay's HTTPS answers are driven by the test, on fake time.
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NotConnectedYet } from '../../src/features/health/NotConnectedYet.tsx'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { MetaProvider } from '../../src/lib/connectionMeta.ts'
import { RELAY_DOWN_GRACE_MS, resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from '../helpers/fake-ws.ts'

const BLOCKED = /This network blocks Talos's live connection/
/** Said while a dial only hangs: it may still be a slow link. */
const MAYBE = /This network may be blocking Talos's live connection/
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
    fetchImpl: (async (path: string) => {
      calls.push(path)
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

    it(`${name}: said within 15 s when the app is opened there`, async () => {
      onDial = kind
      await open()
      await pass(WITHIN_MS)
      expect(screen.getByText(EITHER)).toBeTruthy()
    })
  }

  for (const [name, kind] of Object.entries(kinds))
    it(`${name}: said within 15 s also when the client was already waiting long between dials`, async () => {
      https = down
      await thenNetwork(refuse)
      await pass(60_000) // a real outage: the waits between dials have grown to their longest
      onDial = good
      https = async () => me()
      act(() => sockets.at(-1)?.fail(1006))
      await pass(20_000)
      expect(client.store.getState().connection).toBe('online') // back, but not for long enough to start the waits over
      onDial = kind
      act(() => sockets.at(-1)?.fail(1006))
      await pass(WITHIN_MS)
      expect(screen.getByText(EITHER)).toBeTruthy()
    })

  for (const [name, kind] of Object.entries({ hanging: hang, 'open but silent': silent }))
    it(`${name}: said for certain once a dial has got nowhere for its whole time`, async () => {
      await thenNetwork(kind)
      await pass(WITHIN_MS)
      expect(screen.getByText(MAYBE)).toBeTruthy()
      await pass(10_000)
      expect(screen.getByText(BLOCKED)).toBeTruthy()
    })

  it('gives the way out, and says what happens to messages', async () => {
    await thenNetwork(refuse)
    await pass(WITHIN_MS)
    vi.useRealTimers()
    await userEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(screen.getByText(/Your messages are kept/).textContent).toMatch(/another network, such as mobile data/)
    expect(screen.queryByText(/notification/)).toBeNull() // only the iPhone app answers from a notification by HTTPS
    expect(screen.getByRole('button', { name: 'Retry now' })).toBeTruthy()
  })

  it('names the notification in the iPhone app, where answering from one needs no live connection', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'ios' })
    try {
      await thenNetwork(refuse)
      await pass(WITHIN_MS)
      vi.useRealTimers()
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      expect(screen.getByText(/answer from a Talos notification/)).toBeTruthy()
    } finally {
      vi.unstubAllGlobals()
    }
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

  for (const [name, kind] of Object.entries(kinds))
    for (const miss of ['refused', 'never answered'])
      it(`${name}: one missed check (${miss}) does not take the right words off the screen`, async () => {
        await thenNetwork(kind)
        await pass(30_000)
        expect(screen.getByText(BLOCKED)).toBeTruthy()
        // weak Wi-Fi: every third question gets no answer, never two in a row
        let asked = 0
        let missed = 0
        https = async () => {
          if (++asked % 3 !== 1) return me()
          missed++
          return miss === 'refused' ? down() : new Promise<Response>(() => {})
        }
        for (let i = 0; i < 120; i++) {
          await pass(1_000)
          expect(screen.queryByText(UNREACHABLE), `after ${i + 1} s`).toBeNull()
          expect(screen.getByText(EITHER)).toBeTruthy()
        }
        expect(missed).toBeGreaterThan(2)
      })

  /** From the network going away with no word from the browser, to "Can't reach your server.": the wait for the next check (10 s),
   *  two checks with no answer (5 s each) and the pause between them (4 s). */
  const GONE_WITHIN_MS = 25_000
  for (const [name, kind] of Object.entries(kinds))
    for (const at of [0, 3_000, 6_000, 9_000])
      it(`${name}: the network goes away completely ${at / 1000} s later: said in time, and it stays said`, async () => {
        await thenNetwork(kind)
        await pass(30_000 + at)
        expect(screen.getByText(BLOCKED)).toBeTruthy()
        https = () => new Promise<Response>(() => {})
        onDial = hang
        await pass(GONE_WITHIN_MS)
        for (let i = 0; i < 60; i++) {
          expect(screen.getByText(UNREACHABLE)).toBeTruthy()
          expect(screen.queryByText(EITHER)).toBeNull()
          await pass(1_000)
        }
      })

  it('the first-connection screen says it too, instead of blaming the server', async () => {
    onDial = refuse
    await open(<NotConnectedYet />)
    await pass(WITHIN_MS)
    expect(screen.getByText(BLOCKED)).toBeTruthy()
    expect(screen.queryByText(UNREACHABLE)).toBeNull()
    expect(screen.getByText(/another network, such as mobile data/)).toBeTruthy()
  })
})

describe('the app comes back to the front on such a network', () => {
  const show = (on: boolean) => {
    visible = on
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
  }
  for (const [name, kind] of Object.entries({ refused: refuse, hanging: hang, silent }))
    for (const before of [2_000, 6_000, 12_000, 45_000])
      it(`${name}: hidden ${before / 1000} s into the outage, the right words are there within 15 s of coming back`, async () => {
        for (const away of [1_000, 5_000, 12_000, 30_000, 120_000]) {
          await thenNetwork(kind)
          await pass(before)
          show(false)
          await pass(away)
          show(true)
          await pass(WITHIN_MS)
          expect(screen.queryByText(EITHER), `away ${away} ms`).toBeTruthy()
          expect(screen.queryByText(UNREACHABLE)).toBeNull()
          cleanup()
          onDial = good
          act(() => client.reconnect())
          await pass(40_000) // up long enough to start the waits over
        }
      })

  it('a short look away does not take the known answer off the screen', async () => {
    await thenNetwork(refuse)
    await pass(WITHIN_MS)
    show(false)
    await pass(6_000)
    show(true)
    for (let i = 0; i < 30; i++) {
      await pass(500)
      expect(screen.getByText(BLOCKED)).toBeTruthy()
    }
  })

  it('after the machine slept, with no event from the page', async () => {
    await thenNetwork(refuse)
    await pass(45_000)
    vi.setSystemTime(Date.now() + 3600_000)
    await pass(11_000 + WITHIN_MS)
    expect(screen.getByText(BLOCKED)).toBeTruthy()
  })

  it('after the network went away and came back', async () => {
    await thenNetwork(refuse)
    await pass(45_000)
    act(() => void window.dispatchEvent(new Event('offline')))
    await pass(20_000)
    act(() => void window.dispatchEvent(new Event('online')))
    await pass(WITHIN_MS)
    expect(screen.getByText(BLOCKED)).toBeTruthy()
  })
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

  for (const up of [200, 1_500, 5_000, 20_000])
    it(`a link that says ready and drops after ${up} ms gets a few early dials in all, not a few per drop`, async () => {
      const flap = (s: FakeWs) => {
        good(s)
        setTimeout(() => s.fail(1006), 50 + up)
      }
      https = down // no early dials without HTTPS: the backoff alone
      await thenNetwork(flap)
      const alone = await perMinute(5)
      onDial = good
      act(() => client.reconnect())
      await pass(60_000)
      https = async () => me()
      onDial = flap
      act(() => sockets.at(-1)?.fail(1006))
      const dials = await perMinute(5)
      const sum = (n: number[]) => n.reduce((a, b) => a + b, 0)
      expect(sum(dials), `${dials} against ${alone}`).toBeLessThanOrEqual(sum(alone) + 4)
      expect(Math.max(...dials.slice(1))).toBeLessThanOrEqual(Math.max(...alone.slice(1)) + 1)
    })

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

  it('on a drop shorter than the grace', async () => {
    await thenNetwork(refuse)
    await never(8_000)
    onDial = good
    act(() => client.reconnect())
    await never(20_000)
    expect(screen.queryByText(UNREACHABLE)).toBeNull()
  })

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

  it('any more, once HTTPS stops working as well', async () => {
    await thenNetwork(refuse)
    await pass(WITHIN_MS)
    expect(screen.getByText(BLOCKED)).toBeTruthy()
    https = down
    await pass(11_000)
    expect(screen.queryByText(EITHER)).toBeNull()
    expect(screen.getByText(UNREACHABLE)).toBeTruthy()
  })

  it('when the server comes back between two dials: HTTPS works before the next dial has had its turn', async () => {
    https = down
    await thenNetwork(refuse)
    await pass(31_000)
    onDial = good // the server is back; the client is still waiting out its backoff
    https = async () => me()
    await never(40_000)
    expect(client.store.getState().connection).toBe('online')
  })

  for (const [opens, ready] of [
    [3_000, 14_000],
    [8_000, 16_000],
    [15_000, 19_500],
  ] as const)
    it(`for certain when the link is only slow: open at ${opens} ms, ready at ${ready} ms`, async () => {
      await thenNetwork((s) => {
        setTimeout(() => s.open(), opens)
        setTimeout(() => s.ready(), ready)
      })
      for (let t = 0; t < 40_000; t += 250) {
        await pass(250)
        expect(screen.queryByText(BLOCKED)).toBeNull()
      }
      expect(client.store.getState().connection).toBe('online')
      expect(screen.queryByText(MAYBE)).toBeNull()
    })

  it('when the relay itself closes each dial: its close code came over the live connection', async () => {
    await thenNetwork((s) => void setTimeout(() => s.fail(4429), 50))
    await never(40_000)
  })

  it('and a relay that refuses is not dialled more than a few times ahead of the backoff', async () => {
    https = async (path) => (path === '/ws' ? new Response('{}', { status: 429 }) : me())
    await thenNetwork(refuse)
    const before = sockets.length
    await pass(120_000)
    expect(sockets.length - before).toBeLessThanOrEqual(14) // the backoff alone makes about 11
  })

  it('when the relay turns the dials away for coming too often', async () => {
    https = async (path) => (path === '/ws' ? new Response('{}', { status: 429 }) : me())
    await thenNetwork(refuse)
    await never(40_000)
  })

  it('when the session has ended: that is a sign-in, not the network', async () => {
    https = async () => Response.json({ error: 'unauthorized' }, { status: 401 })
    await thenNetwork(refuse)
    await never(40_000)
    expect(client.meta.getState().authFailed).toBe(true)
  })
})

describe('the checks themselves', () => {
  it('ask nothing while the link is up, the page is hidden, or the client is closed', async () => {
    await open()
    await pass(60_000)
    expect(calls).toEqual([])
    onDial = hang
    visible = false
    act(() => sockets.at(-1)?.fail(1006))
    await pass(60_000)
    expect(calls).toEqual([])
    visible = true
    await pass(11_000)
    expect(calls.length).toBeGreaterThan(0)
    client.close()
    calls = []
    await pass(60_000)
    expect(calls).toEqual([])
  })
})
