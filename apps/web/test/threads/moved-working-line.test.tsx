// #1660: Main answered while a long command it had moved to the background still runs. The bridge then says busy under a turn id
// `moved:<epoch>` with the thread the finished turn answered; the line says "Still working on it", Stop is offered, the panel does not
// say Idle, and Stop sends that id back as it would a turn's.
import type { MessageT, SessionStateT } from '@talos-app/protocol'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { STILL_WORKING_TEXT } from '../../src/features/session/movedTurn.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const EPOCH = '0b6f6a5e-5d0a-4b53-9d5e-3f1d2c7a9e11'
const state = (over: Partial<SessionStateT> = {}): SessionStateT => ({
  session_id: 'main-1',
  scope: 'main',
  source: 'hooks',
  capabilities: ['stop'],
  busy: true,
  turn_id: `moved:${EPOCH}`,
  turn_thread_id: 'general',
  rate_limits: [],
  surfaces: [],
  at: new Date().toISOString(),
  ...over,
})
const answered = (c: FakeClient) =>
  c.store.setState((s) => ({
    ...s,
    messages: {
      ...s.messages,
      general: [
        {
          id: 'm1',
          thread_id: 'general',
          author: 'owner',
          kind: 'text',
          text: 'run it',
          format: 'plain',
          attachments: [],
          via: 'app',
          seq: 1,
          created_at: new Date().toISOString(),
        },
        {
          id: 'm2',
          thread_id: 'general',
          author: 'agent',
          kind: 'text',
          text: 'Started it, it is running.',
          format: 'plain',
          attachments: [],
          via: 'app',
          seq: 2,
          created_at: new Date().toISOString(),
        },
      ] as MessageT[],
    },
  }))
const emit = (c: FakeClient, st: SessionStateT) => act(() => c.emit('session.state', { state: st }))
const open = (c: FakeClient, id = 'general') => renderWith(<ThreadScreen />, c, `/t/${id}`, '/t/:thread')

describe('Main idle, a moved command runs', () => {
  it('the thread it answered shows the working line with Stop and the words for this state, not the agent’s name', async () => {
    const c = setup({ mod: 'absent' })
    answered(c)
    open(c)
    emit(c, state())
    const line = await screen.findByTestId('stop-line')
    expect(line.textContent).toContain(STILL_WORKING_TEXT)
    expect(line.textContent).not.toContain('is working…')
    await userEvent.click(within(line).getByRole('button', { name: 'Stop your agent' }))
    await waitFor(() => expect(c.sent.filter((f) => f.type === 'session.control')).toHaveLength(1))
    expect(c.sent.find((f) => f.type === 'session.control')).toMatchObject({
      action: 'stop',
      turn_id: `moved:${EPOCH}`,
    })
  })

  it('another thread than the one last answered shows no line', async () => {
    const c = setup({ mod: 'absent' })
    answered(c)
    open(c, 'side')
    emit(c, state())
    await new Promise((r) => setTimeout(r, 50)) // timing-ok: a negative check, the line would be there by now
    expect(screen.queryByTestId('stop-line')).toBeNull()
  })
})
