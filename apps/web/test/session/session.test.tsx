// CC-C3: the session store, sheet panel, header chip and composer `/` picker, against the scripted fake session.
import { SessionControlFrame, type SessionStateT } from '@talos-app/protocol'
import { agentRowSample, agentsSnapshotSample } from '@talos-app/testkit'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import {
  chipParts,
  filterCommands,
  INSTALL_HINT,
  isModOnline,
  MOD_FRESH_MS,
  resetWords,
  USAGE_AGE_AFTER_MS,
  USAGE_DIM_AFTER_MS,
  usageAge,
  usedPct,
  WARN_USED_PCT,
} from '../../src/features/session/logic.ts'
import { SessionPanel } from '../../src/features/session/SessionPanel.tsx'
import { SessionChip, SessionTrigger } from '../../src/features/session/SessionTrigger.tsx'
import { createSessionController, outcomeFromResult } from '../../src/features/session/store.ts'
import { DROPPED_MAYBE_CHANGED, OFFLINE_NOT_CHANGED } from '../../src/features/threads/manage/useThreadPatch.ts'
import { ClientProvider, NoAnswerError, NotSentError, RequestTimeoutError } from '../../src/lib/client.ts'
import type { FakeClientOptions } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

// The repo has no jest-dom; the four matchers this file needs.
expect.extend({
  toHaveTextContent(el: Element, want: string | RegExp) {
    const got = el.textContent ?? ''
    return { pass: typeof want === 'string' ? got.includes(want) : want.test(got), message: () => `text was "${got}"` }
  },
  toHaveAttribute(el: Element, name: string, value?: string) {
    const got = el.getAttribute(name)
    return { pass: value === undefined ? got !== null : got === value, message: () => `${name} was ${got}` }
  },
  toHaveValue(el: HTMLTextAreaElement, want: string) {
    return { pass: el.value === want, message: () => `value was "${el.value}"` }
  },
  toBeInTheDocument(el: Element) {
    return { pass: document.body.contains(el), message: () => 'not in the document' }
  },
})
declare module 'vitest' {
  interface Assertion {
    toHaveTextContent(want: string | RegExp): void
    toHaveAttribute(name: string, value?: string): void
    toHaveValue(want: string): void
    toBeInTheDocument(): void
  }
}

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

function mount(opts: FakeClientOptions = {}, ui?: (client: ReturnType<typeof setup>) => React.ReactElement) {
  const client = setup(opts)
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>{ui ? ui(client) : <SessionPanel threadId="general" />}</MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return client
}

const sentControls = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'session.control')

describe('modOnline (injectable clock)', () => {
  it('keeps controls live for a fresh heartbeat on the corrected clock', async () => {
    const client = mount()
    await screen.findByTestId('session-controls')
    const offset = -120_000
    await act(async () => {
      client.store.setState({ clockOffset: offset })
      client.session.patch({ at: new Date(Date.now() + offset).toISOString() })
    })
    expect(screen.queryByTestId('session-controls')).toBeTruthy()
  })

  const base = (over: Partial<SessionStateT> = {}): SessionStateT =>
    ({
      session_id: 's',
      source: 'mod',
      capabilities: ['stop'],
      rate_limits: [],
      surfaces: [],
      at: '2026-10-28T16:00:00.000Z',
      ...over,
    }) as SessionStateT
  const t0 = Date.parse('2026-10-28T16:00:00.000Z')
  it('is live only for a fresh mod state with capabilities', () => {
    expect(isModOnline(base(), t0 + 10_000)).toBe(true)
    expect(isModOnline(base(), t0 + MOD_FRESH_MS + 1)).toBe(false)
    expect(isModOnline(base({ capabilities: [] }), t0)).toBe(false)
    expect(isModOnline(base({ source: 'hooks' }), t0)).toBe(false)
    expect(isModOnline(undefined, t0)).toBe(false)
  })
  it('goes stale as the clock moves', async () => {
    let now = t0
    const client = setup()
    const ctl = createSessionController(client, { now: () => now, tickMs: 10 })
    const off = ctl.start()
    client.emit('session.state', { state: base() })
    expect(ctl.store.getState().modOnline).toBe(true)
    now = t0 + 60_000
    await wait(40)
    expect(ctl.store.getState().modOnline).toBe(false)
    off()
  })
  it('expires a heartbeat on the next tick when a slow device learns the relay time', () => {
    vi.useFakeTimers()
    const client = setup()
    const ctl = createSessionController(client, { now: () => t0, tickMs: 1000 })
    const off = ctl.start()
    try {
      client.emit('session.state', { state: base() })
      expect(ctl.store.getState().modOnline).toBe(true)
      client.store.setState({ clockOffset: 120_000 })
      vi.advanceTimersByTime(1000)
      expect(ctl.store.getState().modOnline).toBe(false)
    } finally {
      off()
      vi.useRealTimers()
    }
  })
  it('maps results to calm or plain outcomes', () => {
    expect(
      outcomeFromResult({ ok: false, code: 'model_switch_pending', text: 'Waiting for confirmation at the Mac.' }).kind,
    ).toBe('pending')
    expect(outcomeFromResult({ ok: false, code: 'effort_change_pending', text: '' }).kind).toBe('pending')
    expect(outcomeFromResult({ ok: false, code: 'stopped_at_mac', text: 'x' }).text).toBe(
      'Stopped at the Mac. Send a message to continue.',
    )
    expect(outcomeFromResult({ ok: false, code: 'model_switch_denied', text: 'Your hook said no.' })).toMatchObject({
      kind: 'error',
      text: 'Your hook said no.',
    })
  })
})

describe('usage rows and the header chip', () => {
  it('shows weekly and context as percent used, never a cost, and never the 5-hour window the fake peer still sends', async () => {
    mount()
    expect(await screen.findByTestId('meter-week')).toHaveTextContent('60% used')
    expect(screen.getByTestId('meter-context')).toHaveTextContent('31% used · 69% left')
    expect(screen.getByTestId('meter-context')).toHaveTextContent("310k of 1M used (this conversation's memory)")
    expect(screen.getByTestId('meter-week')).toHaveTextContent(/resets/)
    expect(screen.queryByTestId('meter-five')).toBeNull()
    expect(screen.getByTestId('session-usage').textContent).not.toMatch(/5-hour|28%/)
    expect(document.body.textContent).not.toMatch(/\$\d|list price/)
    expect(screen.getByTestId('session-model')).toHaveTextContent('Opus 5.5')
    expect(screen.getByTestId('session-busy')).toHaveTextContent('Idle')
    expect(screen.getByTestId('session-facts')).toHaveTextContent('Also open in: cli, talos')
  })
  it('says "No reading yet" for a missing window, not 0%', async () => {
    const client = mount()
    await screen.findByTestId('meter-week')
    // a window this build does not show leaves the weekly meter with no reading (a spend_limit reading now shows the company
    // limit instead of it: spend-meter.test.tsx)
    client.session.patch({ rate_limits: [{ kind: 'five_hour', percent: 90 }] })
    await waitFor(() => expect(screen.getByTestId('meter-week')).toHaveTextContent('No reading yet'))
    expect(screen.getByTestId('meter-week')).not.toHaveTextContent('0%')
    expect(screen.queryByText(/spend/i)).toBeNull()
  })
  it("the chip carries the two numbers; a lapsed mod dims it and adds a small dot, not words (the width is the header's)", async () => {
    const client = mount({}, () => <SessionChip />)
    const chip = await screen.findByTestId('session-chip')
    // The words on screen are the words a screen reader gets: no separate label that could say something else.
    expect(chip.hasAttribute('aria-label')).toBe(false)
    expect(chip.hasAttribute('role')).toBe(false)
    expect(chip).toHaveTextContent('wk 60% used')
    expect(chip).toHaveTextContent('ctx 31% used')
    expect(chip).not.toHaveTextContent('5h')
    expect(screen.queryByTestId('session-offline-dot')).toBeNull()
    client.session.setMod('offline')
    await waitFor(() => expect(screen.getByTestId('session-offline-dot')).toBeInTheDocument())
    expect(screen.getByTestId('session-chip')).not.toHaveTextContent('not connected')
    expect(screen.getByTestId('session-chip').className).toMatch(/italic/)
  })
  it('the trigger button is named "Session: " plus the words on screen', async () => {
    mount({}, () => <SessionTrigger threadId="general" />)
    // voice control says "click Session": the name must start with it AND keep the visible words
    const button = await screen.findByRole('button', { name: /^Your agent:.*wk\s*60\s*%\s*used.*ctx\s*31\s*%/ })
    expect(button.hasAttribute('aria-label')).toBe(false)
    expect(within(button).getByText(/^Your agent:/).className).toMatch(/sr-only/)
  })
  it('the trigger says "not connected" in its name and tooltip once the mod lapses, and only then', async () => {
    const client = mount({}, () => <SessionTrigger threadId="general" />)
    const button = await screen.findByTestId('session-trigger')
    expect(button.hasAttribute('aria-label')).toBe(false)
    expect(button.hasAttribute('title')).toBe(false)
    client.session.setMod('offline')
    await waitFor(() =>
      expect(screen.getByTestId('session-trigger').getAttribute('aria-label')).toMatch(/not connected/),
    )
    expect(screen.getByTestId('session-trigger').getAttribute('title')).toMatch(/not connected/)
    // the visible words stay in the name
    expect(screen.getByTestId('session-trigger').getAttribute('aria-label')).toMatch(
      /^Your agent: wk 60% used ctx 31% used/,
    )
  })
  it('usedPct is percent USED (not left), clamped, and the warning starts at 85% used', () => {
    const st = (p: number) =>
      ({
        rate_limits: [
          { kind: 'five_hour', percent: p },
          { kind: 'seven_day', percent: 120 },
        ],
      }) as SessionStateT
    expect(usedPct(st(9), 'seven_day')).toBe(100)
    expect(usedPct(undefined, 'seven_day')).toBeUndefined()
    // an older peer still sends five_hour: it is read without error and shows nowhere
    expect(chipParts(st(9))).toEqual({ week: 100 })
    expect(chipParts({ rate_limits: [{ kind: 'five_hour', percent: 9 }] } as SessionStateT)).toBeUndefined()
    expect(WARN_USED_PCT).toBe(85)
  })
  it('hides the chip with no state and words resets in local time', () => {
    expect(chipParts(undefined)).toBeUndefined()
    const now = Date.parse('2026-10-28T16:00:00.000Z')
    expect(resetWords('2026-10-28T20:10:00.000Z', now)).toMatch(/^resets \d{1,2}:\d{2}/)
    expect(resetWords('2026-10-31T20:10:00.000Z', now)).toMatch(/^resets [A-Z][a-z]{2}$/)
    expect(resetWords('2026-11-20T20:10:00.000Z', now)).toMatch(/^resets [A-Z][a-z]{2} \d+$/)
    expect(resetWords(undefined, now)).toBe('')
  })
})

describe('not connected and absent', () => {
  it('offline: known data read-only, no controls, one hint, "Mod offline"', async () => {
    mount({ mod: 'offline' })
    await screen.findByTestId('mod-offline')
    expect(screen.getByTestId('session-model')).toHaveTextContent('Opus 5.5')
    expect(screen.queryByTestId('session-controls')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Compact' })).toBeNull()
    expect(screen.getAllByText(INSTALL_HINT)).toHaveLength(1)
  })
  it('absent: no crash, hint once, no controls, "No reading yet" rows', async () => {
    mount({ mod: 'absent' })
    await wait()
    expect(screen.getByTestId('session-panel')).toHaveAttribute('data-phase', 'absent')
    expect(screen.getAllByText(INSTALL_HINT)).toHaveLength(1)
    expect(screen.queryByTestId('session-controls')).toBeNull()
    expect(screen.getAllByText('No reading yet')).toHaveLength(2)
  })
  it('a stale mod state counts as offline', async () => {
    const client = mount()
    await screen.findByTestId('session-controls')
    client.session.pushStale(120_000)
    await waitFor(() => expect(screen.queryByTestId('session-controls')).toBeNull(), { timeout: 8000 })
    expect(screen.getByTestId('mod-offline')).toBeInTheDocument()
  })
})

describe('a control the connection stopped says so in the one sentence (settings/offline.ts rule)', () => {
  // The fake's send is replaced before the panel is built, so the controller sends through the refusing one.
  const refusing = (err: Error) => (client: ReturnType<typeof setup>) => {
    client.sendOwnerFrame = vi.fn().mockRejectedValue(err) as never
    return <SessionPanel threadId="general" />
  }
  it('not sent (offline): "Not changed…", not the raw "You\'re offline."', async () => {
    mount({}, refusing(new NotSentError('internal', "You're offline.")))
    await userEvent.click(await screen.findByRole('button', { name: 'Compact' }))
    await waitFor(() => expect(screen.getByTestId('session-outcome')).toHaveTextContent(OFFLINE_NOT_CHANGED))
  })
  it('its answer lost to a dropped connection: "may not have changed", not "Connection lost"', async () => {
    mount({}, refusing(new NoAnswerError('internal', 'Connection lost')))
    await userEvent.click(await screen.findByRole('button', { name: 'Compact' }))
    await waitFor(() => expect(screen.getByTestId('session-outcome')).toHaveTextContent(DROPPED_MAYBE_CHANGED))
  })
})

describe('controls build the right signed frame', () => {
  it('Stop sends action stop with the shown turn_id, only while busy', async () => {
    const client = mount()
    await screen.findByTestId('session-controls')
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    client.session.patch({ busy: true, turn_id: 'turn_77' })
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(sentControls(client)).toHaveLength(1))
    const f = sentControls(client)[0] as Record<string, unknown>
    expect(SessionControlFrame.safeParse(f).success).toBe(true)
    expect(f).toMatchObject({ action: 'stop', turn_id: 'turn_77', thread_id: 'general' })
    expect(typeof f.control_id).toBe('string')
    await waitFor(() => expect(screen.getByTestId('session-outcome')).toHaveTextContent('Stopped.'))
  })
  it('offers idle Compact and a turn-bound Stop for SDK Main without the mod', async () => {
    const client = mount()
    await screen.findByTestId('session-controls')
    const state = {
      session_id: 'main-session',
      scope: 'main',
      source: 'hooks',
      rate_limits: [],
      surfaces: [],
      at: new Date().toISOString(),
    } as const
    client.emit('session.state', {
      state: { ...state, rate_limits: [], surfaces: [], busy: false, capabilities: ['compact'] },
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Compact' }))
    await waitFor(() => expect(sentControls(client)[0]).toMatchObject({ action: 'compact' }))
    client.emit('session.state', {
      state: { ...state, rate_limits: [], surfaces: [], busy: true, turn_id: 'shown', capabilities: ['stop'] },
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(sentControls(client)[1]).toMatchObject({ action: 'stop', turn_id: 'shown' }))
  })
  describe('Stop background tasks (idle SDK Main with live background tasks)', () => {
    const base = {
      session_id: 'main-session',
      scope: 'main',
      source: 'hooks',
      rate_limits: [],
      surfaces: [],
    } as const
    const idle = (client: ReturnType<typeof setup>, over: Record<string, unknown>) =>
      client.emit('session.state', {
        state: {
          ...base,
          rate_limits: [],
          surfaces: [],
          at: new Date().toISOString(),
          busy: false,
          capabilities: ['compact', 'stop'],
          ...over,
        },
      })

    const shell = (id: string, over: Record<string, unknown> = {}) =>
      agentRowSample({
        id,
        kind: 'shell',
        type: 'shell',
        title: `job ${id}`,
        background: true,
        stoppable: true,
        ...over,
      })
    const rows = (client: ReturnType<typeof setup>, list: ReturnType<typeof agentRowSample>[], over = {}) =>
      client.emit('session.agents', { agents: agentsSnapshotSample(list, { session_id: 'main-session', ...over }) })

    it.each([
      [1, [shell('a')]],
      // live (running, unknown but stoppable) background rows count; a foreground subagent and an ended shell do not
      [
        3,
        [
          shell('a'),
          shell('b', { status: 'unknown' }),
          shell('c', { kind: 'monitor', type: 'monitor' }),
          agentRowSample({ id: 'fg', background: false }),
          shell('d', { status: 'completed', stoppable: false }),
        ],
      ],
    ])(
      'N=%i: shows "Stop background tasks (N)" as its words and its name, and sends the signed stop naming the session',
      async (n, list) => {
        const client = mount()
        await screen.findByTestId('session-controls')
        idle(client, {})
        rows(client, list)
        const b = await screen.findByRole('button', { name: `Stop background tasks (${n})` })
        expect(b).toHaveTextContent(`Stop background tasks (${n})`)
        expect(b.getAttribute('aria-label')).toBe(`Stop background tasks (${n})`)
        expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull() // not the turn Stop
        await userEvent.click(b)
        await waitFor(() => expect(sentControls(client)).toHaveLength(1))
        const f = sentControls(client)[0] as Record<string, unknown>
        expect(SessionControlFrame.safeParse(f).success).toBe(true)
        expect(f).toMatchObject({ action: 'stop', turn_id: 'main-session', thread_id: 'general' })
      },
    )

    it("is not there with no live background row, a snapshot that cannot stop or is another session's, no stop capability, or a turn running", async () => {
      const client = mount()
      await screen.findByTestId('session-controls')
      const gone = () => expect(screen.queryByRole('button', { name: /Stop background tasks/ })).toBeNull()
      const settled = () => screen.findByRole('button', { name: 'Compact' })
      idle(client, {})
      await settled()
      gone() // no snapshot yet
      rows(client, [
        agentRowSample({ id: 'fg', background: false }),
        shell('x', { status: 'completed', stoppable: false }),
      ])
      await settled()
      gone()
      rows(client, [shell('a')], { can_stop: false })
      await settled()
      gone()
      rows(client, [shell('a')], { session_id: 'another-session' })
      await settled()
      gone()
      rows(client, [shell('a')])
      idle(client, { capabilities: ['compact'] })
      await settled()
      gone()
      idle(client, { busy: true, turn_id: 't1', capabilities: ['stop'] })
      await screen.findByRole('button', { name: 'Stop' }) // the turn's own Stop, exactly as before
      gone()
    })

    it('an idle Main with no live background row sends nothing and says so', async () => {
      const client = mount()
      await screen.findByTestId('session-controls')
      idle(client, {})
      const ctl = createSessionController(client)
      expect(await ctl.stopTurn('general', true)).toMatchObject({ kind: 'error', local: true })
      expect(sentControls(client)).toHaveLength(0)
    })

    it('on a phone-width viewport the long label wraps inside its row instead of running off the screen', async () => {
      window.matchMedia = ((q: string) => ({
        matches: /max-width:\s*(\d+)px/.test(q) ? 360 <= Number(/(\d+)px/.exec(q)?.[1]) : false,
        media: q,
        addEventListener() {},
        removeEventListener() {},
      })) as unknown as typeof window.matchMedia
      const client = mount()
      await screen.findByTestId('session-controls')
      idle(client, {})
      rows(
        client,
        Array.from({ length: 12 }, (_, i) => shell(`s${i}`)),
      )
      const b = await screen.findByRole('button', { name: 'Stop background tasks (12)' })
      // jsdom has no layout: the guarantees are the classes that let it wrap and cap its width at the row's
      expect(b.className).toMatch(/\bmax-w-full\b/)
      expect(b.className).toMatch(/\bwhitespace-normal\b/)
      expect(b.className).not.toMatch(/whitespace-nowrap|\btruncate\b/)
      expect(b.parentElement?.className).toMatch(/\bflex-wrap\b/)
    })
  })
  it('Compact says "Compacts after this turn" while busy', async () => {
    const client = mount()
    await screen.findByTestId('session-controls')
    client.session.patch({ busy: true, turn_id: 't1' })
    expect(await screen.findByText('Compacts after this turn')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Compact' }))
    await waitFor(() => expect(screen.getByTestId('session-outcome')).toHaveTextContent('Compacts after this turn.'))
    expect(sentControls(client)[0]).toMatchObject({ action: 'compact' })
  })
  it('model switch: reread warning is inline, tap sends command model, success text shows', async () => {
    const client = mount()
    await userEvent.click(await screen.findByRole('button', { name: /^Model/ }))
    expect(screen.getByTestId('model-reread')).toHaveTextContent('Switching re-reads the whole conversation')
    expect(screen.getByText('Also becomes the default for new sessions.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('radio', { name: 'Sonnet' }))
    await waitFor(() => expect(sentControls(client)).toHaveLength(1))
    const f = sentControls(client)[0] as Record<string, unknown>
    expect(SessionControlFrame.safeParse(f).success).toBe(true)
    expect(f).toMatchObject({ action: 'command', command: 'model', source: 'builtin', args: 'sonnet' })
    await waitFor(() => expect(screen.getByTestId('session-model')).toHaveTextContent('Sonnet 5.5'))
  })
  it('a pending model switch is calm, not an error', async () => {
    mount()
    await userEvent.click(await screen.findByRole('button', { name: /^Model/ }))
    await userEvent.click(screen.getByRole('radio', { name: 'Haiku' }))
    const line = await screen.findByText('Waiting for confirmation at the Mac.')
    expect(line).toHaveAttribute('data-kind', 'pending')
    expect(line.className).not.toMatch(/danger/)
  })
  it('credits models carry the credits note', async () => {
    const client = mount()
    client.store.setState((s) =>
      s.config ? { ...s, config: { ...s.config, session_models: ['default', 'fable'] } } : s,
    )
    client.session.setInventory({
      ...(client.session.inventory() as never as { commands: [] }),
      models: [
        { value: 'default', label: 'Default' },
        { value: 'fable', label: 'Fable' },
      ],
    } as never)
    await userEvent.click(await screen.findByRole('button', { name: /^Model/ }))
    expect(
      await screen.findByText('May use usage credits. The consent prompt appears only at the Mac.'),
    ).toBeInTheDocument()
  })
  it('effort sends command effort; auto is offered; notes show', async () => {
    const client = mount()
    const group = await screen.findByRole('radiogroup', { name: 'Effort' })
    expect(
      within(group)
        .getAllByRole('radio')
        .map((r) => r.textContent),
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'auto'])
    expect(screen.getByText(/Applies from the next message/)).toBeInTheDocument()
    expect(screen.getByText('This model always thinks; effort sets how much.')).toBeInTheDocument()
    expect(screen.queryByTestId('effort-may-ask')).toBeNull()
    await userEvent.click(within(group).getByRole('radio', { name: 'max' }))
    await waitFor(() => expect(sentControls(client)).toHaveLength(1))
    expect(sentControls(client)[0]).toMatchObject({ action: 'command', command: 'effort', args: 'max' })
    await waitFor(() =>
      expect(within(group).getByRole('radio', { name: 'max' })).toHaveAttribute('aria-checked', 'true'),
    )
  })
  it('effort marks "May ask at the Mac" on a model that does not keep the cache', async () => {
    const client = mount()
    await screen.findByRole('radiogroup', { name: 'Effort' })
    client.session.patch({ model: { id: 'claude-opus-4-1', display: 'Opus 4.1' } })
    expect(await screen.findByTestId('effort-may-ask')).toHaveTextContent('May ask at the Mac')
  })
  it('New conversation asks in-app first, then sends clear', async () => {
    const client = mount()
    await userEvent.click(await screen.findByRole('button', { name: 'New conversation' }))
    expect(sentControls(client)).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Start new' }))
    await waitFor(() => expect(sentControls(client)).toHaveLength(1))
    expect(sentControls(client)[0]).toMatchObject({ action: 'clear' })
    expect(sentControls(client)[0]).not.toHaveProperty('args')
  })
})

describe('failures show the result text', () => {
  it.each([
    ['model_switch_denied', 'Your PreModelSwitch hook refused: no Opus before noon.'],
    ['control_stale', 'That tap is more than 2 minutes old. Try again.'],
    ['capability_missing', 'This Claude Code cannot do that.'],
  ] as const)('%s', async (code, text) => {
    const client = mount()
    await screen.findByTestId('session-controls')
    client.session.failNext(code, text)
    await userEvent.click(screen.getByRole('button', { name: 'Compact' }))
    const line = await screen.findByText(text)
    expect(line).toHaveAttribute('data-kind', 'error')
  })
  it('stopped_at_mac shows the fixed sentence', async () => {
    const client = mount()
    await screen.findByTestId('session-controls')
    client.session.failNext('stopped_at_mac', 'whatever the engine said')
    await userEvent.click(screen.getByRole('button', { name: 'Compact' }))
    expect(await screen.findByText('Stopped at the Mac. Send a message to continue.')).toBeInTheDocument()
  })
  it('no answer within the wait says so', async () => {
    const client = setup()
    const ctl = createSessionController(client, { timeoutMs: 40 })
    ctl.start()
    await wait()
    client.session.mute(true)
    const o = await ctl.compact('general')
    expect(o).toMatchObject({ kind: 'error', text: 'The Mac did not answer' })
    expect(Object.keys(ctl.store.getState().pending)).toHaveLength(0)
  })
  it('keeps a newer model refusal when a timed-out compact answers', async () => {
    const client = setup()
    const ctl = createSessionController(client, { timeoutMs: 1000 })
    const off = ctl.start()
    try {
      await Promise.resolve()
      client.session.mute(true)
      vi.useFakeTimers()
      const first = ctl.compact('general')
      await vi.advanceTimersByTimeAsync(1001)
      expect((await first).kind).toBe('error')
      const frame = sentControls(client)[0]!
      const newer = await ctl.command('general', 'model', 'unlisted')
      expect(newer.code).toBe('model_not_allowed')
      client.emit('session.control.result', {
        control_id: frame.control_id as string,
        ok: true,
        text: 'Compacted.',
        at: new Date().toISOString(),
      })
      expect(ctl.store.getState().last?.text).toBe(newer.text)
    } finally {
      off()
      vi.useRealTimers()
    }
  })
  it('refuses on the phone, before sending, what the policy would refuse', async () => {
    const client = setup()
    const ctl = createSessionController(client)
    ctl.start()
    await wait()
    const o = await ctl.stopTurn('general') // not busy: no turn to stop
    expect(o).toMatchObject({ kind: 'error', local: true })
    const o2 = await ctl.command('general', 'model', 'gpt-9')
    expect(o2).toMatchObject({ kind: 'error', local: true, code: 'model_not_allowed' })
    expect(sentControls(client)).toHaveLength(0)
  })
  it('a client that cannot send owner frames says so', async () => {
    const client = setup()
    const bare = { ...client, sendOwnerFrame: undefined } as never
    const ctl = createSessionController(bare)
    ctl.start()
    await wait()
    expect(await ctl.compact('general')).toMatchObject({ kind: 'error', local: true })
  })
})

describe('tabs (Settings > Session, where the lists live)', () => {
  it('lists commands by group with route badges and the Mac-only mark', async () => {
    mount({}, () => <SessionPanel threadId="general" inline />)
    const panel = await screen.findByTestId('session-panel')
    for (const g of ['Built-in', 'Skills', 'Plugins', 'Tool commands'])
      expect(within(panel).getByRole('region', { name: g })).toBeInTheDocument()
    const skills = within(panel).getByRole('region', { name: 'Skills' })
    expect(within(skills).getByText('/deploy').closest('li')).toHaveTextContent('At the Mac only')
    expect(within(skills).getByText('/release-notes').closest('li')).toHaveTextContent('Sends as message')
    expect(
      within(within(panel).getByRole('region', { name: 'Built-in' }))
        .getByText('/context')
        .closest('li'),
    ).toHaveTextContent('Runs here')
  })
  it('lists MCP servers and plugins', async () => {
    mount({}, () => <SessionPanel threadId="general" inline />)
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools' }))
    expect(await screen.findByText('github')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('tab', { name: 'Plugins' }))
    expect(await screen.findByText('old-linter')).toBeInTheDocument()
  })
})

describe('composer / picker', () => {
  const composer = (opts: FakeClientOptions = {}) => mount(opts, () => <Composer threadId="general" />)
  const box = () => screen.getByLabelText('Message')

  it('opens on "/", groups with badges, greys built-ins that are Mac-only, filters as you type', async () => {
    composer()
    await wait()
    await userEvent.type(box(), '/')
    const list = await screen.findByRole('listbox', { name: 'Commands' })
    expect(within(list).getAllByRole('option').length).toBeGreaterThan(8)
    const perms = within(list).getByText('/permissions').closest('[role=option]') as HTMLElement
    expect(perms).not.toHaveAttribute('aria-disabled')
    expect(perms).toHaveTextContent('Typed into the session')
    const usage = within(list).getByText('/usage').closest('[role=option]') as HTMLElement
    expect(usage).toHaveTextContent('Runs here')
    const deploy = within(list).getByText('/deploy').closest('[role=option]') as HTMLElement
    expect(deploy).toHaveAttribute('aria-disabled', 'true')
    await userEvent.type(box(), 'rel')
    expect(
      within(screen.getByRole('listbox'))
        .getAllByRole('option')
        .map((o) => o.getAttribute('data-name')),
    ).toEqual(['release-notes'])
  })
  it('keyboard: arrows move, Enter picks a skill and sends the plain text message, Esc closes', async () => {
    const client = composer()
    await wait()
    await userEvent.type(box(), '/rel')
    expect(box()).toHaveAttribute('aria-activedescendant')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(client.sent.some((f) => f.type === 'message')).toBe(true))
    const msg = client.sent.find((f) => f.type === 'message') as Record<string, unknown>
    expect(msg.text).toBe('/release-notes')
    expect(sentControls(client)).toHaveLength(0)
    expect(box()).toHaveValue('')
    await userEvent.type(box(), '/')
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    await userEvent.keyboard('{ArrowDown}{ArrowDown}')
    const opts = screen.getAllByRole('option')
    expect(opts[2]).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{ArrowUp}')
    expect(opts[1]).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
  })
  it('picking a built-in the mod does not run types it into the session (a signed type_command), never a refusal', async () => {
    const client = composer()
    await wait()
    await userEvent.type(box(), '/perm')
    await userEvent.click(await screen.findByText('/permissions'))
    await waitFor(() => expect(sentControls(client)).toHaveLength(1))
    expect(sentControls(client)[0]).toMatchObject({
      action: 'type_command',
      command: 'permissions',
      source: 'builtin',
    })
    expect(client.sent.filter((f) => f.type === 'message')).toHaveLength(0)
  })
  it('a skill the engine marks at-the-Mac-only is still greyed and picks nothing', async () => {
    const client = composer()
    await wait()
    await userEvent.type(box(), '/depl')
    await userEvent.click(await screen.findByText('/deploy'))
    expect(await screen.findByTestId('composer-note')).toHaveTextContent('At the Mac only.')
    expect(client.sent.filter((f) => f.type === 'message' || f.type === 'session.control')).toHaveLength(0)
  })
  it('with the mod offline /compact is typed, and says so', async () => {
    const client = composer({ mod: 'offline' })
    await wait()
    await userEvent.type(box(), '/comp')
    expect(await screen.findByText('/compact')).toBeInTheDocument()
    const opt = screen.getByText('/compact').closest('[role=option]') as HTMLElement
    expect(opt).toHaveTextContent('Typed into the session')
    expect(opt).not.toHaveAttribute('aria-disabled')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(sentControls(client)).toHaveLength(1))
    expect(sentControls(client)[0]).toMatchObject({ action: 'type_command', command: 'compact' })
  })
  it('"/comp" lists /compact, then /autocompact, and nothing the name does not hold; Tab completes the first into the box', async () => {
    composer()
    await wait()
    await userEvent.type(box(), '/comp')
    expect(screen.getAllByRole('option').map((o) => o.getAttribute('data-name'))).toEqual(['compact', 'autocompact'])
    await userEvent.keyboard('{Tab}')
    expect(box()).toHaveValue('/compact ')
    expect(screen.queryByRole('listbox')).toBeNull()
  })
  it('picking /compact runs the own action; typing /clear maps to it too', async () => {
    const client = composer()
    await wait()
    await userEvent.type(box(), '/compa')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(sentControls(client)).toHaveLength(1))
    expect(sentControls(client)[0]).toMatchObject({ action: 'compact' })
    await userEvent.type(box(), '/clear')
    await userEvent.keyboard('{Escape}{Enter}')
    await waitFor(() => expect(sentControls(client)).toHaveLength(2))
    expect(sentControls(client)[1]).toMatchObject({ action: 'clear' })
    expect(client.sent.filter((f) => f.type === 'message')).toHaveLength(0)
  })
  it('a command that needs an argument keeps typing: /model becomes "/model "', async () => {
    const client = composer()
    await wait()
    await userEvent.type(box(), '/model')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(box()).toHaveValue('/model '))
    await userEvent.type(box(), 'sonnet{Enter}')
    await waitFor(() => expect(sentControls(client)).toHaveLength(1))
    expect(sentControls(client)[0]).toMatchObject({ action: 'command', command: 'model', args: 'sonnet' })
  })
  it('with no inventory yet the fixed list of built-ins is listed, and a built-in typed in the box is typed into the session', async () => {
    const client = composer({ mod: 'absent' })
    await wait()
    await userEvent.type(box(), '/')
    const list = await screen.findByRole('listbox', { name: 'Commands' })
    expect(within(list).getByText('/compact')).toBeInTheDocument()
    expect(within(list).getByText('/doctor')).toBeInTheDocument()
    expect(screen.queryByTestId('slash-hint')).toBeNull()
    await userEvent.type(box(), 'compact{Enter}')
    await waitFor(() => expect(sentControls(client)).toHaveLength(1))
    expect(sentControls(client)[0]).toMatchObject({ action: 'type_command', command: 'compact' })
  })
  it('a skill with a typed argument goes out as an ordinary message', async () => {
    const client = composer()
    await wait()
    await userEvent.type(box(), '/release-notes v2{Enter}')
    await waitFor(() => expect(client.sent.some((f) => f.type === 'message')).toBe(true))
    expect((client.sent.find((f) => f.type === 'message') as Record<string, unknown>).text).toBe('/release-notes v2')
  })
  it('plain text is unaffected', async () => {
    const client = composer()
    await wait()
    await userEvent.type(box(), 'hello{Enter}')
    await waitFor(() => expect(client.sent.some((f) => f.type === 'message')).toBe(true))
    expect(screen.queryByRole('listbox')).toBeNull()
  })
})

describe('filter', () => {
  it('ranks prefix matches first', () => {
    const cmds = [
      { name: 'x-review', description: 'a', source: 'user', route: 'message' },
      { name: 'review', description: 'b', source: 'user', route: 'message' },
    ] as never
    expect((filterCommands(cmds, '/rev') as { name: string }[]).map((c) => c.name)).toEqual(['review', 'x-review'])
  })
})

vi.setConfig({ testTimeout: 15000 })

// The weekly figure is the newest reading of any session on the Mac, with the time it was taken (`as_of`). An old one says so.
describe('how old the weekly reading is', () => {
  const NOW = Date.parse('2026-11-12T18:00:00.000Z')
  const st = (ageMin: number | undefined) =>
    ({
      rate_limits: [
        {
          kind: 'seven_day',
          percent: 35,
          ...(ageMin === undefined ? {} : { as_of: new Date(NOW - ageMin * 60_000).toISOString() }),
        },
      ],
    }) as SessionStateT
  it('at 0 minutes nothing is said; at 3 "as of 3 min ago"; at 20 that, dimmed', () => {
    expect(usageAge(st(0), 'seven_day', NOW)).toEqual({ dim: false })
    expect(usageAge(st(3), 'seven_day', NOW)).toEqual({ words: 'as of 3 min ago', dim: false })
    expect(usageAge(st(20), 'seven_day', NOW)).toEqual({ words: 'as of 20 min ago', dim: true })
  })
  it('the edges: two minutes is fresh, fifteen is not yet dim; hours and days read as such', () => {
    expect(USAGE_AGE_AFTER_MS).toBe(120_000)
    expect(USAGE_DIM_AFTER_MS).toBe(900_000)
    expect(usageAge(st(2), 'seven_day', NOW)).toEqual({ dim: false })
    expect(usageAge(st(15), 'seven_day', NOW)).toEqual({ words: 'as of 15 min ago', dim: false })
    expect(usageAge(st(185), 'seven_day', NOW)).toEqual({ words: 'as of 3 h ago', dim: true })
    expect(usageAge(st(3 * 1440), 'seven_day', NOW)).toEqual({ words: 'as of 3 d ago', dim: true })
  })
  it('no as_of (an older Mac), a junk one, or one ahead of this clock: nothing said, nothing dimmed', () => {
    expect(usageAge(st(undefined), 'seven_day', NOW)).toEqual({ dim: false })
    expect(usageAge(undefined, 'seven_day', NOW)).toEqual({ dim: false })
    expect(usageAge(st(-5), 'seven_day', NOW)).toEqual({ dim: false })
    const junk = { rate_limits: [{ kind: 'seven_day', percent: 1, as_of: 'soon' }] } as SessionStateT
    expect(usageAge(junk, 'seven_day', NOW)).toEqual({ dim: false })
  })

  it('the panel says it beside the weekly figure, and dims the meter past 15 minutes', async () => {
    const client = mount()
    const asOf = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
    const week = (min: number) => ({ kind: 'seven_day', percent: 35, resets_at: asOf(-3 * 1440), as_of: asOf(min) })
    client.session.patch({ rate_limits: [week(0)] })
    await waitFor(() => expect(screen.getByTestId('meter-week')).toHaveTextContent('35% used'))
    expect(screen.getByTestId('meter-week').textContent).not.toMatch(/as of/)
    expect(screen.getByTestId('meter-week').getAttribute('data-stale')).toBeNull()
    client.session.patch({ rate_limits: [week(3)] })
    await waitFor(() => expect(screen.getByTestId('meter-week')).toHaveTextContent('35% used, as of 3 min ago'))
    expect(screen.getByTestId('meter-week').getAttribute('data-stale')).toBeNull()
    // the screen reader hears it too
    expect(within(screen.getByTestId('meter-week')).getByRole('progressbar').getAttribute('aria-valuetext')).toBe(
      '35% used, as of 3 min ago',
    )
    client.session.patch({ rate_limits: [week(20)] })
    await waitFor(() => expect(screen.getByTestId('meter-week')).toHaveTextContent('as of 20 min ago'))
    expect(screen.getByTestId('meter-week').getAttribute('data-stale')).toBe('true')
  })

  it('reopens suggestions for a freshly typed slash after Escape', async () => {
    mount({}, () => <Composer threadId="general" />)
    const box = screen.getByLabelText('Message')
    await userEvent.type(box, '/')
    await screen.findByRole('listbox')
    await userEvent.keyboard('{Escape}{Backspace}')
    expect(box).toHaveValue('')
    await userEvent.type(box, '/')
    expect(screen.queryByRole('listbox')).not.toBeNull()
  })

  it('shows the final compact result after a transport acknowledgement timeout', async () => {
    const { RequestTimeoutError } = await import('../../src/lib/client.ts')
    const send = vi.fn().mockRejectedValue(new RequestTimeoutError('internal', 'Talos did not answer. Try again.'))
    const client = mount({}, (c) => {
      c.sendOwnerFrame = send
      return <SessionPanel threadId="general" />
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Compact' }))
    const line = screen.getByTestId('session-outcome')
    expect(line.querySelector('[data-kind="error"]')).toBeTruthy()
    await act(async () =>
      client.emit('session.control.result', {
        control_id: send.mock.calls[0]![0].control_id,
        ok: true,
        text: 'Compacted.',
        at: new Date().toISOString(),
      }),
    )
    expect(line.textContent).toBe('Compacted.')
  })
})

it('submits a highlighted compact once while Enter is held', async () => {
  const { fireEvent } = await import('@testing-library/react')
  const client = mount({}, () => <Composer threadId="general" />)
  client.session.mute(true)
  const send = vi.spyOn(client, 'sendOwnerFrame')
  const box = screen.getByLabelText('Message')
  await userEvent.type(box, '/compa')
  await screen.findByText('/compact')
  fireEvent.keyDown(box, { key: 'Enter' })
  fireEvent.keyDown(box, { key: 'Enter', repeat: true })
  await Promise.all(send.mock.results.map((r) => r.value))
  const frames = sentControls(client)
  for (const f of frames)
    client.emit('session.control.result', {
      control_id: f.control_id as string,
      ok: true,
      text: 'Compacted.',
      at: new Date().toISOString(),
    })
  expect(frames.map((f) => f.action)).toEqual(['compact'])
})

it('keeps a keyboard selection when inventory shrinks under the open picker', async () => {
  const client = mount({}, () => <Composer threadId="general" />)
  await userEvent.type(screen.getByLabelText('Message'), '/comp')
  await screen.findByText('/autocompact')
  await userEvent.keyboard('{ArrowDown}')
  const inv = client.session.inventory()!
  client.session.setInventory({ ...inv, commands: inv.commands.filter((c) => c.name === 'compact') })
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1))
  await userEvent.keyboard('{Enter}')
  await waitFor(() => expect(sentControls(client).map((f) => f.action)).toEqual(['compact']))
})

it('labels SDK Main compact as the direct control that Enter sends', async () => {
  const client = mount({}, () => <Composer threadId="general" />)
  const box = screen.getByLabelText('Message')
  await userEvent.type(box, '/compa')
  await screen.findByText('/compact')
  const { act } = await import('@testing-library/react')
  await act(async () =>
    client.emit('session.state', {
      state: {
        scope: 'main',
        session_id: 'sdk-main',
        source: 'hooks',
        busy: false,
        capabilities: ['compact'],
        rate_limits: [],
        surfaces: [],
        at: new Date().toISOString(),
      },
    }),
  )
  const row = screen.getByText('/compact').closest('[role=option]')!
  const shown = row.textContent
  await userEvent.keyboard('{Enter}')
  await waitFor(() => expect(sentControls(client)[0]).toMatchObject({ action: 'compact' }))
  expect(shown).toContain('Runs here')
})

it('checks only the exact current model when its alias is also offered', async () => {
  const client = mount()
  await screen.findByTestId('session-controls')
  client.store.setState((s) => ({
    config: { ...s.config!, session_models: ['opus', 'claude-opus-5-5'] },
  }))
  await userEvent.click(screen.getByRole('button', { name: /^Model/ }))
  const group = screen.getByRole('radiogroup', { name: 'Model' })
  const checked = within(group).getAllByRole('radio', { checked: true })
  expect(checked.map((row) => row.textContent)).toEqual(['Claude-opus-5-5Current'])
})

// #1541: a late answer to an older control must not overwrite what a newer control of the same row shows.
describe('late results after an acknowledgement timeout (#1541)', () => {
  const AGENT = 'a00f4f30ac1399f7f'
  const result = (client: ReturnType<typeof setup>, id: unknown, ok: boolean, text: string) =>
    client.emit('session.control.result', {
      control_id: id as string,
      ok,
      ...(ok ? {} : { code: 'internal' as const }),
      text,
      at: new Date().toISOString(),
    })
  const frames: Array<{ control_id: string }> = []
  const boot = async (send: (f: never) => Promise<void>) => {
    frames.length = 0
    const client = setup({ agents: 'demo' })
    client.sendOwnerFrame = (async (f: { control_id: string }) => {
      frames.push(f)
      return (send as (f: unknown) => Promise<void>)(f)
    }) as never
    const ctl = createSessionController(client)
    ctl.start()
    await wait()
    return { client, ctl }
  }

  it('R1-1: a first Stop whose ack timed out cannot overwrite a second Stop that answered', async () => {
    let n = 0
    const { client, ctl } = await boot(async () => {
      if (n++ === 0) throw new RequestTimeoutError('internal', 'Talos did not answer. Try again.')
    })
    const first = await ctl.stopAgent('general', AGENT)
    expect(first.kind).toBe('error')
    const second = ctl.stopAgent('general', AGENT)
    await wait()
    const sentIds = frames.map((f) => f.control_id)
    expect(sentIds).toHaveLength(2)
    result(client, sentIds[1], true, 'Stopped.')
    expect((await second).text).toBe('Stopped.')
    result(client, sentIds[0], false, 'Could not stop it.')
    expect(ctl.store.getState().agentOutcomes[AGENT]?.text).toBe('Stopped.')
  })

  it('R1-2: after a timeout, a newer action, then a late result: the late result is ignored', async () => {
    const { client, ctl } = await boot(async () => {
      throw new RequestTimeoutError('internal', 'Talos did not answer. Try again.')
    })
    await ctl.compact('general')
    const firstId = frames[0]!.control_id
    const newer = await ctl.command('general', 'model', 'unlisted')
    result(client, firstId, true, 'Compacted.')
    expect(ctl.store.getState().last?.text).toBe(newer.text)
  })

  it('R1-2: a result for an unknown id is ignored', async () => {
    const { client, ctl } = await boot(async () => {})
    result(client, 'unknown-id', true, 'Hello.')
    expect(ctl.store.getState().last).toBeUndefined()
    expect(Object.keys(ctl.store.getState().agentOutcomes)).toHaveLength(0)
  })

  it('R1-2: an ack timeout with no result ends as an error with nothing pending', async () => {
    const { ctl } = await boot(async () => {
      throw new RequestTimeoutError('internal', 'Talos did not answer. Try again.')
    })
    const o = await ctl.compact('general')
    expect(o.kind).toBe('error')
    expect(Object.keys(ctl.store.getState().pending)).toHaveLength(0)
    expect(ctl.store.getState().last?.kind).toBe('error')
  })

  it('R1-2: a duplicate late result is applied once', async () => {
    const { client, ctl } = await boot(async () => {
      throw new RequestTimeoutError('internal', 'Talos did not answer. Try again.')
    })
    await ctl.compact('general')
    const id = frames[0]!.control_id
    result(client, id, true, 'Compacted.')
    expect(ctl.store.getState().last?.text).toBe('Compacted.')
    ctl.store.setState({ last: undefined })
    result(client, id, true, 'Compacted.')
    expect(ctl.store.getState().last).toBeUndefined()
  })

  it('a dismissed agent row does not come back when the timed-out Stop answers late', async () => {
    const { client, ctl } = await boot(async () => {
      throw new RequestTimeoutError('internal', 'Talos did not answer. Try again.')
    })
    await ctl.stopAgent('general', AGENT)
    ctl.dismissAgentOutcome(AGENT)
    result(client, frames[0]!.control_id, false, 'Could not stop it.')
    expect(ctl.store.getState().agentOutcomes[AGENT]).toBeUndefined()
  })

  it('R1-3: a dropped socket after the send is ambiguous too: a replayed result is applied', async () => {
    const { client, ctl } = await boot(async () => {
      throw new NoAnswerError('internal', 'Connection lost')
    })
    await ctl.compact('general')
    const id = frames[0]!.control_id
    result(client, id, true, 'Compacted.')
    expect(ctl.store.getState().last?.text).toBe('Compacted.')
  })
})
