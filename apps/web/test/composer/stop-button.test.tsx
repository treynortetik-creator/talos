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
import { getSessionController } from '../../src/features/session/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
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
  it('in a thread with its own session, stops that session’s turn, not Main’s', async () => {
    const c = boot('trip')
    await emit(c, sdkMain(), sdkMain({ session_id: 'w-1', scope: { thread_id: 'trip' }, turn_id: 'worker-turn' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(stops(c)).toHaveLength(1))
    expect(stops(c)[0]).toMatchObject({ action: 'stop', turn_id: 'worker-turn', thread_id: 'trip' })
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

  it('Esc during an input-method composition never stops', async () => {
    const c = boot('general')
    await ask(c, 'general')
    await emit(c, sdkMain())
    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.keyDown(box, { key: 'Escape', isComposing: true })
    fireEvent.keyDown(box, { key: 'Escape', keyCode: 229 })
    expect(stops(c)).toHaveLength(0)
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
})
