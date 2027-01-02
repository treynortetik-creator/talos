// The context chip (top right, and the phone header's ring) and the Session panel show the context of the session that answers the open thread: a thread with its own session shows THAT
// worker's, never main's. Weekly usage is account-wide and stays main's everywhere. A worker that is parked or not started shows its last known value dimmed, or "not running".
import type { SessionStateT, ThreadT, WorkersStatusT } from '@talos-app/protocol'
import { agentRowSample, agentsSnapshotSample } from '@talos-app/testkit'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useCompactNote } from '../../src/features/session/panelSession.ts'
import { SessionDock } from '../../src/features/session/SessionDock.tsx'
import { SessionPanel } from '../../src/features/session/SessionPanel.tsx'
import { getSessionController } from '../../src/features/session/store.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { setup } from '../cards/helpers.tsx'
import { renderApp, withOwnSessions } from '../helpers/app.tsx'
import { trip } from '../helpers/trip.ts'

afterEach(cleanup)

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

function boot(ui: () => React.ReactElement) {
  const client = setup({ mod: 'absent' })
  withOwnSessions(client, trip, plain)
  getSessionController(client).start()
  return { client, ...renderApp(client, ui()) }
}

async function feed(client: FakeClient, worker: ReturnType<typeof WORKER> | null, st?: Parameters<typeof status>[0]) {
  await act(async () => {
    client.emit('session.state', { state: MAIN() })
    if (worker) client.emit('session.state', { state: worker })
    client.emit('workers.status', { status: status(st) })
  })
}

it('requires fresh confirmation when switching the dock before a clear', async () => {
  const { client, show } = boot(() => <SessionDock threadId="plain" />)
  await act(async () => client.emit('session.state', { state: { ...MAIN(), capabilities: ['clear'] } }))
  fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
  expect(screen.getByRole('button', { name: 'Start new' })).toBeTruthy()
  const switchTo = (id: string) => show(<SessionDock threadId={id} />)
  switchTo('trip')
  expect(getSessionController(client).ownSession('trip')).toBe(true)
  expect(screen.queryByRole('button', { name: 'Start new' })).toBeNull()
  switchTo('plain')
  expect(screen.queryByRole('button', { name: 'Start new' })).toBeNull()
})

it('with both busy, Stop in the worker thread sends the worker’s turn, never Main’s', async () => {
  const { client } = boot(() => <SessionPanel threadId="trip" />)
  await feed(client, { ...WORKER(), capabilities: ['stop'], busy: true, turn_id: 'w-turn' }, 'live')
  await say(client, { ...MAIN(), busy: true, turn_id: 'main-turn' })
  await act(async () => screen.getByRole('button', { name: 'Stop' }).click())
  await waitFor(() =>
    expect(controls(client)).toMatchObject([{ thread_id: 'trip', action: 'stop', turn_id: 'w-turn' }]),
  )
})

/** Main as the SDK host says it: idle it can compact, in a turn it can only stop. */
const sdkMain = (over: Partial<SessionStateT> = {}): SessionStateT => ({
  ...MAIN(),
  scope: 'main',
  source: 'hooks',
  capabilities: over.busy ? ['stop'] : ['compact'],
  ...over,
})
/** A thread's own session as this Mac reports it: it says it can compact. */
const own = (over: Partial<SessionStateT> = {}): SessionStateT => ({ ...WORKER(), capabilities: ['compact'], ...over })
const say = (client: FakeClient, ...states: SessionStateT[]) =>
  act(async () => {
    for (const state of states) client.emit('session.state', { state })
  })
const panel = (id: string) => <SessionPanel key={id} threadId={id} />
const word = () => screen.queryByTestId('session-busy')?.textContent ?? ''
const button = () => screen.queryByRole('button', { name: 'Compact' }) as HTMLButtonElement | null
const why = () => document.getElementById(button()?.getAttribute('aria-describedby') ?? '-')?.textContent ?? ''
const controls = (client: FakeClient) =>
  client.sent.filter((f) => f.type === 'session.control').map(({ id: _n, control_id: _i, ts: _t, osig: _o, ...f }) => f)

describe('each thread shows its own state', () => {
  it('main compacting shows where main answers, never in a thread with its own session', async () => {
    const { client, show } = boot(() => panel('trip'))
    await feed(client, own(), 'live')
    await say(client, sdkMain({ busy: true, compacting: true }))
    const rows = agentsSnapshotSample([agentRowSample({ id: 'a', status: 'running' })], { session_id: 'main-1' })
    await act(async () => client.emit('session.agents', { agents: rows }))
    expect([word(), screen.queryByTestId('session-agents')]).toEqual(['', null]) // main's helpers are not this thread's
    show(panel('plain'))
    expect(screen.getByTestId('session-agents')).toBeTruthy()
    expect(word()).toBe('Compacting')
    await say(client, sdkMain(), own({ busy: true, compacting: true }))
    expect(word()).toBe('')
    show(panel('trip'))
    expect(word()).toBe('Compacting')
  })

  it('main busy elsewhere is not shown as this thread’s work', async () => {
    const { client, show } = boot(() => panel('plain'))
    await say(client, sdkMain({ busy: true, turn_thread_id: 'general' }))
    expect(word()).toBe('')
    await say(client, sdkMain({ busy: true, turn_thread_id: 'plain' }))
    expect(word()).toBe('Working')
    show(panel('general'))
    expect(word()).toBe('Working')
  })

  it('a result stays in the thread it belongs to', async () => {
    const { client, show } = boot(() => panel('general'))
    await say(client, sdkMain())
    await act(async () => button()?.click())
    const outcome = () => screen.getByTestId('session-outcome').textContent
    await waitFor(() => expect(outcome()).not.toBe(''))
    for (const id of ['trip', 'plain']) {
      show(panel(id))
      expect(outcome()).toBe('')
    }
  })
})

describe('Compact in every thread whose agent can', () => {
  it('sends what typing /compact sends there, and is not there for a session that cannot', async () => {
    const { client } = boot(() => panel('trip'))
    await feed(client, WORKER(), 'live') // an older Mac does not say it can
    expect(button()).toBeNull()
    await say(client, own())
    await say(client, sdkMain({ busy: true, compacting: true }))
    expect(why()).toBe('')
    await act(async () => button()?.click())
    await act(async () => void (await getSessionController(client).typed('trip', '/compact')?.()))
    const [pressed, typed] = controls(client)
    expect(pressed).toEqual(typed)
    expect(pressed).toMatchObject({ thread_id: 'trip', action: 'type_command', command: 'compact' })
  })

  it('is greyed with the reason when it would not run', async () => {
    const { client } = boot(() => panel('trip'))
    const is = (reason: string) => expect([button()?.disabled, why()]).toEqual([reason !== '', reason])
    await feed(client, own({ busy: true }), 'busy')
    is('Wait until this answer is done.')
    await say(client, own())
    const st = async (row: Partial<WorkersStatusT['threads'][number]>) =>
      act(async () =>
        client.emit('workers.status', {
          status: { ...status(), threads: [{ thread_id: 'trip', runtime: 'sdk', state: 'parked', ...row }] },
        }),
      )
    await st({})
    is('') // asleep: typing /compact wakes it
    await st({ stopped_why: 'owner' })
    is('Stopped. Send a message to start it.')
  })
})

const clear = vi.fn()
const note = { kind: 'ok', text: 'Compacting.' }
const Line = () => useCompactNote('general', note, clear) ?? panel('plain')
it('on main’s conversation says so and waits for an SDK turn; the line above the box goes when it is over', async () => {
  const { client } = boot(() => <Line />)
  await say(client, sdkMain())
  expect(why()).toBe('This compacts your agent’s main conversation.')
  await say(client, sdkMain({ busy: true }))
  expect([button()?.disabled, why()]).toEqual([true, expect.stringContaining('Wait until your agent is done.')])
  await say(client, { ...MAIN(), capabilities: ['compact'], busy: true }) // a terminal Main takes it in a turn
  expect(why()).toContain('Starts after this answer.')
  await say(client, sdkMain({ busy: true, compacting: true }))
  expect(clear).not.toHaveBeenCalled()
  await say(client, sdkMain())
  expect(clear).toHaveBeenCalledOnce()
})

describe('the panel is open only where it was opened', () => {
  it('per thread, the newest 50, and the old one-for-all value counts for none', async () => {
    localStorage.setItem('talos-session-dock', '1')
    vi.resetModules()
    const dock = await import('../../src/features/session/dockPref.ts')
    expect(dock.sessionDockOpen('a')).toBe(false)
    dock.setSessionDockOpen('a', true)
    expect([dock.sessionDockOpen('a'), dock.sessionDockOpen('b')]).toEqual([true, false])
    for (let i = 0; i < 50; i++) dock.toggleSessionDock(`t${i}`)
    expect([dock.sessionDockOpen('a'), dock.sessionDockOpen('t49')]).toEqual([false, true])
    localStorage.setItem(dock.SESSION_DOCK_KEY, '["other"]')
    window.dispatchEvent(new StorageEvent('storage', { key: dock.SESSION_DOCK_KEY }))
    expect([dock.sessionDockOpen('other'), dock.sessionDockOpen('t49')]).toEqual([true, false])
    localStorage.clear()
  })
})
