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
import { SessionTrigger } from '../../src/features/session/SessionTrigger.tsx'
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

const chip = () => screen.getByTestId('session-chip')
const text = () => chip().textContent ?? ''

describe('the chip', () => {
  it('a thread with its own live session shows the worker context, and weekly stays main’s', async () => {
    const { client } = boot(() => <SessionTrigger threadId="trip" />)
    await feed(client, WORKER(), 'live')
    expect(text()).toContain('ctx 63%')
    expect(text()).not.toContain('ctx 31%')
    expect(text()).toContain('wk 60%')
    expect(chip().getAttribute('data-ctx')).toBe('worker')
  })

  it('switching threads switches the numbers; weekly does not move', async () => {
    const { client, view } = boot(() => <SessionTrigger threadId="trip" />)
    await feed(client, WORKER(), 'live')
    expect(text()).toContain('ctx 63%')
    const tree = (id: string) => (
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <SessionTrigger threadId={id} />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>
    )
    view.rerender(tree('plain'))
    expect(text()).toContain('ctx 31%')
    expect(text()).toContain('wk 60%')
    view.rerender(tree('trip'))
    expect(text()).toContain('ctx 63%')
    expect(text()).toContain('wk 60%')
  })
})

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

it('routes a dedicated thread’s fixed status command independently of Main’s inventory', async () => {
  const { Composer } = await import('../../src/features/composer/Composer.tsx')
  const { fakeInventory } = await import('../../src/lib/fakeSession.ts')
  const { isFixedBuiltin } = await import('@talos-app/protocol')
  const { default: userEvent } = await import('@testing-library/user-event')
  const { waitFor } = await import('@testing-library/react')
  const { client } = boot(() => <Composer threadId="trip" />)
  const inventory = fakeInventory(at())
  expect(inventory.commands.some((c) => c.name === 'status')).toBe(false)
  expect(isFixedBuiltin('status')).toBe(true)
  expect(getSessionController(client).ownSession('trip')).toBe(true)
  await act(async () => client.session.setInventory(inventory))
  const box = screen.getByLabelText('Message')
  await userEvent.type(box, '/status')
  await userEvent.keyboard('{Enter}')
  const sends = () => client.sent.filter((f) => f.type === 'message' || f.type === 'session.control')
  await waitFor(() => expect(sends().length).toBeGreaterThan(0))
  expect(sends().map((f) => [f.type, f.action, f.command ?? f.text])).toEqual([
    ['session.control', 'type_command', 'status'],
  ])
})

it('does not send Main’s stop from a parked dedicated session', async () => {
  const { client } = boot(() => <SessionPanel threadId="trip" />)
  await feed(client, WORKER(), 'parked')
  await act(async () =>
    client.emit('session.state', {
      state: {
        ...MAIN(),
        busy: true,
        turn_id: 'main-busy-turn',
      },
    }),
  )
  expect(screen.getByTestId('meter-context').textContent).toContain('last known')
  const { vi } = await import('vitest')
  const send = vi.spyOn(client, 'sendOwnerFrame')
  const button = screen.queryByRole('button', { name: 'Stop' })
  if (button) await act(async () => button.click())
  await Promise.all(send.mock.results.map((r) => r.value))
  expect(client.sent.filter((f) => f.type === 'session.control').map((f) => [f.thread_id, f.turn_id])).toEqual([])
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

  it('stops a busy worker while Main is idle, with the worker’s turn id', async () => {
    const { client } = boot(() => <SessionPanel threadId="trip" />)
    await feed(client, busyWorker('w-turn'), 'live')
    await clickStop(client)
    expect(stops(client)).toEqual([['trip', 'stop', 'w-turn']])
  })

  it('with both busy, Stop in the worker thread sends the worker’s turn, never Main’s', async () => {
    const { client } = boot(() => <SessionPanel threadId="trip" />)
    await feed(client, busyWorker('w-turn'), 'live')
    await act(async () => client.emit('session.state', { state: busyMain('main-turn') }))
    await clickStop(client)
    expect(stops(client)).toEqual([['trip', 'stop', 'w-turn']])
  })

  it('a worker turn that changed after render is refused or re-targeted, never sent as Main’s id', async () => {
    const { client } = boot(() => <SessionPanel threadId="trip" />)
    await feed(client, busyWorker('w-turn'), 'live')
    await act(async () => client.emit('session.state', { state: busyMain('main-turn') }))
    const ctl = getSessionController(client)
    await act(async () => client.emit('session.state', { state: busyWorker('w-turn-2') }))
    const out = await ctl.stopTurn('trip')
    expect(out.kind === 'error' || stops(client).length === 1).toBe(true)
    expect(stops(client).map((f) => f[2])).not.toContain('main-turn')
    expect(stops(client)).toEqual([['trip', 'stop', 'w-turn-2']])
    // the worker's turn ends between the click and the send: nothing goes out
    await act(async () =>
      client.emit('session.state', { state: { ...busyWorker('w-turn-2'), busy: false, turn_id: undefined } }),
    )
    const again = await ctl.stopTurn('trip')
    expect(again).toMatchObject({ kind: 'error', code: 'turn_mismatch' })
    expect(stops(client)).toHaveLength(1)
  })

  it('shows Stop and works when workers.status still says parked but the scoped state is busy', async () => {
    const { client } = boot(() => <SessionPanel threadId="trip" />)
    await feed(client, busyWorker('w-turn'), 'parked')
    await clickStop(client)
    expect(stops(client)).toEqual([['trip', 'stop', 'w-turn']])
  })

  it('Main’s own Stop still sends Main’s turn from Main’s thread', async () => {
    const { client } = boot(() => <SessionPanel threadId="plain" />)
    await feed(client, busyWorker('w-turn'), 'live')
    await act(async () => client.emit('session.state', { state: busyMain('main-turn') }))
    await clickStop(client)
    expect(stops(client)).toEqual([['plain', 'stop', 'main-turn']])
  })
})
