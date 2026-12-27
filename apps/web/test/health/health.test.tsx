import { AgentRecoverFrame, type HealthStatusT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BACK_WAIT_MS, WAIT_MS } from '../../src/features/agent-config/agentRestart.ts'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { HealthBanner } from '../../src/features/health/HealthBanner.tsx'
import { HealthScreen } from '../../src/features/health/HealthScreen.tsx'
import { NotConnectedYet, useNeverConnected } from '../../src/features/health/NotConnectedYet.tsx'
import { bannerFor, healthRows } from '../../src/features/health/rows.ts'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { onPresence } from '../../src/lib/socket-frames-threads.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { AT, statusOf } from './status.ts'

function AgentScreen() {
  return useNeverConnected() ? <NotConnectedYet /> : <p>Agent screen</p>
}

// #2414: the agent is disconnected but its computer is on and can restart it. Home and Health offer the same Restart as the thread
// banner, and none of the three says to wake the computer. And with a network that blocks the live connection (#2320), no notice
// about the Mac stands beside the sentence about the network.
describe('agent away', () => {
  afterEach(() => {
    cleanup()
    setLinkGraceForTests(0)
    resetLinkShownForTests()
    vi.unstubAllGlobals()
  })

  const HOUR_AGO = new Date(Date.now() - 3600_000).toISOString()
  type Presence = { restart_helper?: boolean; superseded?: boolean }
  type Blocked = false | 'maybe' | 'yes'

  /** The agent gone for an hour, as the relay's status and its presence frame both say it. */
  function show(
    ui: React.ReactElement,
    o: { presence?: Presence; bridge?: Partial<HealthStatusT['bridge']>; blocked?: Blocked } = {},
  ) {
    const status = statusOf({
      at: new Date().toISOString(),
      mac_problems: ['bridge_offline'],
      mod: { state: 'unknown', last_seen: null, expected: true } as never,
      bridge: { online: false, last_seen: HOUR_AGO, down_since: HOUR_AGO, ...o.bridge },
    })
    const fetched = vi.fn(async () => new Response(JSON.stringify(status), { status: 200 }))
    vi.stubGlobal('fetch', fetched)
    const c = setup()
    c.store.setState((s) => ({
      connection: o.blocked ? 'unreachable' : 'online',
      presence: { ...s.presence, bridge_online: false, last_seen: HOUR_AGO, ...o.presence },
    }))
    const meta = createMetaStore()
    if (o.blocked) meta.setState({ liveBlocked: o.blocked })
    renderWith(<MetaProvider store={meta}>{ui}</MetaProvider>, c)
    return Object.assign(fetched, { client: c })
  }
  const said = () => document.body.textContent ?? ''
  const restart = () => screen.queryByRole('button', { name: 'Restart' })
  /** The status is in and drawn. */
  const settled = async (fetched: ReturnType<typeof show>) => {
    await waitFor(() => expect(fetched).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 30))
  }

  describe('the agent is disconnected and its computer can restart it', () => {
    for (const [name, ui] of [
      ['Home', <HealthBanner key="h" />],
      ['a thread', <Banners key="b" />],
      ['Health', <HealthScreen key="s" />],
    ] as const)
      it(`${name} offers the restart and never says to wake the computer`, async () => {
        await settled(show(ui, { presence: { restart_helper: true } }))
        expect(said()).toContain('Your agent is disconnected.')
        expect(restart()).not.toBeNull()
        expect(said()).not.toMatch(/is offline|asleep|[Ww]ake/)
      })

    for (const [name, ui] of [
      ['Home', <HealthBanner key="h" />],
      ['a thread', <Banners key="b" />],
    ] as const)
      it(`${name} is quiet as soon as the agent is back, though the last status is older`, async () => {
        const x = show(ui, { presence: { restart_helper: true } })
        await settled(x)
        expect(restart()).not.toBeNull()
        act(() =>
          x.client.store.setState((s) => ({
            presence: { ...s.presence, bridge_online: true, restart_helper: false },
          })),
        )
        expect(restart()).toBeNull()
        expect(said()).not.toMatch(/is offline|asleep|disconnected|[Ww]ake/)
        // a short drop right after that does not bring the old status back
        resetLinkShownForTests()
        setLinkGraceForTests(null)
        act(() => x.client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: false } })))
        expect(said()).not.toMatch(/is offline|asleep|disconnected|[Ww]ake/)
      })
  })

  describe('no restart where it could not work', () => {
    it('the computer itself is off: Home says to wake it, Health says it is offline', async () => {
      show(<HealthBanner />)
      const banner = await screen.findByTestId('health-banner')
      expect(banner.getAttribute('data-kind')).toBe('bridge_offline')
      expect(banner.textContent).toMatch(/offline/)
      expect(within(banner).getByRole('link', { name: 'Connection details' })).toBeTruthy()
      expect(restart()).toBeNull()
      cleanup()
      await settled(show(<HealthScreen />))
      expect((await screen.findByTestId('health-row-bridge')).textContent).toMatch(/offline since/)
      expect(restart()).toBeNull()
    })

    it('the server refused the computer’s key: that message, and no restart, on Home and Health', async () => {
      const o = { presence: { restart_helper: true }, bridge: { auth_refused_at: HOUR_AGO } }
      show(<HealthBanner />, o)
      await waitFor(() => expect(screen.getByTestId('health-banner').getAttribute('data-kind')).toBe('key_refused'))
      expect(restart()).toBeNull()
      cleanup()
      show(<HealthScreen />, o)
      await screen.findByTestId('health-row-bridge')
      await waitFor(() => expect(restart()).toBeNull())
    })
  })

  describe('a network that blocks the live connection', () => {
    for (const restart_helper of [true, false])
      for (const [name, ui, id] of [
        ['Home', <HealthBanner key="h" />, 'health-banner'],
        ['a thread', <Banners key="b" />, undefined],
      ] as const)
        it(`${name} says only that, not what the Mac does (helper: ${restart_helper})`, async () => {
          const fetched = show(ui, { blocked: 'yes', presence: restart_helper ? { restart_helper } : {} })
          await settled(fetched)
          await waitFor(() => expect(said()).toContain("This network blocks Talos's live connection."))
          if (id) expect(screen.getByTestId(id).getAttribute('data-kind')).toBe('network_blocked')
          else expect(screen.queryByTestId('health-banner')).toBeNull()
          expect(said()).not.toMatch(/is offline|asleep|agent is disconnected|[Ww]ake/)
          expect(restart()).toBeNull()
        })
  })
})

// Two bridges used one key. While the older one has not rejoined, the app says "bridge superseded" instead of a plain
// "offline", and while two bridges share the key it says another bridge connected. Driven through the real components.
describe('bridge superseded', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const NOW = Date.parse('2026-10-29T20:00:00.000Z')
  const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()

  describe('the presence frame', () => {
    it('keeps the superseded mark', () => {
      let state: { presence?: unknown } = {}
      const ctx = {
        appliedSync: { seen: false },
        set: (fn: (s: typeof state) => typeof state) => {
          state = { ...state, ...fn(state) }
        },
      }
      onPresence(
        ctx as never,
        {
          bridge_online: false,
          last_seen: iso(1000),
          queue_depth: 0,
          superseded: true,
        } as never,
      )
      expect(state.presence).toMatchObject({ bridge_online: false, superseded: true })
    })
  })

  function mount(presence: { online: boolean; lastSeen: string | null; superseded?: boolean }) {
    const client = createFakeClient()
    client.store.setState({
      connection: 'online',
      presence: {
        ...client.store.getState().presence,
        bridge_online: presence.online,
        last_seen: presence.lastSeen,
        ...(presence.superseded ? { superseded: true } : {}),
      },
    })
    return render(
      <MemoryRouter>
        <ClientProvider client={client}>
          <Banners />
        </ClientProvider>
      </MemoryRouter>,
    )
  }

  describe('Banners', () => {
    it('offline and superseded: one banner that says superseded', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('nope', { status: 500 })),
      )
      mount({ online: false, lastSeen: new Date(Date.now() - 30_000).toISOString(), superseded: true })
      await waitFor(() => expect(screen.getByTestId('mac-banner').getAttribute('data-kind')).toBe('superseded'))
      expect(screen.getByText(/took your (Mac|PC|computer)'s place/i)).toBeTruthy()
    })
    it('online while two bridges share the key: a notice that another bridge connected', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('nope', { status: 500 })),
      )
      mount({ online: true, lastSeen: new Date().toISOString(), superseded: true })
      await waitFor(() => expect(screen.getByTestId('bridge-notice')).toBeTruthy())
      expect(screen.getByTestId('bridge-notice').textContent).toMatch(/took your (Mac|PC|computer)'s place/i)
      expect(screen.queryByTestId('mac-banner')).toBeNull()
    })
  })
})

describe('first connection', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function setup(unreachable = false, refused = false) {
    const status = statusOf({
      bridge: { online: false, last_seen: null, down_since: null, ...(refused && { auth_refused_at: AT }) },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(status)),
    )
    const client = createFakeClient()
    client.store.setState((s) => ({
      connection: unreachable ? 'unreachable' : 'online',
      lastSeq: 0,
      threads: [],
      config: null,
      presence: { ...s.presence, bridge_online: false, last_seen: null },
    }))
    render(
      <ClientProvider client={client}>
        <AgentScreen />
      </ClientProvider>,
    )
    return client
  }

  it('shows the absent computer and recovers on the same screen after retry', async () => {
    const client = setup()
    const hops = within(screen.getByRole('list', { name: 'Connection hops' })).getAllByRole('listitem')
    expect(hops[0]?.textContent).toMatch(/server.*Connected/i)
    expect(hops[1]?.textContent).toMatch(/Mac.*Failed/i)
    await screen.findByText(/Start Talos/)
    const reconnect = vi.spyOn(client, 'reconnect')
    // The Health response can observe the bridge before socket presence catches up.
    vi.mocked(fetch).mockImplementation(async () => Response.json(statusOf()))
    const reads = vi.mocked(fetch).mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Retry now' }))
    expect(reconnect).toHaveBeenCalledOnce()
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(reads))
    await waitFor(() => expect(hops[1]?.textContent).toMatch(/Connected/))
    act(() => client.store.setState({ connection: 'connecting' }))
    const pending = within(screen.getByRole('list', { name: 'Connection hops' }))
    expect(pending.getAllByText('Unknown')).toHaveLength(2)
    expect(screen.queryByText('Agent screen')).toBeNull()
    act(() =>
      client.store.setState((s) => ({ connection: 'online', presence: { ...s.presence, bridge_online: true } })),
    )
    expect(screen.queryByRole('list', { name: 'Connection hops' })).toBeNull()
    expect(screen.getByText('Agent screen')).toBeTruthy()
  })

  it('shows the refused key at the computer hop and copies the diagnosis with Health facts', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { userAgent: navigator.userAgent, clipboard: { writeText } })
    setup(false, true)
    const hops = screen.getByRole('list', { name: 'Connection hops' })
    expect(await within(hops).findByText(/not recognized/i)).toBeTruthy()
    expect(screen.queryByText(/Start Talos/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Not recognized'))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Relay version: 0.4.1'))
  })
})

// A Mac the server has never heard must not be told "it is probably asleep, check Claude is still running": nothing was ever
// running. Every place that words a Mac problem (the presence banner, the Home health banner, the Health row) says
// "Not connected yet" with the one step, the same words as the empty-window card.
describe('mac never connected', () => {
  afterEach(cleanup)

  describe('never connected', () => {
    it('the presence banner on a thread says it', () => {
      const client = createFakeClient()
      client.store.setState({
        connection: 'online',
        presence: { bridge_online: false, last_seen: null, queue_depth: 0, features: [] },
      })
      render(
        <ClientProvider client={client as never}>
          <MemoryRouter>
            <Banners />
          </MemoryRouter>
        </ClientProvider>,
      )
      const t = document.body.textContent ?? ''
      expect(t).toContain('Not connected yet')
      expect(t).not.toMatch(/probably asleep/)
      expect(screen).toBeTruthy()
    })
  })
})

// #2452: "Restart" beside "Your agent is disconnected." restarts right there, with the same signed request as Settings → Restart agent.
// One request per client: every place shows it as running, a second tap sends nothing, and leaving a page does not lose it.
describe('restart in place', () => {
  beforeEach(() => resetAgentDraft())
  afterEach(() => {
    cleanup()
    setLinkGraceForTests(0)
    resetLinkShownForTests()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const HOUR_AGO = new Date(Date.now() - 3600_000).toISOString()
  const frames = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'agent.recover')
  const button = () => screen.queryByRole('button', { name: 'Restart' })

  /** The agent has been gone for an hour; its computer is on and its helper listens. */
  function away(ui: React.ReactElement) {
    const status = statusOf({
      at: new Date().toISOString(),
      mac_problems: ['bridge_offline'],
      mod: { state: 'unknown', last_seen: null, expected: true } as never,
      bridge: { online: false, last_seen: HOUR_AGO, down_since: HOUR_AGO },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(status), { status: 200 })),
    )
    const c = setup()
    c.store.setState((s) => ({
      connection: 'online',
      presence: { ...s.presence, bridge_online: false, last_seen: HOUR_AGO, restart_helper: true },
    }))
    renderWith(ui, c)
    return c
  }
  const shown = async () => {
    await waitFor(() => expect(button()).not.toBeNull())
    return button() as HTMLElement
  }

  describe('Restart in the banner restarts at once', () => {
    it('a tap sends exactly one signed agent.recover restart, and the place says Restarting… while it runs', async () => {
      const c = away(<Banners />)
      const b = await shown()
      expect(b.tagName).toBe('BUTTON')
      fireEvent.click(b)
      await waitFor(() => expect(frames(c)).toHaveLength(1))
      expect(AgentRecoverFrame.safeParse(frames(c)[0]).success).toBe(true)
      expect(frames(c)[0]).toMatchObject({ action: 'restart', osig: expect.any(String) })
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Restarting…' }).getAttribute('aria-busy')).toBe('true'),
      )
      expect((screen.getByRole('button', { name: 'Restarting…' }) as HTMLButtonElement).disabled).toBe(false)
    })

    it('a double tap sends one frame', async () => {
      const c = away(<Banners />)
      const b = await shown()
      fireEvent.click(b)
      fireEvent.click(b)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Restarting…' })).toBeTruthy())
      fireEvent.click(screen.getByRole('button', { name: 'Restarting…' }))
      await waitFor(() => expect(frames(c)).toHaveLength(1))
      await new Promise((r) => setTimeout(r, 50)) // timing-ok: a negative check, a second frame would land by now
      expect(frames(c)).toHaveLength(1)
    })

    it('a refusal is said there, in the words of the settings page, and Restart works again', async () => {
      const c = away(<Banners />)
      c.failNextRecoverWith('The agent was restarted less than 2 minutes ago. Give it a moment, then try again.')
      fireEvent.click(await shown())
      const note = await screen.findByTestId('banner-note')
      expect(note.textContent).toMatch(/restarted a moment ago/)
      expect(note.querySelector('.text-danger')).toBeNull() // nothing is broken
      expect(button()?.closest('div')?.contains(note)).toBe(false) // under the line, never beside the button
      expect(screen.queryByText(/Restarting/)).toBeNull()
      fireEvent.click(await shown())
      await waitFor(() => expect(frames(c)).toHaveLength(2))
    })

    it('no answer after 30 s is said there', async () => {
      const c = away(<Banners />)
      c.silenceNextRecover()
      const b = await shown()
      vi.useFakeTimers({ shouldAdvanceTime: true })
      fireEvent.click(b)
      await waitFor(() => expect(frames(c)).toHaveLength(1)) // signed and sent before the clock jumps
      await act(async () => void (await vi.advanceTimersByTimeAsync(WAIT_MS + 1000)))
      expect(frames(c)).toHaveLength(1)
      const note = await screen.findByTestId('banner-note')
      expect(note.textContent).toContain('did not answer')
      expect(note.querySelector('.text-danger')).not.toBeNull()
    })

    it('too long: the agent does not return, and it is said', async () => {
      const c = away(<Banners />)
      const b = await shown()
      vi.useFakeTimers({ shouldAdvanceTime: true })
      fireEvent.click(b)
      await screen.findByRole('button', { name: 'Restarting…' })
      await waitFor(() => expect(frames(c)).toHaveLength(1)) // signed and sent before the clock jumps
      await act(async () => void (await vi.advanceTimersByTimeAsync(BACK_WAIT_MS + 1000)))
      expect((await screen.findByTestId('banner-note')).textContent).toContain('has not come back')
      expect(frames(c)).toHaveLength(1)
    })
  })
})

describe('rows', () => {
  const quiet = (on: boolean) => on

  describe('bannerFor', () => {
    it('mod_quiet always; bridge_offline only outside the quiet window', () => {
      expect(bannerFor(statusOf({ mac_problems: ['mod_quiet'] }), quiet(true))).toEqual({
        kind: 'mod_quiet',
        text: 'Your agent may have stopped.',
        next: expect.stringContaining('Restart my agent'),
      })
      expect(bannerFor(statusOf({ mac_problems: ['bridge_offline'] }), quiet(true))).toBeNull()
      expect(bannerFor(statusOf({ mac_problems: ['bridge_offline'] }), quiet(false))?.kind).toBe('bridge_offline')
      expect(bannerFor(statusOf(), quiet(false))).toBeNull()
    })
  })

  describe('the Claude account row', () => {
    const withAccount = (account: { plan_label: string | null; problem: string | null }) =>
      statusOf({ beat: { ...statusOf().beat!, account } })
    it('shows the sentence, in red, when Talos will not start on the account', () => {
      const sentence = "Talos runs on a Claude Pro or Max subscription. This computer's Claude is using an API key."
      const row = healthRows(withAccount({ plan_label: null, problem: sentence }), { scheduler: undefined }).find(
        (x) => x.id === 'account',
      )
      expect(row).toMatchObject({ tone: 'bad', detail: sentence })
    })
  })
})

// Claude not signed in on the agent's computer: the supervisor's state reaches the app as presence.main, and while it is
// `signin` the app says so in plain words for that computer, instead of looking dead. It clears when the state moves on.
// Driven through real presence frames (onPresence), the real Banners and the host words.
describe('signin banner', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const GENERIC =
    'Claude needs you to sign in: use the sign-in card in this app. If there is no card, sign in to Claude on your computer.'

  function mount(features: string[]) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    )
    const client = createFakeClient()
    client.store.setState({ connection: 'online' })
    const presence = (main?: string, online = true) =>
      act(() =>
        onPresence(
          {
            appliedSync: { seen: false },
            set: (fn: (s: never) => object) => client.store.setState(fn(client.store.getState() as never)),
          } as never,
          {
            bridge_online: online,
            last_seen: new Date().toISOString(),
            queue_depth: 0,
            features,
            ...(main ? { main } : {}),
          } as never,
        ),
      )
    render(
      <MemoryRouter>
        <ClientProvider client={client}>
          <Banners />
        </ClientProvider>
      </MemoryRouter>,
    )
    return { presence }
  }

  describe('the sign-in banner', () => {
    it('on a computer not known yet: says what to do while Main is at signin, and clears when it is not', async () => {
      const { presence } = mount([])
      presence('signin')
      await waitFor(() => expect(screen.getByTestId('signin-banner').textContent).toBe(GENERIC))
      presence('running')
      await waitFor(() => expect(screen.queryByTestId('signin-banner')).toBeNull())
      presence('signin')
      await waitFor(() => expect(screen.getByTestId('signin-banner')).toBeTruthy())
      presence(undefined) // the bridge sent no state (a stale file): no banner
      await waitFor(() => expect(screen.queryByTestId('signin-banner')).toBeNull())
    })

    it('only from a live bridge, and other states show nothing', async () => {
      const { presence } = mount([])
      for (const s of ['waiting', 'starting', 'stopped']) {
        presence(s)
        await new Promise((r) => setTimeout(r, 20))
        expect(screen.queryByTestId('signin-banner'), s).toBeNull()
      }
      presence('signin', false)
      await new Promise((r) => setTimeout(r, 20))
      expect(screen.queryByTestId('signin-banner')).toBeNull()
    })
  })
})
