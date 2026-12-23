// CC-C3: the session store, sheet panel, header chip and composer `/` picker, against the scripted fake session.
import { SessionControlFrame, type SessionStateT } from '@talos-app/protocol'
import { agentRowSample, agentsSnapshotSample } from '@talos-app/testkit'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { isModOnline, MOD_FRESH_MS } from '../../src/features/session/logic.ts'
import { SessionPanel } from '../../src/features/session/SessionPanel.tsx'
import { createSessionController } from '../../src/features/session/store.ts'
import { DROPPED_MAYBE_CHANGED } from '../../src/features/threads/manage/useThreadPatch.ts'
import { ClientProvider, NoAnswerError, RequestTimeoutError } from '../../src/lib/client.ts'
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
})

describe('a control the connection stopped says so in the one sentence (settings/offline.ts rule)', () => {
  // The fake's send is replaced before the panel is built, so the controller sends through the refusing one.
  const refusing = (err: Error) => (client: ReturnType<typeof setup>) => {
    client.sendOwnerFrame = vi.fn().mockRejectedValue(err) as never
    return <SessionPanel threadId="general" />
  }
  it('its answer lost to a dropped connection: "may not have changed", not "Connection lost"', async () => {
    mount({}, refusing(new NoAnswerError('internal', 'Connection lost')))
    await userEvent.click(await screen.findByRole('button', { name: 'Make room' }))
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
  it('offers idle Make room and a turn-bound Stop for SDK Main without the mod', async () => {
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
    await userEvent.click(await screen.findByRole('button', { name: 'Make room' }))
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
      const settled = () => screen.findByRole('button', { name: 'Make room' })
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
    await userEvent.click(screen.getByRole('button', { name: 'Make room' }))
    const line = await screen.findByText(text)
    expect(line).toHaveAttribute('data-kind', 'error')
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

describe('composer / picker', () => {
  const composer = (opts: FakeClientOptions = {}) => mount(opts, () => <Composer threadId="general" />)
  const box = () => screen.getByLabelText('Message')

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
  it('a skill with a typed argument goes out as an ordinary message', async () => {
    const client = composer()
    await wait()
    await userEvent.type(box(), '/release-notes v2{Enter}')
    await waitFor(() => expect(client.sent.some((f) => f.type === 'message')).toBe(true))
    expect((client.sent.find((f) => f.type === 'message') as Record<string, unknown>).text).toBe('/release-notes v2')
  })
})

vi.setConfig({ testTimeout: 15000 })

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
