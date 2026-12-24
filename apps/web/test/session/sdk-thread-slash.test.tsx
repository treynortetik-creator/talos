// @vitest-environment jsdom
// An SDK thread's own `/` list: when the bridge sends `session.thread_inventory` for a thread with its own session, the composer's picker in that
// thread shows it (skills and custom commands too), and picking or typing a skill is a signed type_command, never inbox text. A thread that got no
// list (an older bridge or relay, or a session that is not SDK) keeps today's fixed list of built-ins and sends a skill as it did.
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
const MAIN_LIST = listOf(row('compact', 'builtin', 'control'), row('main-skill', 'user', 'message'))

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
    await act(async () => wait()) // the fake hands a new ready listener its first `ready` a moment after the page mounts: let it land first
    await act(async () => client.emit('session.thread_inventory', { thread_id: thread, inventory: inv }))
    await wait()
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
  it('lists the thread’s own skill by a readable name', async () => {
    const { emit } = mount()
    await emit(THREAD_LIST)
    await userEvent.type(box(), '/trip')
    const opt = (await screen.findByText('/trip-skill')).closest('[role=option]') as HTMLElement
    expect(opt.textContent).toContain('Trip skill')
  })

  it('neither "/" nor the first letters of a command left out of the list can clear the chat', async () => {
    const { client, emit } = mount()
    await emit(listOf(...['clear', 'compact', 'recap'].map((n) => row(n, 'builtin', 'control'))))
    await userEvent.type(box(), '/{Enter}')
    await wait()
    expect(controls(client)).toHaveLength(0)
    expect(messages(client)).toHaveLength(0)
    await userEvent.type(box(), 'r{Enter}')
    await waitFor(() => expect(controls(client)).toHaveLength(1))
    expect(JSON.stringify(controls(client)[0])).toContain('recap')
  })

  it('never shows Main’s list in the thread', async () => {
    const { client, emit } = mount()
    await act(async () => client.emit('session.inventory', { inventory: MAIN_LIST }))
    await emit(THREAD_LIST)
    await userEvent.type(box(), '/m')
    await waitFor(() => expect(screen.queryByText('/main-skill')).toBeNull())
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

describe('an SDK thread that got no list keeps today’s behaviour', () => {
  it('a typed "/trip-skill" goes out as a plain message, as before', async () => {
    const { client } = mount()
    await userEvent.type(box(), '/trip-skill hello{Enter}')
    await waitFor(() => expect(messages(client)).toHaveLength(1))
    expect(controls(client)).toHaveLength(0)
  })
})
