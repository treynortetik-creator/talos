import {
  AgentConfig,
  type AgentConfigT,
  type SessionInventoryT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
} from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { type ControllerOptions, getSessionController } from '../../src/features/session/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

// SDK Main's `/` list is the session's own: a skill or custom command the SDK lists is in the picker, and picking or typing it
// is a signed type_command (the bridge types it into the SDK stream), never a plain message for the inbox.
describe('sdk main slash', () => {
  afterEach(cleanup)

  const row = (name: string, source: 'builtin' | 'user' | 'plugin', route: 'control' | 'message' | 'local_only') => ({
    name,
    description: `${name} words`,
    source,
    route,
  })
  const listOf = (...rows: ReturnType<typeof row>[]): SessionInventoryT => ({
    commands: rows,
    models: [],
    efforts: [],
    mcp_servers: [],
    plugins: [],
    at: new Date().toISOString(),
  })
  const stateOf = (source: 'hooks' | 'mod', capabilities: string[] = ['compact']) =>
    ({
      session_id: 'main-session',
      ...(source === 'hooks' ? { scope: 'main' as const } : {}),
      source,
      busy: false,
      capabilities,
      rate_limits: [],
      surfaces: [],
      at: new Date().toISOString(),
    }) as never

  /** A composer for thread "general" with SDK Main live (hooks-sourced state, no mod) or, for the contrast, a tmux Main. */
  function mount(main: 'sdk' | 'tmux' = 'sdk', capabilities?: string[]) {
    const client = setup({ mod: 'absent' })
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <Composer threadId="general" />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    const emit = async (inv: SessionInventoryT) => {
      client.emit('session.inventory', { inventory: inv })
      await act(async () => {})
    }
    client.emit('session.state', { state: stateOf(main === 'sdk' ? 'hooks' : 'mod', capabilities) })
    return { client, emit }
  }
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const controls = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'session.control')
  const messages = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'message')
  const MINE = listOf(row('compact', 'builtin', 'control'), row('mine-this', 'user', 'message'))

  describe('the / picker on SDK Main', () => {
    it('Enter never runs a name that is only close to what was typed: it goes in the box first (#1668)', async () => {
      const { client, emit } = mount()
      await act(async () => {})
      await emit(MINE)
      await userEvent.type(box(), '/comapct')
      const opt = (await screen.findByText('/compact')).closest('[role=option]') as HTMLElement
      expect(opt.getAttribute('aria-selected')).toBe('false')
      await userEvent.keyboard('{ArrowDown}{Enter}')
      expect(box().value).toBe('/compact')
      await act(async () => {})
      expect(controls(client)).toHaveLength(0)
      await userEvent.keyboard('{Enter}')
      await waitFor(() => expect(controls(client)).toHaveLength(1))
      expect(messages(client)).toHaveLength(0)
    })
  })

  describe('built-ins an SDK session cannot run (#1626)', () => {
    it('keeps an unavailable built-in in the box instead of sending it', async () => {
      const text = '/theme dark'
      const { client, emit } = mount()
      await act(async () => {})
      await emit(MINE)
      const run = getSessionController(client).typed('general', text)
      expect(run).not.toBeNull()
      expect(await run?.()).toMatchObject({ kind: 'error', local: true, code: 'command_changed' })
      await userEvent.type(box(), `${text}{Enter}`)
      await act(async () => {})
      expect(messages(client)).toHaveLength(0)
      expect(controls(client)).toHaveLength(0)
      expect(box().value).toBe(text)
    })
  })
})

// An SDK thread's own `/` list: when the bridge sends `session.thread_inventory` for a thread with its own session, the composer's picker in that
// thread shows it (skills and custom commands too), and picking or typing a skill is a signed type_command, never inbox text. A thread that got no
// list (an older bridge or relay, or a session that is not SDK) keeps today's fixed list of built-ins and sends a skill as it did.
describe('sdk thread slash', () => {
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
    runtime: 'sdk',
  }
  const row = (name: string, source: 'builtin' | 'user' | 'plugin', route: 'control' | 'message' | 'local_only') => ({
    name,
    description: `${name} words`,
    source,
    route,
  })
  const listOf = (...rows: ReturnType<typeof row>[]): SessionInventoryT => ({
    commands: rows,
    models: [],
    efforts: [],
    mcp_servers: [],
    plugins: [],
    at: new Date().toISOString(),
  })
  const THREAD_LIST = listOf(row('compact', 'builtin', 'control'), row('trip-skill', 'user', 'message'))

  /** A composer for thread "trip", which has its own session. */
  function mount(opts?: ControllerOptions) {
    const client = setup({ mod: 'absent' })
    const cur = client.store.getState().config as AgentConfigT
    const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip], dedicated: { enabled: true } })
    const presence = client.store.getState().presence
    client.store.setState({
      config: next,
      threads: next.threads,
      presence: { ...presence, features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE] },
    })
    getSessionController(client, opts).start()
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <Composer threadId="trip" />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    const emit = async (inv: SessionInventoryT, thread = 'trip') => {
      await act(async () => {}) // the fake hands a new ready listener its first `ready` a moment after the page mounts: let it land first
      await act(async () => client.emit('session.thread_inventory', { thread_id: thread, inventory: inv }))
      await act(async () => {})
    }
    const setRuntime = async (runtime: 'sdk' | 'cli') => {
      const config = client.store.getState().config as AgentConfigT
      const next = AgentConfig.parse({
        ...config,
        threads: config.threads.map((th) => (th.id === 'trip' ? { ...th, runtime } : th)),
      })
      await act(async () => client.store.setState({ config: next, threads: next.threads }))
    }
    const reconnect = async () => {
      const s = client.store.getState()
      await act(async () =>
        client.emit('ready', {
          session_id: 'sess_2',
          policy: { max_frame_bytes: 262144, ping_ms: 25000 },
          server_seq: 0,
          presence: s.presence,
        }),
      )
    }
    return { client, emit, setRuntime, reconnect }
  }
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const controls = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'session.control')
  const messages = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'message')

  describe('the / picker in an SDK thread', () => {
    it('neither "/" nor the first letters of a command left out of the list can clear the chat', async () => {
      const { client, emit } = mount()
      await emit(listOf(...['clear', 'compact', 'recap'].map((n) => row(n, 'builtin', 'control'))))
      await userEvent.type(box(), '/{Enter}')
      await act(async () => {})
      expect(controls(client)).toHaveLength(0)
      expect(messages(client)).toHaveLength(0)
      await userEvent.type(box(), 'r{Enter}')
      await waitFor(() => expect(controls(client)).toHaveLength(1))
      expect(JSON.stringify(controls(client)[0])).toContain('recap')
    })

    it('picking the skill sends a signed type_command, and no message', async () => {
      const { client, emit } = mount()
      await emit(THREAD_LIST)
      await userEvent.type(box(), '/trip')
      await userEvent.keyboard('{Enter}')
      await waitFor(() => expect(controls(client)).toHaveLength(1))
      expect(controls(client)[0]).toMatchObject({
        thread_id: 'trip',
        action: 'type_command',
        command: 'trip-skill',
        source: 'user',
      })
      expect(messages(client)).toHaveLength(0)
    })
  })
})
