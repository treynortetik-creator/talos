import {
  AgentConfig,
  type AgentConfigT,
  FIXED_BUILTINS,
  type InventoryCommandT,
  type SessionInventoryT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
} from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { commandBlock, filterCommands } from '../../src/features/session/logic.ts'
import {
  type ControllerOptions,
  createSessionController,
  getSessionController,
} from '../../src/features/session/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

// The `/` list's matching rule (T3-style): only after a "/", on the name alone, prefix matches first, then the rest.
describe('filter commands', () => {
  const c = (name: string, source: InventoryCommandT['source'] = 'builtin', description = ''): InventoryCommandT => ({
    name,
    description,
    source,
    route: source === 'builtin' ? 'control' : 'message',
  })

  // a realistic list: built-ins, a skill whose name holds "comp", and rows whose DESCRIPTION holds it
  const LIST: InventoryCommandT[] = [
    c('clear', 'builtin', 'Start a new conversation'),
    c('autocompact', 'user', 'Compact on a schedule'),
    c('compact', 'builtin', 'Free context by summarising'),
    c('context', 'builtin', 'Show context usage; compare windows'),
    c('config', 'builtin', 'Open the settings and compare options'),
    c('release-notes', 'user', 'Draft notes, composed from merged PRs'),
    c('frontend-design:polish', 'plugin', 'Polish a UI'),
  ]
  const names = (q: string) => filterCommands(LIST, q).map((x) => x.name)

  describe('filterCommands', () => {
    it('"/comp" lists exactly /compact and /autocompact, prefix first, never a row whose description holds it', () => {
      expect(names('/comp')).toEqual(['compact', 'autocompact'])
    })
    it('the name itself comes first, whatever the list order: Enter on "/review" never runs "/review-pr"', () => {
      const list = [
        c('review-pr', 'user'),
        c('x-review'),
        c('Review', 'plugin'),
        c('review', 'user'),
        c('review', 'plugin'),
      ]
      const rows = (q: string, limit?: number) => filterCommands(list, q, limit).map((x) => `${x.source}:${x.name}`)
      expect(rows('/review')).toEqual([
        'user:review',
        'plugin:review',
        'plugin:Review',
        'user:review-pr',
        'builtin:x-review',
      ])
      expect(rows('/Review')[0]).toBe('plugin:Review')
      expect(rows('/review', 1)).toEqual(['user:review'])
      expect(rows('/revie')[0]).toBe('user:review-pr')
    })
  })

  describe('how a command row runs', () => {
    it('a built-in the mod does not run is typed with the mod online too, and is never disabled or refused', () => {
      const permissions: InventoryCommandT = { ...c('permissions'), route: 'local_only' }
      for (const online of [true, false])
        expect(commandBlock(permissions, online)).toEqual({
          disabled: false,
          reason: '',
          badge: 'Typed in for you',
          warning: '',
        })
    })
  })
})

// SDK Main's `/` list is the session's own: a skill or custom command the SDK lists is in the picker, and picking or typing it
// is a signed type_command (the bridge types it into the SDK stream), never a plain message for the inbox.
describe('sdk main slash', () => {
  afterEach(cleanup)

  const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))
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
      await wait()
    }
    client.emit('session.state', { state: stateOf(main === 'sdk' ? 'hooks' : 'mod', capabilities) })
    return { client, emit }
  }
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const controls = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'session.control')
  const messages = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'message')
  const MINE = listOf(row('compact', 'builtin', 'control'), row('mine-this', 'user', 'message'))

  describe('the / picker on SDK Main', () => {
    it('lists a skill the SDK lists by a readable name', async () => {
      const { emit } = mount()
      await wait()
      await emit(MINE)
      await userEvent.type(box(), '/mine')
      const opt = (await screen.findByText('/mine-this')).closest('[role=option]') as HTMLElement
      expect(opt.textContent).toContain('Mine this')
    })

    it('picking it sends a signed type_command, and no message', async () => {
      const { client, emit } = mount()
      await wait()
      await emit(MINE)
      await userEvent.type(box(), '/mine')
      await userEvent.keyboard('{Enter}')
      await waitFor(() => expect(controls(client)).toHaveLength(1))
      expect(controls(client)[0]).toMatchObject({ action: 'type_command', command: 'mine-this', source: 'user' })
      expect(messages(client)).toHaveLength(0)
    })

    it('Enter never runs a name that is only close to what was typed: it goes in the box first (#1668)', async () => {
      const { client, emit } = mount()
      await wait()
      await emit(MINE)
      await userEvent.type(box(), '/comapct')
      const opt = (await screen.findByText('/compact')).closest('[role=option]') as HTMLElement
      expect(opt.getAttribute('aria-selected')).toBe('false')
      await userEvent.keyboard('{ArrowDown}{Enter}')
      expect(box().value).toBe('/compact')
      await wait()
      expect(controls(client)).toHaveLength(0)
      await userEvent.keyboard('{Enter}')
      await waitFor(() => expect(controls(client)).toHaveLength(1))
      expect(messages(client)).toHaveLength(0)
    })

    it('typing it with an argument sends the same type_command with the argument', async () => {
      const { client, emit } = mount()
      await wait()
      await emit(MINE)
      await userEvent.type(box(), '/mine-this the report')
      await userEvent.keyboard('{Escape}{Enter}')
      await waitFor(() => expect(controls(client)).toHaveLength(1))
      expect(controls(client)[0]).toMatchObject({ action: 'type_command', command: 'mine-this', args: 'the report' })
      expect(messages(client)).toHaveLength(0)
    })

    it('a name the SDK does not list is a plain message, as before', async () => {
      const { client, emit } = mount()
      await wait()
      await emit(MINE)
      await userEvent.type(box(), '/not-listed hello{Enter}')
      await waitFor(() => expect(messages(client)).toHaveLength(1))
      expect(controls(client)).toHaveLength(0)
    })
  })

  describe('built-ins an SDK session cannot run (#1626)', () => {
    it.each([
      ['/status', "/status isn't available in this session. Type / to see the commands it has."],
      ['/theme dark', "/theme isn't available in this session. Type / to see the commands it has."],
      ['/logout', '/logout needs the terminal. Open the terminal for this.'],
    ])('%s typed by hand is answered on the spot and never sent to the agent as text', async (text, said) => {
      const { client, emit } = mount()
      await wait()
      await emit(MINE)
      const run = getSessionController(client).typed('general', text)
      expect(run).not.toBeNull()
      expect(await run?.()).toMatchObject({ kind: 'error', local: true, code: 'command_changed', text: said })
      await userEvent.type(box(), `${text}{Enter}`)
      await wait()
      expect(messages(client)).toHaveLength(0)
      expect(controls(client)).toHaveLength(0)
      expect(box().value).toBe(text)
    })
  })

  describe('a built-in the list leaves out, typed by hand, whatever Main can do right now (#1626)', () => {
    // every fixed built-in an SDK session answered "isn't available" to, and the ones its own list holds but nothing runs
    const LEFT_OUT =
      'add-dir agents bug export help hooks ide login logout memory permissions plugin release-notes resume rewind status statusline terminal-setup theme vim focus workflow-launch-exec __remote-workflow'.split(
        ' ',
      )
    const RUNS = FIXED_BUILTINS.map((c) => c.name).filter((name) => !LEFT_OUT.includes(name))
    const LIST = listOf(...RUNS.map((name) => row(name, 'builtin', 'local_only')), row('mine-this', 'user', 'message'))

    it.each([
      ['sdk', ['compact']],
      ['sdk', ['stop']],
      ['sdk', []],
      ['tmux', []],
    ] as const)(
      '%s Main with capabilities %j: each one is refused in words, with and without arguments',
      async (main, caps) => {
        const { client, emit } = mount(main, [...caps])
        await wait()
        await emit(LIST)
        for (const name of LEFT_OUT)
          for (const text of [`/${name}`, `/${name} some words`]) {
            const run = getSessionController(client).typed('general', text)
            expect(run, text).not.toBeNull()
            expect(await run?.(), text).toMatchObject({ kind: 'error', local: true, code: 'command_changed' })
          }
        await userEvent.type(box(), '/status{Enter}')
        await wait()
        expect(messages(client)).toHaveLength(0)
        expect(controls(client)).toHaveLength(0)
        expect(box().value).toBe('/status')
      },
    )
  })
})

// An SDK thread's own `/` list: when the bridge sends `session.thread_inventory` for a thread with its own session, the composer's picker in that
// thread shows it (skills and custom commands too), and picking or typing a skill is a signed type_command, never inbox text. A thread that got no
// list (an older bridge or relay, or a session that is not SDK) keeps today's fixed list of built-ins and sends a skill as it did.
describe('sdk thread slash', () => {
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
})

// Regression tests for the Claude Code session controls in the web app; each test names the bug it guards.
describe('review c3', () => {
  afterEach(cleanup)
  const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

  describe('R4: a result that lands after the phone gave up still shows', () => {
    // Phone 20 s < bridge 45 s backstop < a real compaction. A compact that finishes at 30 s says "The Mac did not answer"
    // forever, and the real "Compacted." is dropped by settle().
    it('a late ok result replaces "The Mac did not answer"', async () => {
      const client = setup()
      const ctl = createSessionController(client, { timeoutMs: 40 })
      ctl.start()
      await wait()
      client.session.mute(true)
      const o = await ctl.compact('general')
      expect(o).toMatchObject({ kind: 'error', text: 'The Mac did not answer' })
      const sent = client.sent.filter((f) => f.type === 'session.control').at(-1) as { control_id: string }
      client.emit('session.control.result', {
        control_id: sent.control_id,
        ok: true,
        text: 'Compacted.',
        at: new Date().toISOString(),
      })
      await wait()
      expect(ctl.store.getState().last).toMatchObject({ kind: 'ok', text: 'Compacted.' })
    })
  })
})
