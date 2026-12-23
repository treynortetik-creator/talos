// A thread whose own session stopped at the usage limit says so in one full line above the message box, with Details.
import {
  AgentConfig,
  type AgentConfigT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  type WorkerStatusItemT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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

function open(autoContinue = true): FakeClient {
  const client = setup()
  const cur = client.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({
    ...cur,
    threads: [...cur.threads, trip],
    dedicated: { enabled: true },
    auto_continue_at_limit: autoContinue,
  })
  const presence = client.store.getState().presence
  client.store.setState({
    config: next,
    threads: next.threads,
    presence: { ...presence, features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE] },
  })
  renderWith(<ThreadScreen />, client, '/t/trip', '/t/:thread')
  return client
}
const emit = (client: FakeClient, item: Partial<WorkerStatusItemT>) => {
  const status: WorkersStatusT = {
    supported: true,
    supervisor_online: true,
    threads: [{ thread_id: 'trip', state: 'live', ...item }],
    governor: { state: 'ok' },
    at: new Date().toISOString(),
  }
  return act(async () => client.emit('workers.status', { status }))
}
const atLimit = (): Partial<WorkerStatusItemT> => ({
  needs_you: {
    kind: 'usage limit',
    since: new Date(Date.now() - 60_000).toISOString(),
    resets_at: new Date(Date.now() + 3_600_000).toISOString(),
    step: 'press Esc in its pane at the Mac',
  },
})

describe('the usage-limit line in the thread', () => {
  it('stands above the message box, uncut, and Details opens the whole story', async () => {
    const client = open()
    await emit(client, atLimit())
    const line = screen.getByTestId('usage-limit-line')
    const text = within(line).getByText(/^Usage limit reached\. It resets (at|on) .+ [AP]M\.$/)
    expect(text.className).not.toMatch(/truncate|line-clamp|sr-only/)
    expect(screen.getByTestId('composer').compareDocumentPosition(line) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    fireEvent.click(within(line).getByRole('button', { name: 'Details' }))
    const sheet = await screen.findByTestId('session-sheet')
    expect(sheet.textContent).toContain('To go on: press Esc in its pane at the Mac')
  })

  it('goes when the limit does, and never shows for another wait', async () => {
    const client = open()
    await emit(client, atLimit())
    expect(screen.queryByTestId('usage-limit-line')).not.toBeNull()
    await emit(client, { needs_you: { kind: 'sign in', since: new Date().toISOString() } })
    expect(screen.queryByTestId('usage-limit-line')).toBeNull()
  })
})
