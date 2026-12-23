// Option C in the app (docs/OPTION-C.md 9.2-9.4): the Own session switch is hidden while the feature is off and for the
// default thread, General and Inbox; it is a plain config.patch (no card, no step-up); park/restart send a signed
// thread.session.control; parked rows appear in Settings; the plan bars say "all sessions".
import {
  AgentConfig,
  type AgentConfigT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { OwnSession } from '../../src/features/thread-sessions/OwnSession.tsx'
import { ThreadSessionsSection } from '../../src/features/thread-sessions/ThreadSessionsSection.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

const trip: ThreadT = {
  id: 'trip',
  name: 'Trip',
  kind: 'fixed',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
}

function withConfig(client: FakeClient, change: (c: AgentConfigT) => Record<string, unknown>) {
  const cur = client.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip], ...change(cur) })
  const presence = client.store.getState().presence
  client.store.setState({
    config: next,
    threads: next.threads,
    presence: { ...presence, features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE] },
  })
}

const status = (over: Partial<WorkersStatusT> = {}): WorkersStatusT => ({
  supported: true,
  supervisor_online: true,
  threads: [],
  governor: { state: 'ok' },
  at: '2026-10-30T00:00:00.000Z',
  ...over,
})

function mount(client: FakeClient, node: React.ReactNode) {
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>{node}</MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
}

const thread = (client: FakeClient, id: string) => client.store.getState().threads.find((t) => t.id === id) as ThreadT

describe('Own session switch', () => {
  it('shows for an ordinary thread with the cost note, and switching it on is a plain config.patch', async () => {
    const client = setup()
    withConfig(client, () => ({ dedicated: { enabled: true } }))
    mount(client, <OwnSession thread={thread(client, 'trip')} />)
    await act(async () => client.emit('workers.status', { status: status() }))
    expect(screen.getByTestId('own-session').textContent).toContain('Uses your plan limits on each start')
    await act(async () => {
      fireEvent.click(screen.getByTestId('own-session-switch'))
      await wait()
    })
    // Signing is async: the patch lands after the click settles.
    await waitFor(() => expect(client.sent.filter((f) => f.type === 'config.patch')).toHaveLength(1))
    const patch = client.sent.filter((f) => f.type === 'config.patch').at(-1) as {
      patch: { threads: Array<{ id: string; session?: string }> }
      stepup_token?: string
    }
    expect(patch.patch.threads.find((t) => t.id === 'trip')?.session).toBe('dedicated')
    expect(patch.stepup_token).toBeUndefined()
    await waitFor(() => expect(thread(client, 'trip').session).toBe('dedicated'))
  })

  it('on a config that never wrote the master switch: a leftover shows off, and the first one on sends the whole change', async () => {
    const client = setup()
    withConfig(client, (c) => ({
      dedicated: undefined,
      threads: [...c.threads, trip, { ...trip, id: 'garden', name: 'Garden', order: 3, session: 'dedicated' }],
    }))
    const garden = mount(client, <OwnSession thread={thread(client, 'garden')} />)
    await act(async () => client.emit('workers.status', { status: status() }))
    expect(screen.getByTestId('own-session-switch').getAttribute('aria-checked')).toBe('false')
    garden.unmount()
    mount(client, <OwnSession thread={thread(client, 'trip')} />)
    await act(async () => client.emit('workers.status', { status: status() }))
    await act(async () => {
      fireEvent.click(screen.getByTestId('own-session-switch'))
      await wait()
    })
    await waitFor(() => expect(client.sent.filter((f) => f.type === 'config.patch')).toHaveLength(1))
    const sent = client.sent.filter((f) => f.type === 'config.patch').at(-1) as {
      patch: { threads: Array<{ id: string; session?: string }>; dedicated?: unknown }
    }
    // what a Mac with an older bridge needs to start only Trip: the switch, Trip by name, the leftover back to shared
    expect(sent.patch.dedicated).toEqual({ enabled: true })
    expect(sent.patch.threads.find((t) => t.id === 'trip')?.session).toBe('dedicated')
    expect(sent.patch.threads.find((t) => t.id === 'garden')?.session).toBe('shared')
  })

  it('the fake Mac, like the bridge: an unrelated edit with a leftover writes no switch and starts nothing', async () => {
    const client = setup()
    withConfig(client, (c) => ({ dedicated: undefined, threads: [...c.threads, { ...trip, session: 'dedicated' }] }))
    // as the app sends it: every thread by id and place, only what changed (wireThreads)
    const sent = client.store
      .getState()
      .threads.map((t) => ({ id: t.id, order: t.order, ...(t.id === 'general' ? { topic: 'Anything' } : {}) }))
    await act(async () => client.patchConfig({ threads: sent }))
    const cfg = client.store.getState().config as AgentConfigT
    expect(cfg.dedicated).toBeUndefined()
    expect(cfg.threads.find((t) => t.id === 'trip')?.session).toBe('shared')
  })

  it('turning on a thread left dedicated from before names it, so the Mac starts that one', async () => {
    const client = setup()
    withConfig(client, (c) => ({ dedicated: undefined, threads: [...c.threads, { ...trip, session: 'dedicated' }] }))
    mount(client, <OwnSession thread={thread(client, 'trip')} />)
    await act(async () => client.emit('workers.status', { status: status() }))
    expect(screen.getByTestId('own-session-switch').getAttribute('aria-checked')).toBe('false')
    await act(async () => {
      fireEvent.click(screen.getByTestId('own-session-switch'))
      await wait()
    })
    await waitFor(() => expect(client.sent.filter((f) => f.type === 'config.patch')).toHaveLength(1))
    const sent = client.sent.filter((f) => f.type === 'config.patch').at(-1) as {
      patch: { threads: Array<{ id: string; session?: string }> }
    }
    expect(sent.patch.threads.find((t) => t.id === 'trip')?.session).toBe('dedicated')
    await waitFor(() => expect(screen.getByTestId('own-session-switch').getAttribute('aria-checked')).toBe('true'))
  })

  it('a dedicated thread shows its worker state; Park now sends thread.session.control and shows the result', async () => {
    const client = setup()
    withConfig(client, (c) => ({
      dedicated: { enabled: true },
      threads: [...c.threads, { ...trip, session: 'dedicated' }],
    }))
    mount(client, <OwnSession thread={thread(client, 'trip')} />)
    await act(async () =>
      client.emit('workers.status', { status: status({ threads: [{ thread_id: 'trip', state: 'live' }] }) }),
    )
    expect(screen.getByTestId('own-session-state').textContent).toBe('Live')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Park now' }))
      await wait()
    })
    await waitFor(() => expect(client.sent.filter((f) => f.type === 'thread.session.control')).toHaveLength(1))
    const sent = client.sent.filter((f) => f.type === 'thread.session.control').at(-1) as {
      control_id: string
      thread_id: string
      action: string
      osig?: string
    }
    expect(sent).toMatchObject({ thread_id: 'trip', action: 'park' })
    expect(sent.osig).toBeTruthy()
    await act(async () => {
      client.emit('session.control.result', {
        control_id: sent.control_id,
        ok: true,
        text: 'Parking this thread’s session.',
        at: '2026-10-30T00:00:00.000Z',
      })
      await wait()
    })
    expect(screen.getByRole('status').textContent).toContain('Parking')
  })

  it('a failed worker explains itself and offers Start fresh', async () => {
    const client = setup()
    withConfig(client, (c) => ({
      dedicated: { enabled: true },
      threads: [...c.threads, { ...trip, session: 'dedicated' }],
    }))
    mount(client, <OwnSession thread={thread(client, 'trip')} />)
    await act(async () =>
      client.emit('workers.status', {
        status: status({ threads: [{ thread_id: 'trip', state: 'failed', error: 'resume_missing' }] }),
      }),
    )
    expect(screen.getByTestId('own-session-state').textContent).toMatch(/can't be resumed/)
    expect(screen.getByRole('button', { name: 'Start fresh' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull()
  })

  it('D48: a needs_mac worker offers Restart (resumes the answered dialog); other failures do not', async () => {
    const client = setup()
    withConfig(client, (c) => ({
      dedicated: { enabled: true },
      threads: [...c.threads, { ...trip, session: 'dedicated' }],
    }))
    mount(client, <OwnSession thread={thread(client, 'trip')} />)
    await act(async () =>
      client.emit('workers.status', {
        status: status({ threads: [{ thread_id: 'trip', state: 'failed', error: 'needs_mac' }] }),
      }),
    )
    expect(screen.getByTestId('own-session-state').textContent).toMatch(/press Restart/)
    expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start fresh' })).toBeTruthy()
  })

  it('a start that failed because the folder is missing names the folder and offers Restart', async () => {
    const client = setup()
    withConfig(client, (c) => ({
      dedicated: { enabled: true },
      threads: [...c.threads, { ...trip, session: 'dedicated' }],
    }))
    mount(client, <OwnSession thread={thread(client, 'trip')} />)
    const show = (row: Partial<WorkersStatusT['threads'][number]>) =>
      act(async () =>
        client.emit('workers.status', {
          status: status({ threads: [{ thread_id: 'trip', state: 'failed', error: 'start_failed', ...row }] }),
        }),
      )
    await show({ cwd: '/Volumes/Work/trip', folder_missing: true })
    expect(screen.getByTestId('own-session-state').textContent).toContain('/Volumes/Work/trip')
    expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy()
    await show({ cwd: '/Volumes/Work/trip' })
    expect(screen.getByTestId('own-session-state').textContent).toBe("It didn't start")
    expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy()
  })
})

describe('Settings → Thread sessions', () => {
  it('the master switch is on by default (never written) and turns off with a config.patch', async () => {
    const client = setup()
    withConfig(client, ({ dedicated: _d, ...c }) => ({ ...c, dedicated: undefined }))
    mount(client, <ThreadSessionsSection readOnly={false} />)
    await act(async () => client.emit('workers.status', { status: status() }))
    const sw = screen.getByRole('switch', { name: 'Allow threads to have their own agent' })
    expect(sw.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      fireEvent.click(sw)
      await wait()
    })
    await waitFor(() => expect(client.sent.filter((f) => f.type === 'config.patch')).toHaveLength(1))
    const patch = client.sent.filter((f) => f.type === 'config.patch').at(-1) as { patch: unknown }
    expect(patch.patch).toEqual({ dedicated: { enabled: false } })
  })

  it('parked rows appear, and the governor banner shows when limits are close', async () => {
    const client = setup()
    withConfig(client, (c) => ({
      dedicated: { enabled: true },
      threads: [...c.threads, { ...trip, session: 'dedicated' }],
    }))
    mount(client, <ThreadSessionsSection readOnly={false} />)
    await act(async () =>
      client.emit('workers.status', {
        status: status({
          threads: [{ thread_id: 'trip', state: 'parked', parked_at: '2026-10-30T14:02:00.000Z', model: 'sonnet' }],
          governor: { state: 'paused' },
        }),
      }),
    )
    const rows = screen.getByTestId('thread-session-rows')
    expect(rows.textContent).toContain('Trip')
    expect(rows.textContent).toContain('Parked')
    // the model has one place, the panel of the chat
    expect(rows.textContent).not.toContain('sonnet')
    expect(screen.getByTestId('thread-sessions-paused').textContent).toContain('Saving limits')
  })
})
