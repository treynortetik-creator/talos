// The context chip (top right, and the phone header's ring) and the Session panel show the context of the session that
// answers the open thread: a thread with its own session shows THAT worker's, never main's. Weekly usage is account-wide
// and stays main's everywhere. A worker that is parked or not started shows its last known value dimmed, or "not running".
import {
  AgentConfig,
  type AgentConfigT,
  type SessionStateT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionDock } from '../../src/features/session/SessionDock.tsx'
import { SessionPanel } from '../../src/features/session/SessionPanel.tsx'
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
const plain: ThreadT = { ...trip, id: 'plain', name: 'Plain', order: 3 }
delete (plain as { session?: string }).session

const at = () => new Date().toISOString()
const MAIN = () => ({
  session_id: 'main-1',
  source: 'mod' as const,
  capabilities: ['stop' as const],
  context: { tokens: 62_000, window: 200_000, percent: 31 },
  rate_limits: [{ kind: 'seven_day', percent: 60 }],
  surfaces: [],
  at: at(),
})
const WORKER = (): SessionStateT => ({
  session_id: 'w-1',
  scope: { thread_id: 'trip' },
  source: 'hooks' as const,
  capabilities: [],
  context: { tokens: 126_000, window: 200_000, percent: 63 },
  rate_limits: [],
  surfaces: [],
  at: at(),
})
const status = (state?: WorkersStatusT['threads'][number]['state']): WorkersStatusT => ({
  supported: true,
  supervisor_online: true,
  threads: state ? [{ thread_id: 'trip', state }] : [],
  governor: { state: 'ok' },
  at: '2026-10-30T00:00:00.000Z',
})

function boot(ui: (client: FakeClient) => React.ReactElement) {
  const client = setup({ mod: 'absent' })
  const cur = client.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip, plain], dedicated: { enabled: true } })
  const presence = client.store.getState().presence
  client.store.setState({
    config: next,
    threads: next.threads,
    presence: { ...presence, features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE] },
  })
  getSessionController(client).start()
  const view = render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>{ui(client)}</MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return { client, view }
}

async function feed(client: FakeClient, worker: ReturnType<typeof WORKER> | null, st?: Parameters<typeof status>[0]) {
  await act(async () => {
    client.emit('session.state', { state: MAIN() })
    if (worker) client.emit('session.state', { state: worker })
    client.emit('workers.status', { status: status(st) })
  })
}

it('requires fresh confirmation when switching the dock before a clear', async () => {
  const { client, view } = boot(() => <SessionDock threadId="plain" />)
  await act(async () => client.emit('session.state', { state: { ...MAIN(), capabilities: ['clear'] } }))
  fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
  expect(screen.getByRole('button', { name: 'Start new' })).toBeTruthy()
  const switchTo = (id: string) =>
    view.rerender(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <SessionDock threadId={id} />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
  switchTo('trip')
  expect(getSessionController(client).ownSession('trip')).toBe(true)
  expect(screen.queryByRole('button', { name: 'Start new' })).toBeNull()
  switchTo('plain')
  expect(screen.queryByRole('button', { name: 'Start new' })).toBeNull()
})

describe('Stop is scoped to the session answering the thread', () => {
  const busyWorker = (turn: string) => ({ ...WORKER(), capabilities: ['stop' as const], busy: true, turn_id: turn })
  const busyMain = (turn: string) => ({ ...MAIN(), busy: true, turn_id: turn })
  const stops = (client: FakeClient) =>
    client.sent.filter((f) => f.type === 'session.control').map((f) => [f.thread_id, f.action, f.turn_id])
  const clickStop = async (client: FakeClient) => {
    await act(async () => screen.getByRole('button', { name: 'Stop' }).click())
    await waitFor(() => expect(stops(client).length).toBeGreaterThan(0))
  }

  it('with both busy, Stop in the worker thread sends the worker’s turn, never Main’s', async () => {
    const { client } = boot(() => <SessionPanel threadId="trip" />)
    await feed(client, busyWorker('w-turn'), 'live')
    await act(async () => client.emit('session.state', { state: busyMain('main-turn') }))
    await clickStop(client)
    expect(stops(client)).toEqual([['trip', 'stop', 'w-turn']])
  })
})
