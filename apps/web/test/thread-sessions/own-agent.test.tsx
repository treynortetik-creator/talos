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

// PR #69 review (Option C WP-OC4, docs/OPTION-C.md): adversarial tests against the real web components and the real
// thread-sessions / session stores, driven through the in-memory fake client (signed owner frames, real merge-patch and
// thread-patch rules). Tests named REVIEW-FAIL assert the correct behaviour and fail on fe43b0d; the rest document what
// holds.
describe('Thread sessions', () => {
  afterEach(cleanup)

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
    })

  describe('Own session switch writes config', () => {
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

    it('a refusal (thread_session_refused) is shown and the switch stays off (no optimistic lie)', async () => {
      const client = setup()
      withConfig(client, () => ({ dedicated: { enabled: true } }))
      withFeature(client)
      mount(client, <OwnSession thread={thread(client, 'trip')} />)
      await act(async () => client.emit('workers.status', { status: status() }))
      client.failNextPatchWith('thread_session_refused')
      await click(screen.getByTestId('own-session-switch'))
      expect((await screen.findByRole('alert')).textContent).toBeTruthy()
      expect(screen.getByTestId('own-session-switch').getAttribute('aria-checked')).toBe('false')
      expect(thread(client, 'trip').session ?? 'shared').toBe('shared')
    })
  })

  describe('status', () => {
    it('a thread-scoped state never replaces main in the session store: session.state, ready.thread_session_states, ready.session_state', async () => {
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
      const state = { ...st, session_id: 'w-2', scope: { thread_id: 'trip' } }
      for (const scoped of [{ thread_session_states: [{ thread_id: 'trip', state }] }, { session_state: state }]) {
        client.emit('ready', {
          session_id: 'sess_1',
          policy: { max_frame_bytes: 262144, ping_ms: 25000 },
          server_seq: 0,
          presence: s.presence,
          ...scoped,
        })
        expect(ctl.store.getState().state?.session_id).toBe('main-1')
      }
      stop()
    })
  })

  describe('controls', () => {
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
    it('turning the limit on starts from the parent’s list, not an empty one', async () => {
      const client = await mount('tools')
      await userEvent.click(await screen.findByRole('switch', { name: 'Limit tools' }))
      const bugs = () => client.store.getState().threads.find((x) => x.id === 'bugs')
      await waitFor(() => expect(bugs()?.session_opts?.mcp_allow).toEqual(['github']))
    })
  })
})
