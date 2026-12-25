import {
  AgentConfig,
  type AgentConfigT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { getSessionController } from '../../src/features/session/store.ts'
import { OwnSession } from '../../src/features/thread-sessions/OwnSession.tsx'
import { getThreadSessionsController } from '../../src/features/thread-sessions/store.ts'
import { ThreadSessionsSection } from '../../src/features/thread-sessions/ThreadSessionsSection.tsx'
import { ToolsTab } from '../../src/features/threads/overview/OtherTabs.tsx'
import { ClientProvider, useTalos } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

/** The tab reads its thread from the store, as the app does, so a saved change shows. */
function Live() {
  const thread = useTalos((s) => s.threads.find((t) => t.id === 'trip')) as ThreadT
  return <ToolsTab thread={thread} />
}

function LiveSubthreadInherit({ tab }: { tab: 'own' | 'tools' }) {
  const t = useTalos((s) => s.threads.find((x) => x.id === 'bugs')) as ThreadT
  return tab === 'own' ? <OwnSession thread={t} /> : <ToolsTab thread={t} />
}

// Option C in the app (docs/OPTION-C.md 9.2-9.4): the Own session switch is hidden while the feature is off and for the
// default thread, General and Inbox; it is a plain config.patch (no card, no step-up); park/restart send a signed
// thread.session.control; parked rows appear in Settings; the plan bars say "all sessions".
describe('own session', () => {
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
      expect(screen.getByTestId('own-session-state').textContent).toContain('its folder, "trip"')
      expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy()
      await show({ cwd: '/Volumes/Work/trip' })
      expect(screen.getByTestId('own-session-state').textContent).toBe("It didn't start")
      expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy()
    })
  })

  describe('Settings → Thread sessions', () => {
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
})

// PR #69 review (Option C WP-OC4, docs/OPTION-C.md): adversarial tests against the real web components and the real
// thread-sessions / session stores, driven through the in-memory fake client (signed owner frames, real merge-patch and
// thread-patch rules). Tests named REVIEW-FAIL assert the correct behaviour and fail on fe43b0d; the rest document what
// holds.
describe('review pr69', () => {
  afterEach(cleanup)
  const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

  const base = {
    kind: 'fixed' as const,
    notify: 'all' as const,
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
  }
  const trip: ThreadT = { ...base, id: 'trip', name: 'Trip', order: 2 }
  const work: ThreadT = { ...base, id: 'work', name: 'Work', order: 3 }

  function withConfig(client: FakeClient, change: (c: AgentConfigT) => Record<string, unknown> = () => ({})) {
    const cur = client.store.getState().config as AgentConfigT
    const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip, work], ...change(cur) })
    client.store.setState({ config: next, threads: next.threads })
  }
  /** The bridge advertises thread-sessions/1 (presence.features), as a Mac with PR #65 does. */
  function withFeature(client: FakeClient, on = true) {
    const p = client.store.getState().presence
    const features = (p.features ?? []).filter((f) => f !== THREAD_SESSIONS_FEATURE)
    client.store.setState({ presence: { ...p, features: on ? [...features, THREAD_SESSIONS_FEATURE] : features } })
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
  const patches = (client: FakeClient) =>
    client.sent.filter((f) => f.type === 'config.patch') as Array<{
      patch: Record<string, unknown>
      base_rev: number
      osig?: string
      stepup_token?: string
    }>
  const controls = (client: FakeClient) =>
    client.sent.filter((f) => f.type === 'thread.session.control') as Array<{
      control_id: string
      thread_id: string
      action: string
      osig?: string
    }>
  const click = async (el: HTMLElement) =>
    act(async () => {
      fireEvent.click(el)
      await wait()
    })

  // ---- 1. the switch only changes config through the owner-signed config.patch --------------------------------------

  describe('PR69 review: Own session switch writes config', () => {
    it('turning a thread to shared is one signed config.patch with base_rev; other fields and threads are untouched', async () => {
      const client = setup()
      withConfig(client, (c) => ({
        dedicated: { enabled: true, max_live: 2 },
        threads: [
          ...c.threads,
          {
            ...trip,
            session: 'dedicated',
            color: 'teal',
            topic: 'Planning the trip',
            session_opts: { model: 'sonnet', idle_park_min: 45 },
          },
          { ...work, session: 'dedicated', color: 'amber' },
        ],
      }))
      withFeature(client)
      const rev = (client.store.getState().config as AgentConfigT).rev
      mount(client, <OwnSession thread={thread(client, 'trip')} />)
      await act(async () => client.emit('workers.status', { status: status() }))
      const sw = screen.getByTestId('own-session-switch')
      expect(sw.getAttribute('aria-checked')).toBe('true')
      await click(sw)
      // Signing is async: the patch lands after the click settles.
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      const p = patches(client)
      expect(p[0]?.base_rev).toBe(rev)
      expect(p[0]?.osig).toBeTruthy()
      expect(p[0]?.stepup_token).toBeUndefined()
      const after = thread(client, 'trip')
      expect(after.session ?? 'shared').toBe('shared')
      expect(after.color).toBe('teal')
      expect(after.topic).toBe('Planning the trip')
      expect(after.session_opts?.model).toBe('sonnet')
      expect(after.session_opts?.idle_park_min).toBe(45)
      expect(thread(client, 'work').session).toBe('dedicated')
      expect(thread(client, 'work').color).toBe('amber')
      const d = (client.store.getState().config as AgentConfigT).dedicated
      expect(d?.max_live).toBe(2)
    })

    it('a switch the owner never touched shows On, as threads do start agents then', async () => {
      const client = setup()
      withConfig(client, () => ({ dedicated: undefined }))
      withFeature(client)
      mount(client, <ThreadSessionsSection readOnly={false} />)
      await act(async () => client.emit('workers.status', { status: status() }))
      const sw = screen.getByRole('switch', { name: 'Allow threads to have their own agent' })
      expect(sw.getAttribute('aria-checked')).toBe('true')
    })

    it('the master switch is an RFC 7386 merge: max_live and governor survive turning it off', async () => {
      const client = setup()
      withConfig(client, () => ({
        dedicated: { enabled: true, max_live: 5, governor: { five_hour: 60, weekly: 70, park_all: 90, on: true } },
      }))
      mount(client, <ThreadSessionsSection readOnly={false} />)
      await act(async () => client.emit('workers.status', { status: status() }))
      await click(screen.getByRole('switch', { name: 'Allow threads to have their own agent' }))
      // Signing is async: the patch lands after the click settles.
      await waitFor(() => expect(patches(client).at(-1)?.patch).toEqual({ dedicated: { enabled: false } }))
      expect(patches(client).at(-1)?.osig).toBeTruthy()
      await waitFor(() => {
        const d = (client.store.getState().config as AgentConfigT).dedicated
        expect(d).toMatchObject({ enabled: false, max_live: 5, governor: { five_hour: 60, park_all: 90, on: true } })
      })
    })

    it('a refusal (thread_session_refused) is shown and the switch stays off (no optimistic lie)', async () => {
      const client = setup()
      withConfig(client, () => ({ dedicated: { enabled: true } }))
      withFeature(client)
      mount(client, <OwnSession thread={thread(client, 'trip')} />)
      await act(async () => client.emit('workers.status', { status: status() }))
      client.failNextPatchWith('thread_session_refused')
      await click(screen.getByTestId('own-session-switch'))
      expect(screen.getByRole('alert').textContent).toBeTruthy()
      expect(screen.getByTestId('own-session-switch').getAttribute('aria-checked')).toBe('false')
      expect(thread(client, 'trip').session ?? 'shared').toBe('shared')
    })

    it('REVIEW-FAIL: a config_conflict reads as a sentence, like every other thread edit (useThreadPatch), not the raw code', async () => {
      const client = setup()
      withConfig(client, () => ({ dedicated: { enabled: true } }))
      withFeature(client)
      mount(client, <OwnSession thread={thread(client, 'trip')} />)
      await act(async () => client.emit('workers.status', { status: status() }))
      client.failNextPatchWith('config_conflict')
      await click(screen.getByTestId('own-session-switch'))
      const text = screen.getByRole('alert').textContent ?? ''
      expect(text).not.toContain('config_conflict')
      expect(text).toMatch(/try again/i)
    })
  })

  // ---- 2. default off everywhere -------------------------------------------------------------------------------------

  describe('PR69 review: hidden unless every condition holds', () => {
    it('REVIEW-FAIL: hidden when the Mac does not list thread-sessions/1, even with workers.status.supported', async () => {
      const client = setup()
      withConfig(client, () => ({ dedicated: { enabled: true } }))
      withFeature(client, false)
      mount(client, <OwnSession thread={thread(client, 'trip')} />)
      await act(async () => client.emit('workers.status', { status: status() }))
      expect(screen.queryByTestId('own-session')).toBeNull()
    })
  })

  // ---- 3. status correctness -----------------------------------------------------------------------------------------

  describe('PR69 review: status', () => {
    it("thread A's worker state is never shown on thread B", async () => {
      const client = setup()
      withConfig(client, (c) => ({
        dedicated: { enabled: true },
        threads: [...c.threads, { ...trip, session: 'dedicated' }, { ...work, session: 'dedicated' }],
      }))
      withFeature(client)
      mount(client, <OwnSession thread={thread(client, 'work')} />)
      await act(async () =>
        client.emit('workers.status', {
          status: status({ threads: [{ thread_id: 'trip', state: 'failed', error: 'crash_loop' }] }),
        }),
      )
      expect(screen.getByTestId('own-session-state').textContent).toBe('Starts with the next message.')
      expect(screen.queryByRole('button', { name: 'Start fresh' })).toBeNull()
    })

    it('REVIEW-FAIL: a reconnect whose ready has no workers_status (older Mac / relay) drops the previous status', async () => {
      const client = setup()
      withConfig(client, () => ({ dedicated: { enabled: true } }))
      withFeature(client)
      const ctl = getThreadSessionsController(client)
      const stop = ctl.start()
      client.emit('workers.status', { status: status() })
      expect(ctl.store.getState().status?.supported).toBe(true)
      const s = client.store.getState()
      client.emit('ready', {
        session_id: 'sess_1',
        policy: { max_frame_bytes: 262144, ping_ms: 25000 },
        server_seq: 0,
        presence: s.presence,
      })
      expect(ctl.store.getState().status).toBeUndefined()
      stop()
    })

    it('a thread-scoped session.state and ready.thread_session_states never replace main in the session store', async () => {
      const client = setup()
      const ctl = getSessionController(client)
      const stop = ctl.start()
      const st = {
        source: 'mod' as const,
        capabilities: [],
        rate_limits: [],
        surfaces: [],
        at: '2026-10-30T00:00:00.000Z',
      }
      client.emit('session.state', { state: { ...st, session_id: 'main-1' } })
      client.emit('session.state', { state: { ...st, session_id: 'w-1', scope: { thread_id: 'trip' } } })
      const s = client.store.getState()
      client.emit('ready', {
        session_id: 'sess_1',
        policy: { max_frame_bytes: 262144, ping_ms: 25000 },
        server_seq: 0,
        presence: s.presence,
        thread_session_states: [
          { thread_id: 'trip', state: { ...st, session_id: 'w-2', scope: { thread_id: 'trip' } } },
        ],
      })
      expect(ctl.store.getState().state?.session_id).toBe('main-1')
      stop()
    })

    it('REVIEW-FAIL: a scoped state in ready.session_state is not taken as main (the session.state filter is not applied to ready)', async () => {
      const client = setup()
      const ctl = getSessionController(client)
      const stop = ctl.start()
      const st = {
        source: 'mod' as const,
        capabilities: [],
        rate_limits: [],
        surfaces: [],
        at: '2026-10-30T00:00:00.000Z',
      }
      client.emit('session.state', { state: { ...st, session_id: 'main-1' } })
      const s = client.store.getState()
      client.emit('ready', {
        session_id: 'sess_1',
        policy: { max_frame_bytes: 262144, ping_ms: 25000 },
        server_seq: 0,
        presence: s.presence,
        session_state: { ...st, session_id: 'w-1', scope: { thread_id: 'trip' } },
      })
      expect(ctl.store.getState().state?.session_id).toBe('main-1')
      stop()
    })
  })

  // ---- 4. controls ---------------------------------------------------------------------------------------------------

  describe('PR69 review: controls', () => {
    async function dedicatedTrip(state: 'live' | 'parked' | 'failed' = 'live') {
      const client = setup()
      withConfig(client, (c) => ({
        dedicated: { enabled: true },
        threads: [...c.threads, { ...trip, session: 'dedicated' }],
      }))
      withFeature(client)
      mount(client, <OwnSession thread={thread(client, 'trip')} />)
      await act(async () =>
        client.emit('workers.status', { status: status({ threads: [{ thread_id: 'trip', state }] }) }),
      )
      return client
    }

    it('each control is signed, names the thread, gets a fresh control_id, and only its own result settles it', async () => {
      const client = await dedicatedTrip('live')
      await click(screen.getByRole('button', { name: 'Park now' }))
      await waitFor(() => expect(controls(client)).toHaveLength(1))
      const first = controls(client).at(-1)
      expect(first).toMatchObject({ thread_id: 'trip', action: 'park' })
      expect(first?.osig).toBeTruthy()
      // a result for some other control (main's session.control, or another device) must not settle this one
      await act(async () => {
        client.emit('session.control.result', {
          control_id: 'other',
          ok: false,
          text: 'Not yours',
          at: '2026-10-30T00:00:00.000Z',
        })
        await wait()
      })
      expect(screen.queryByRole('status')).toBeNull()
      expect(screen.getByRole('button', { name: 'Park now' }).hasAttribute('disabled')).toBe(true)
      await act(async () => {
        client.emit('session.control.result', {
          control_id: first?.control_id ?? '',
          ok: false,
          code: 'worker_unavailable',
          text: 'The supervisor is not running.',
          at: '2026-10-30T00:00:00.000Z',
        })
        await wait()
      })
      expect(screen.getByRole('status').textContent).toContain('The supervisor is not running.')
      await click(screen.getByRole('button', { name: 'Restart' }))
      await waitFor(() => expect(controls(client)).toHaveLength(2))
      const second = controls(client).at(-1)
      expect(second).toMatchObject({ thread_id: 'trip', action: 'restart' })
      expect(second?.control_id).not.toBe(first?.control_id)
    })
  })
})

// The MCP allow list control in a thread's Tools tab: off = no list (today's behaviour), on = only the servers
// named (talos-app is always there). Each change is one owner-signed thread patch; a refusal goes back to the saved list.
describe('mcp allow', () => {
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
  const status: WorkersStatusT = {
    supported: true,
    supervisor_online: true,
    threads: [{ thread_id: 'trip', state: 'live' }],
    governor: { state: 'ok' },
    at: '2026-10-30T00:00:00.000Z',
  }

  async function mount(session_opts?: Record<string, unknown>) {
    const client: FakeClient = setup()
    const cur = client.store.getState().config as AgentConfigT
    const next = AgentConfig.parse({
      ...cur,
      dedicated: { enabled: true },
      threads: [...cur.threads, session_opts ? { ...trip, session_opts } : trip],
    })
    client.store.setState({
      config: next,
      threads: next.threads,
      presence: {
        ...client.store.getState().presence,
        features: [...(client.store.getState().presence.features ?? []), THREAD_SESSIONS_FEATURE],
      },
    })
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <Live />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    await act(async () => client.emit('workers.status', { status }))
    return { client, box: await screen.findByTestId('mcp-allow') }
  }
  const list = (c: FakeClient) => c.store.getState().threads.find((t) => t.id === 'trip')?.session_opts?.mcp_allow
  const patches = (c: FakeClient) => c.sent.filter((f) => f.type === 'config.patch')

  describe('the MCP servers control', () => {
    it('starts off with no list, and says what that means', async () => {
      const { box } = await mount()
      expect(
        (within(box).getByRole('switch', { name: 'Limit tools' }) as HTMLElement).getAttribute('aria-checked'),
      ).toBe('false')
      expect(box.textContent).toMatch(/this thread’s agent gets the tools it normally has/)
      expect(within(box).queryByLabelText('Add a tool')).toBeNull()
    })

    it('turning it on saves an empty list (talos-app only); turning it off removes the list', async () => {
      const { client, box } = await mount()
      await userEvent.click(within(box).getByRole('switch', { name: 'Limit tools' }))
      await waitFor(() => expect(list(client)).toEqual([]))
      expect(box.textContent).toMatch(/Only Talos and the tools you add here/)
      await userEvent.click(within(box).getByRole('switch', { name: 'Limit tools' }))
      await waitFor(() => expect(list(client)).toBeUndefined())
      expect(patches(client)).toHaveLength(2)
      // off is a null, not an omitted key: a patch that only leaves a key out keeps it (an old client must not wipe the list)
      const sent = (patches(client).at(-1) as unknown as { patch: { threads: ThreadT[] } }).patch.threads
      const tripOpts = (sent.find((t) => t.id === 'trip') as ThreadT).session_opts as Record<string, unknown>
      expect(tripOpts.mcp_allow).toBeNull()
    })

    it('adds servers by name and removes them, one signed patch each', async () => {
      const { client, box } = await mount({ mcp_allow: ['github'] })
      expect(within(box).getByRole('list', { name: 'Allowed tools' }).textContent).toMatch(/github/)
      const add = within(box).getByLabelText('Add a tool')
      await userEvent.type(add, 'slack{Enter}')
      await waitFor(() => expect(list(client)).toEqual(['github', 'slack']))
      await userEvent.click(within(box).getByRole('button', { name: 'Remove github' }))
      await waitFor(() => expect(list(client)).toEqual(['slack']))
      expect((patches(client).at(-1) as { osig?: string }).osig).toBeTruthy()
    })

    it('refuses a duplicate, talos-app and a bad name in words, and sends nothing', async () => {
      const { client, box } = await mount({ mcp_allow: ['github'] })
      const add = within(box).getByLabelText('Add a tool')
      for (const [text, said] of [
        ['github', /already on the list/],
        ['talos-app', /always allowed/],
        ['a,b', /up to 80 characters/],
        ['claude.ai Gmail', /can't be given to a thread's own session/],
        ['Claude.ai Gmail', /can't be given to a thread's own session/],
      ] as const) {
        await userEvent.clear(add)
        await userEvent.type(add, `${text}{Enter}`)
        expect((await within(box).findByRole('alert')).textContent).toMatch(said)
      }
      expect(patches(client)).toHaveLength(0)
    })

    it('is read-only with the Mac offline', async () => {
      const { client, box } = await mount({ mcp_allow: ['github'] })
      act(() => client.store.setState((s) => ({ ...s, presence: { ...s.presence, bridge_online: false } })))
      expect((within(box).getByRole('switch', { name: 'Limit tools' }) as HTMLButtonElement).disabled).toBe(true)
      expect((within(box).getByLabelText('Add a tool') as HTMLInputElement).disabled).toBe(true)
      expect((within(box).getByRole('button', { name: 'Remove github' }) as HTMLButtonElement).disabled).toBe(true)
    })

    it("a refusal from the Mac leaves the saved list showing, in the Mac's words", async () => {
      const { client, box } = await mount({ mcp_allow: ['github'] })
      client.failNextPatchWith('thread_session_refused', 'thread "trip": those session settings are not valid')
      await userEvent.type(within(box).getByLabelText('Add a tool'), 'slack{Enter}')
      expect((await screen.findAllByRole('alert')).map((a) => a.textContent).join(' ')).toMatch(/Your Mac said no/)
      expect(list(client)).toEqual(['github'])
    })
  })
})

// A sub-thread's session runs with its parent's model, effort, folder and MCP list unless it sets its own: the Settings
// and Tools tabs say so, instead of "Same as the main agent" and "no tool limit".
describe('subthread inherit shown', () => {
  afterEach(cleanup)

  const base = { kind: 'fixed', notify: 'all', archived: false, created_at: '2026-10-28T00:00:00.000Z' } as const
  const work: ThreadT = {
    ...base,
    id: 'work',
    name: 'Work',
    order: 2,
    session: 'dedicated',
    session_opts: { model: 'opus', effort: 'high', cwd: '/tmp/work', idle_park_min: 30, mcp_allow: ['github'] },
  }
  const sub: ThreadT = { ...base, id: 'bugs', name: 'Bugs', order: 3, session: 'dedicated', parent_id: 'work' }
  const status: WorkersStatusT = {
    supported: true,
    supervisor_online: true,
    threads: [{ thread_id: 'bugs', state: 'live' }],
    governor: { state: 'ok' },
    at: '2026-10-30T00:00:00.000Z',
  }

  async function mount(tab: 'own' | 'tools') {
    const client: FakeClient = setup()
    const cur = client.store.getState().config as AgentConfigT
    const next = AgentConfig.parse({
      ...cur,
      dedicated: { enabled: true },
      session_models: ['default', 'opus', 'sonnet'],
      threads: [...cur.threads, work, sub],
    })
    client.store.setState({
      config: next,
      threads: next.threads,
      presence: {
        ...client.store.getState().presence,
        features: [...(client.store.getState().presence.features ?? []), THREAD_SESSIONS_FEATURE],
      },
    })
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <LiveSubthreadInherit tab={tab} />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    await act(async () => client.emit('workers.status', { status }))
    return client
  }

  describe('a sub-thread shows what it inherits', () => {
    it('the folder shows the parent’s value, labelled, with no model choice here', async () => {
      await mount('own')
      expect(screen.queryByLabelText('Model')).toBeNull()
      expect(screen.queryByLabelText('How long it thinks')).toBeNull()
      expect(screen.getByTestId('own-session-options').textContent).toContain('"work" folder')
    })

    it('the Tools tab shows the parent’s list instead of "no limit"', async () => {
      await mount('tools')
      const box = await screen.findByTestId('mcp-allow')
      expect(box.textContent).toContain('github')
      expect(box.textContent).not.toContain('gets the tools it normally has')
    })

    it('turning the limit on starts from the parent’s list, not an empty one', async () => {
      const client = await mount('tools')
      await userEvent.click(await screen.findByRole('switch', { name: 'Limit tools' }))
      await act(async () => {})
      const t = client.store.getState().threads.find((x) => x.id === 'bugs')
      expect(t?.session_opts?.mcp_allow).toEqual(['github'])
    })
  })
})

// #1787: a thread without its own agent says where Main's tools are listed, and the link goes there.
describe('tools tab link', () => {
  afterEach(cleanup)

  describe('the Tools tab of a thread that uses the main session', () => {
    it("points at the list of Main's tools, not at the webhook list", () => {
      const client = setup()
      const thread = client.store.getState().threads[0]
      render(
        <StorageProvider storage={createMemoryStorage()}>
          <ClientProvider client={client}>
            <MemoryRouter>
              <ToolsTab thread={thread} />
            </MemoryRouter>
          </ClientProvider>
        </StorageProvider>,
      )
      const link = screen.getByRole('link') as HTMLAnchorElement
      expect(link.getAttribute('href')).toBe('/settings/advanced?section=session')
      expect(document.body.textContent).not.toMatch(/Integrations/)
    })
  })
})
