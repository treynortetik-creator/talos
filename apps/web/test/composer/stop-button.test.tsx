// #1544: while the session answering a thread is working, the message box's Send turns into Stop, and Esc in the box stops.
// SDK Main reports itself as source 'hooks' (the mod is not loaded), a tmux Main as source 'mod'; a thread with its own
// session is stopped through ITS state, never Main's. Stop is offered only when the stop would be sent.
import {
  AgentConfig,
  type AgentConfigT,
  type MessageT,
  type SessionStateT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStop } from '../../src/features/composer/useComposerStop.ts'
import { SessionPanel } from '../../src/features/session/SessionPanel.tsx'
import { getSessionController } from '../../src/features/session/store.ts'
import { useThreadState, useWorkingStop } from '../../src/features/threads/WorkingRow.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { fakeInventory } from '../../src/lib/fakeSession.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const trip: ThreadT = {
  id: 'trip',
  name: 'Trip',
  kind: 'fixed',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session: 'dedicated',
}

const base = () => ({ rate_limits: [], surfaces: [], at: new Date().toISOString() })
/** SDK Main: hooks source, the stop capability, a turn id and the thread the turn answers, only while it works. */
const sdkMain = (over: Partial<SessionStateT> = {}): SessionStateT => ({
  session_id: 'main-1',
  scope: 'main',
  source: 'hooks',
  capabilities: ['stop'],
  busy: true,
  turn_id: 'main-turn',
  turn_thread_id: 'general',
  ...base(),
  ...over,
})
const tmuxMain = (over: Partial<SessionStateT> = {}): SessionStateT => ({
  session_id: 'main-1',
  source: 'mod',
  capabilities: ['stop'],
  busy: true,
  turn_id: 'tmux-turn',
  ...base(),
  ...over,
})
const worker = (over: Partial<SessionStateT> = {}): SessionStateT => ({
  session_id: 'w-1',
  scope: { thread_id: 'trip' },
  source: 'hooks',
  capabilities: ['stop'],
  busy: true,
  turn_id: 'worker-turn',
  ...base(),
  ...over,
})

const Probe = ({ id }: { id: string }) => <output data-testid={`state-${id}`}>{useThreadState(id) ?? 'none'}</output>

function boot(threadId: string) {
  const client = setup({ mod: 'absent' })
  const cur = client.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip], dedicated: { enabled: true } })
  const presence = client.store.getState().presence
  client.store.setState({
    config: next,
    threads: next.threads,
    presence: { ...presence, features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE] },
  })
  getSessionController(client).start()
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <Composer threadId={threadId} />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return client
}
/** The owner's newest message in a thread, not answered yet: the turn Main is busy on belongs to this thread. */
const ask = (c: FakeClient, thread: string, at = new Date().toISOString()) =>
  act(async () => {
    const m = {
      id: `m_${thread}`,
      thread_id: thread,
      author: 'owner',
      kind: 'text',
      text: 'hello',
      format: 'plain',
      attachments: [],
      via: 'app',
      seq: 1,
      created_at: at,
    } as unknown as MessageT
    c.store.setState((st) => ({ ...st, messages: { ...st.messages, [thread]: [m] } }))
  })
const emit = (c: FakeClient, ...states: SessionStateT[]) =>
  act(async () => {
    for (const state of states) c.emit('session.state', { state })
  })
const stops = (c: FakeClient) => c.sent.filter((f) => f.type === 'session.control')
const stopBtn = () => screen.queryByRole('button', { name: 'Stop' })
const sendBtn = () => screen.queryByRole('button', { name: 'Send' })

describe('Stop in the message box (#1544)', () => {
  it('a busy SDK Main turns Send into Stop, and a click stops Main’s turn', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, sdkMain())
    expect(sendBtn()).toBeNull()
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(stops(c)).toHaveLength(1))
    expect(stops(c)[0]).toMatchObject({ action: 'stop', turn_id: 'main-turn', thread_id: 'general' })
  })

  it('Esc in the box stops the same turn', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, sdkMain())
    await screen.findByRole('button', { name: 'Stop' })
    screen.getByRole('textbox', { name: 'Message' }).focus()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(stops(c)).toHaveLength(1))
    expect(stops(c)[0]).toMatchObject({ action: 'stop', turn_id: 'main-turn' })
  })

  it('an idle session shows Send, and Esc sends nothing', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, sdkMain({ busy: false, turn_id: undefined, capabilities: ['compact'] }))
    expect(stopBtn()).toBeNull()
    expect(sendBtn()).not.toBeNull()
    screen.getByRole('textbox', { name: 'Message' }).focus()
    await userEvent.keyboard('{Escape}')
    expect(stops(c)).toHaveLength(0)
  })

  it('offers no Stop that would be refused: no turn id, or no stop capability', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, sdkMain({ turn_id: undefined }))
    expect(stopBtn()).toBeNull()
    await emit(c, sdkMain({ capabilities: ['compact'] }))
    expect(stopBtn()).toBeNull()
    expect(sendBtn()).not.toBeNull()
  })

  it('when the turn ends Send is back, and what was typed is still in the box', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, sdkMain())
    await screen.findByRole('button', { name: 'Stop' })
    await emit(c, sdkMain({ busy: false, turn_id: undefined, capabilities: ['compact'] }))
    expect(stopBtn()).toBeNull()
    expect(sendBtn()).not.toBeNull()
  })

  it('keeps Send while there are words to send (a phone has no Enter), and Esc still stops', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, sdkMain())
    await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'one more thing')
    expect(stopBtn()).toBeNull()
    expect(sendBtn()).not.toBeNull()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(stops(c)).toHaveLength(1))
    expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).value).toBe('one more thing')
  })

  it('a tmux Main (the mod) gets the same Stop', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, tmuxMain())
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(stops(c)).toHaveLength(1))
    expect(stops(c)[0]).toMatchObject({ action: 'stop', turn_id: 'tmux-turn' })
  })

  it('a thread with its own session stops the worker’s turn, not Main’s', async () => {
    const c = boot('trip')
    await emit(c, sdkMain(), worker())
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(stops(c)).toHaveLength(1))
    expect(stops(c)[0]).toMatchObject({ action: 'stop', turn_id: 'worker-turn', thread_id: 'trip' })
  })

  it('a worker thread shows Send while only Main is busy', async () => {
    const c = boot('trip')
    await emit(c, sdkMain(), worker({ busy: false, turn_id: undefined }))
    expect(stopBtn()).toBeNull()
    expect(sendBtn()).not.toBeNull()
  })

  it('a thread Main is not working on shows Send, and Esc sends nothing (Main is busy on another thread)', async () => {
    const c = boot('side')
    await ask(c, 'general')
    await emit(c, sdkMain())
    expect(stopBtn()).toBeNull()
    expect(sendBtn()).not.toBeNull()
    screen.getByRole('textbox', { name: 'Message' }).focus()
    await userEvent.keyboard('{Escape}')
    expect(stops(c)).toHaveLength(0)
  })

  it('SDK Main busy on the thread the owner just wrote in offers Stop with no working status published', async () => {
    const c = boot('general')
    await ask(c, 'general')
    expect(c.store.getState().statuses.general).toBeUndefined()
    await emit(c, sdkMain())
    expect(await screen.findByRole('button', { name: 'Stop' })).toBeTruthy()
  })

  it('a double tap sends the message and nothing more: the button is not Stop under the finger', async () => {
    const c = boot('general')
    await ask(c, 'general')
    const send = vi.spyOn(c, 'sendMessage').mockResolvedValue({ clientMsgId: 'x', state: 'sent' })
    await emit(c, sdkMain())
    await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'hello again')
    const button = screen.getByRole('button', { name: 'Send' })
    await userEvent.click(button)
    await userEvent.click(screen.getByRole('button', { name: /^(Send|Stop)$/ }))
    expect(send).toHaveBeenCalledTimes(1)
    expect(stops(c)).toHaveLength(0)
  })

  it('a modified Esc and a held Esc never stop', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, sdkMain())
    const box = screen.getByRole('textbox', { name: 'Message' })
    box.focus()
    await userEvent.keyboard('{Shift>}{Escape}{/Shift}')
    await userEvent.keyboard('{Control>}{Escape}{/Control}')
    fireEvent.keyDown(box, { key: 'Escape', repeat: true })
    expect(stops(c)).toHaveLength(0)
  })

  it('Esc during an input-method composition never stops', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, sdkMain())
    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.keyDown(box, { key: 'Escape', isComposing: true })
    fireEvent.keyDown(box, { key: 'Escape', keyCode: 229 })
    expect(stops(c)).toHaveLength(0)
  })

  it('Esc with the slash picker open closes the picker and sends no stop', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, sdkMain())
    await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), '/comp')
    expect(screen.getByRole('listbox', { name: 'Commands' })).toBeTruthy()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull()
    expect(stops(c)).toHaveLength(0)
  })

  it('R2-1: an old unanswered message in another thread does not make it Main\u2019s thread (no turn thread from an older bridge)', async () => {
    const c = boot('side')
    await ask(c, 'side', '2026-10-01T00:00:00.000Z')
    await ask(c, 'general', '2026-10-28T15:00:00.000Z')
    await emit(c, sdkMain())
    expect(stopBtn()).toBeNull()
    screen.getByRole('textbox', { name: 'Message' }).focus()
    await userEvent.keyboard('{Escape}')
    expect(stops(c)).toHaveLength(0)
  })

  it('the owner wrote in both threads: Stop only in the thread the bridge says the turn answers', async () => {
    const seen: Record<string, boolean> = {}
    for (const thread of ['general', 'side']) {
      const c = boot(thread)
      await ask(c, 'side', '2026-10-01T00:00:00.000Z')
      await ask(c, 'general', '2026-10-28T15:00:00.000Z')
      await emit(c, sdkMain({ turn_thread_id: 'side' }))
      seen[thread] = stopBtn() !== null
      cleanup()
    }
    expect(seen).toEqual({ general: false, side: true })
  })

  it('tmux Main (no turn thread is ever named): Stop only in the thread holding the newest owner message', async () => {
    const seen: Record<string, boolean> = {}
    for (const thread of ['general', 'side']) {
      const c = boot(thread)
      await ask(c, 'side', '2026-10-01T00:00:00.000Z')
      await ask(c, 'general', '2026-10-28T15:00:00.000Z')
      await emit(c, tmuxMain())
      seen[thread] = stopBtn() !== null
      cleanup()
    }
    expect(seen).toEqual({ general: true, side: false })
  })

  it('R4-2: an old unanswered owner note in one thread does not claim a tmux turn when the newest owner message was answered elsewhere', async () => {
    const seen: Record<string, boolean> = {}
    for (const thread of ['general', 'side']) {
      const c = boot(thread)
      await ask(c, 'general', '2026-10-01T00:00:00.000Z') // old, never answered
      await ask(c, 'side', '2026-10-28T15:00:00.000Z') // newer, then answered by the agent below
      await act(async () => {
        const agent = {
          id: 'm_agent',
          thread_id: 'side',
          author: 'agent',
          kind: 'text',
          text: 'done',
          format: 'plain',
          attachments: [],
          via: 'app',
          seq: 2,
          created_at: '2026-10-28T15:01:00.000Z',
        } as unknown as MessageT
        c.store.setState((st) => ({ ...st, messages: { ...st.messages, side: [...(st.messages.side ?? []), agent] } }))
      })
      await emit(c, tmuxMain())
      seen[thread] = stopBtn() !== null
      cleanup()
    }
    expect(seen).toEqual({ general: false, side: false })
  })

  it('R3-2: SDK Main busy with no turn thread (a card, schedule or hook wake, or before read_inbound): no Stop anywhere, Esc sends nothing', async () => {
    for (const thread of ['general', 'side']) {
      const c = boot(thread)
      // the repro: the last row in general is the agent's, side ends with an owner note from long ago
      await ask(c, 'side', '2026-10-01T00:00:00.000Z')
      await act(async () => {
        c.store.setState((st) => ({
          ...st,
          messages: {
            ...st.messages,
            general: [{ ...(st.messages.side?.[0] as MessageT), id: 'm_agent', thread_id: 'general', author: 'agent' }],
          },
        }))
      })
      await emit(c, sdkMain({ turn_thread_id: undefined }))
      expect(stopBtn(), thread).toBeNull()
      expect(sendBtn(), thread).not.toBeNull()
      screen.getByRole('textbox', { name: 'Message' }).focus()
      await userEvent.keyboard('{Escape}')
      expect(stops(c), thread).toHaveLength(0)
      cleanup()
    }
  })

  it('R4-1: a live mod sharing SDK Main (merged state: source mod, scope main) with no turn thread: no Stop in side, Esc sends nothing', async () => {
    const c = boot('side')
    await ask(c, 'side', '2026-10-01T00:00:00.000Z')
    await emit(c, tmuxMain({ scope: 'main' }))
    expect(stopBtn()).toBeNull()
    expect(sendBtn()).not.toBeNull()
    screen.getByRole('textbox', { name: 'Message' }).focus()
    await userEvent.keyboard('{Escape}')
    expect(stops(c)).toHaveLength(0)
  })

  it('R3-2: ... and neither thread reads as working (bar, line, pill, header)', async () => {
    const c = boot('general')
    await ask(c, 'side', '2026-10-01T00:00:00.000Z')
    await ask(c, 'general', '2026-10-28T15:00:00.000Z')
    render(
      <ClientProvider client={c}>
        <Probe id="side" />
        <Probe id="general" />
      </ClientProvider>,
    )
    await emit(c, sdkMain({ turn_thread_id: undefined }))
    expect(screen.getByTestId('state-general').textContent).not.toBe('working')
    expect(screen.getByTestId('state-side').textContent).not.toBe('working')
  })

  it('R2-2: a thread Main is not answering is not working (bar, line, pill and header read this)', async () => {
    const c = boot('general')
    await ask(c, 'side', '2026-10-01T00:00:00.000Z')
    await ask(c, 'general', '2026-10-28T15:00:00.000Z')
    render(
      <ClientProvider client={c}>
        <Probe id="side" />
        <Probe id="general" />
      </ClientProvider>,
    )
    await emit(c, sdkMain({ turn_thread_id: 'general' }))
    expect(screen.getByTestId('state-general').textContent).toBe('working')
    expect(screen.getByTestId('state-side').textContent).not.toBe('working')
  })
})

/** What each thread's two Stop buttons read as in flight, as of the last render. */
const seen: Record<string, { composer: boolean; line: boolean }> = {}
const Busy = ({ id }: { id: string }) => {
  seen[id] = { composer: useComposerStop(id).busy, line: useWorkingStop(id).busy }
  return null
}

// #1648: a control waiting on the Mac (a slow /compact) is not a Stop, and another session's Stop is not this one's
describe('a pending session control and Stop (#1648)', () => {
  /** The Mac never answers: every control stays in flight. */
  function hold(c: FakeClient) {
    const sent: Record<string, unknown>[] = []
    c.sendOwnerFrame = async (f: Record<string, unknown>) => {
      sent.push(f)
    }
    return sent
  }
  async function start() {
    const c = boot('trip')
    const sent = hold(c)
    render(
      <ClientProvider client={c}>
        <Busy id="trip" />
        <Busy id="general" />
        <Busy id="side" />
      </ClientProvider>,
    )
    await emit(c, tmuxMain({ capabilities: ['stop', 'compact', 'inventory'] }), worker())
    await act(async () => c.emit('session.inventory', { inventory: fakeInventory(new Date().toISOString()) }))
    return { c, sent, ctl: getSessionController(c) }
  }

  it('a long /compact on Main disables no Stop, and Stop in a worker thread is still sent', async () => {
    const { sent, ctl } = await start()
    await act(async () => {
      void ctl.compact('general')
    })
    expect(sent.map((f) => f.action)).toEqual(['compact'])
    const idle = { composer: false, line: false }
    expect(seen).toEqual({ trip: idle, general: idle, side: idle })
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(sent.map((f) => f.action)).toEqual(['compact', 'stop'])
  })

  it('a worker’s Stop in flight disables that worker’s Stop only', async () => {
    const { ctl } = await start()
    await act(async () => {
      void ctl.stopTurn('trip')
    })
    expect(seen.trip).toEqual({ composer: true, line: true })
    expect(seen.general).toEqual({ composer: false, line: false })
  })

  it('Main’s Stop in flight disables it in every thread Main answers, not in a worker thread', async () => {
    const { ctl } = await start()
    await act(async () => {
      void ctl.stopTurn('general')
    })
    expect(seen.general).toEqual({ composer: true, line: true })
    expect(seen.side).toEqual({ composer: true, line: true })
    expect(seen.trip).toEqual({ composer: false, line: false })
  })

  it('the Session panel’s Stop is not disabled by a pending compact, only by its own Stop', async () => {
    const { c, sent, ctl } = await start()
    cleanup()
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={c}>
          <MemoryRouter>
            <SessionPanel threadId="trip" inline />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    await act(async () => {
      void ctl.compact('general')
    })
    const button = () => screen.getByRole('button', { name: 'Stop' }) as HTMLButtonElement
    expect(button().disabled).toBe(false)
    await userEvent.click(button())
    expect(sent.map((f) => f.action)).toEqual(['compact', 'stop'])
    expect(button().disabled).toBe(true)
  })
})
