import {
  AgentConfig,
  type AgentConfigT,
  type SessionInventoryT,
  type SessionStateT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
} from '@talos-app/protocol'
import { agentRowSample, agentsSnapshotSample } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelRow } from '../../src/features/session/ModelRow.tsx'
import { PLUGIN_WEB_WORDS as W } from '../../src/features/session/pluginWords.ts'
import { PluginsTab, SessionPanel } from '../../src/features/session/SessionPanel.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

// The one place for a chat's model, the first row of the Session panel: it names what is in use, a tap opens the list, a pick
// goes to the session that answers this chat (Main's command, or the chat's own agent settings), and where nothing could be
// changed the row only says it.
describe('model row', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 30)))
  const sdkMain = (over: Partial<SessionStateT> = {}): SessionStateT => ({
    session_id: 'main-session',
    scope: 'main',
    source: 'hooks',
    busy: false,
    capabilities: ['compact'],
    model: { id: 'opus' },
    effort: 'high',
    rate_limits: [],
    surfaces: [],
    at: new Date().toISOString(),
    ...over,
  })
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

  async function draw(client: FakeClient, threadId = 'general') {
    render(
      <ClientProvider client={client}>
        <ModelRow threadId={threadId} />
      </ClientProvider>,
    )
    await settle()
  }
  async function onSdkMain(over: Partial<SessionStateT> = {}, threadId = 'general') {
    const client = setup({ mod: 'absent' })
    await draw(client, threadId)
    await act(async () => client.emit('session.state', { state: sdkMain(over) }))
    return client
  }
  /** A chat with its own agent, set to `opts`, on a Mac that can host it. */
  async function onOwnAgent(opts: ThreadT['session_opts'], supported = true, running: unknown[] = []) {
    const client = setup({ mod: 'absent' })
    const cur = client.store.getState().config as AgentConfigT
    const next = AgentConfig.parse({
      ...cur,
      threads: [...cur.threads, { ...trip, ...(opts ? { session_opts: opts } : {}) }],
      dedicated: { enabled: true },
    })
    const presence = client.store.getState().presence
    client.store.setState({
      config: next,
      threads: next.threads,
      presence: { ...presence, features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE] },
    })
    await draw(client, 'trip')
    await act(async () =>
      client.emit('workers.status', {
        status: {
          supported,
          supervisor_online: supported,
          max_live: 3,
          live: 0,
          governor: { state: 'ok' },
          threads: running as never,
          at: new Date().toISOString(),
        },
      } as never),
    )
    return client
  }
  const chip = () => screen.getByRole('button', { name: /^Model/ })
  const controls = (c: FakeClient) => c.sent.filter((f) => f.type === 'session.control')
  const optsOf = (c: FakeClient, id: string) =>
    c.store.getState().config?.threads.find((t) => t.id === id)?.session_opts

  describe('the model row on Main', () => {
    it('one tap opens both lists with the current ones checked, and a pick sends that one command', async () => {
      const client = await onSdkMain()
      await userEvent.click(chip())
      const models = await screen.findByRole('radiogroup', { name: /^Model/ })
      expect(within(models).getByRole('radio', { name: 'Opus' }).getAttribute('aria-checked')).toBe('true')
      const efforts = screen.getByRole('radiogroup', { name: 'How long it thinks' })
      expect(within(efforts).getByRole('radio', { name: 'Long' }).getAttribute('aria-checked')).toBe('true')
      await userEvent.click(within(models).getByRole('radio', { name: 'Sonnet' }))
      await waitFor(() => expect(controls(client)).toHaveLength(1))
      expect(controls(client)[0]).toMatchObject({
        thread_id: 'general',
        action: 'type_command',
        command: 'model',
        args: 'sonnet',
      })
    })

    it('an effort pick sends the level Claude Code knows', async () => {
      const client = await onSdkMain()
      await userEvent.click(chip())
      await userEvent.click(await screen.findByRole('radio', { name: 'Longer' }))
      await waitFor(() => expect(controls(client)).toHaveLength(1))
      expect(controls(client)[0]).toMatchObject({ command: 'effort', args: 'xhigh' })
    })

    it('a tap on exactly what is in use sends nothing; an effort only assumed to be automatic is sent', async () => {
      const client = await onSdkMain()
      await userEvent.click(chip())
      await userEvent.click(await screen.findByRole('radio', { name: 'Opus' }))
      await userEvent.click(screen.getByRole('radio', { name: 'Long' }))
      await settle()
      expect(controls(client)).toHaveLength(0)
      await act(async () => client.emit('session.state', { state: sdkMain({ effort: undefined }) }))
      await userEvent.click(screen.getByRole('radio', { name: 'Automatic (usual for this model)' }))
      await waitFor(() => expect(controls(client)).toHaveLength(1))
      expect(controls(client)[0]).toMatchObject({ command: 'effort', args: 'auto' })
    })
  })

  describe('the model row in a chat with its own agent', () => {
    it('shows that agent’s settings, never Main’s, and saves a pick for this chat only', async () => {
      const client = await onOwnAgent({ model: 'sonnet', effort: 'low', idle_park_min: 45 } as ThreadT['session_opts'])
      await act(async () => client.emit('session.state', { state: sdkMain() }))
      expect(chip().textContent).toBe('Model: Sonnet')
      const others = JSON.stringify(client.store.getState().config?.threads.filter((t) => t.id !== 'trip'))
      await userEvent.click(chip())
      await userEvent.click(await screen.findByRole('radio', { name: 'Haiku' }))
      await waitFor(() => expect(optsOf(client, 'trip')?.model).toBe('haiku'))
      expect(optsOf(client, 'trip')).toMatchObject({ effort: 'low', idle_park_min: 45 })
      await userEvent.click(screen.getByRole('radio', { name: 'Longest' }))
      await waitFor(() => expect(optsOf(client, 'trip')?.effort).toBe('max'))
      expect(JSON.stringify(client.store.getState().config?.threads.filter((t) => t.id !== 'trip'))).toBe(others)
      expect(controls(client)).toHaveLength(0)
    })
  })
})

// Settings > Session > Plugins: a line under each enabled plugin that can approve tool calls without asking the phone (a warning, nothing forced off), and
// the form that asks the bridge for ONE card to add a plugin, shown only when the relay lists plugin-add/1.
describe('plugins tab', () => {
  afterEach(cleanup)

  const inv = (plugins: SessionInventoryT['plugins']): SessionInventoryT =>
    ({
      commands: [],
      models: [],
      efforts: [],
      mcp_servers: [],
      plugins,
      at: '2026-11-26T15:00:00.000Z',
    }) as SessionInventoryT

  function mount(inventory: SessionInventoryT | undefined, bridgeFeatures?: string[]) {
    const client = setup({})
    if (bridgeFeatures)
      client.store.setState((s) => ({
        ...s,
        presence: { ...s.presence, features: bridgeFeatures } as typeof s.presence,
      }))
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <PluginsTab inventory={inventory} />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    return client
  }

  describe('the plugin list', () => {
    it('a line under a plugin the bridge marked as able to approve tool calls, in the table’s words, and only under it; every plugin keeps its badge', () => {
      mount(
        inv([
          { name: 'hooky@m', enabled: true, approves_tool_calls: true },
          { name: 'quiet@m', enabled: true },
          { name: 'off@m', enabled: false },
        ]),
      )
      const lines = screen.getAllByTestId('plugin-approves')
      expect(lines).toHaveLength(1)
      expect(lines[0]?.textContent).toMatch(/without asking/)
      expect(lines[0]?.textContent).toBe(W.approvesLine)
      expect(lines[0]?.closest('li')?.textContent).toContain('hooky@m')
      expect(screen.getAllByText('Enabled')).toHaveLength(2)
      expect(screen.getByText('Off')).toBeTruthy()
    })
  })

  describe('the add form', () => {
    it('is not there when the BRIDGE does not list plugin-add/1', () => {
      mount(inv([]), ['schedules/1'])
      expect(screen.queryByTestId('add-plugin')).toBeNull()
    })

    it('names that are not plain are refused in words and nothing is sent', async () => {
      mount(inv([]))
      const [a, b] = screen.getAllByRole('textbox') as HTMLInputElement[]
      fireEvent.change(a as HTMLInputElement, { target: { value: 'a;rm -rf' } })
      fireEvent.change(b as HTMLInputElement, { target: { value: 'market' } })
      fireEvent.click(screen.getByTestId('add-plugin-button'))
      expect(screen.getByTestId('add-plugin-said').textContent).toBe(W.badName)
    })

    it('a signed request goes out with the names, and the bridge’s answer is shown under the form', async () => {
      const client = mount(inv([]))
      const sent: Array<Record<string, unknown>> = []
      const real = client.sendOwnerFrame?.bind(client)
      client.sendOwnerFrame = async (f: Record<string, unknown>) => {
        sent.push(f)
        return real?.(f as never)
      }
      const [a, b] = screen.getAllByRole('textbox') as HTMLInputElement[]
      fireEvent.change(a as HTMLInputElement, { target: { value: 'notes' } })
      fireEvent.change(b as HTMLInputElement, { target: { value: 'market' } })
      await act(async () => {
        fireEvent.click(screen.getByTestId('add-plugin-button'))
      })
      await waitFor(() =>
        expect(screen.getByTestId('add-plugin-said').textContent).toContain('Asked the owner to add notes@market'),
      )
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ type: 'plugin.add.request', plugin: 'notes', marketplace: 'market' })
    })
  })
})

// The Session panel beside a chat: how full the chat is (with Compact), this week's limit, and helpers only while some are at
// work. The same panel inline in Settings > Advanced also has the agents with their states, the commands, MCP servers and plugins.
describe('session panel sections', () => {
  afterEach(cleanup)

  function mount(inline = false, opts: Parameters<typeof setup>[0] = { agents: 'demo' }) {
    const client = setup(opts)
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <SessionPanel threadId="general" {...(inline ? { inline: true } : {})} />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    return client
  }

  describe('Agents on SDK Main', () => {
    const sdkState = (at: string) =>
      ({
        session_id: 'main-session',
        scope: 'main',
        source: 'hooks',
        busy: false,
        capabilities: ['compact', 'stop'],
        rate_limits: [],
        surfaces: [],
        at,
      }) as never

    it('lists the agent by its name as running, with no agents snapshot, and never says "No agents running."', async () => {
      const client = mount(true, { mod: 'absent' })
      await act(async () => client.emit('session.state', { state: sdkState(new Date().toISOString()) }))
      const row = await screen.findByTestId('agents-sdk-main')
      expect(row.textContent).toMatch(/^Talos/)
      expect(within(row).getByRole('img').getAttribute('aria-label')).toBe('running')
      expect(screen.getByTestId('session-agents').textContent).not.toMatch(/No agents running/)
      expect(screen.queryByTestId('agents-empty')).toBeNull()
    })

    it('no Stop on an SDK Main row once its state lapsed', async () => {
      const client = mount(true, { mod: 'absent' })
      await act(async () => {
        client.emit('session.state', { state: sdkState('2020-01-01T00:00:00.000Z') })
        client.emit('session.agents', {
          agents: agentsSnapshotSample([agentRowSample({ id: 'sub1', title: 'review the diff' })], {
            session_id: 'main-session',
          }),
        })
      })
      const section = await screen.findByTestId('session-agents')
      await userEvent.click(within(section).getByRole('button', { name: /review the diff/ }))
      expect(within(section).queryByTestId('agent-stop')).toBeNull()
    })
  })
})

// The company spend meter's words (features/session/spend.ts) and where they show: the header chip, the Session panel and the
// spoken label. With a spend_limit reading it replaces the weekly figure; without one every look is exactly what it was.
describe('spend meter', () => {
  afterEach(cleanup)

  function mount(ui: React.ReactElement) {
    const client = setup({})
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>{ui}</MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    return client
  }
  const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()

  describe('the panel and the chip', () => {
    it('the panel shows the company limit instead of the weekly meter, with "as of"', async () => {
      const client = mount(<SessionPanel threadId="general" />)
      await screen.findByTestId('meter-week')
      client.session.patch({
        rate_limits: [
          { kind: 'seven_day', percent: 60, resets_at: iso(86_400_000) },
          {
            kind: 'spend_limit',
            percent: 41,
            used_usd: 412,
            limit_usd: 1000,
            period: 'monthly',
            as_of: iso(-3.5 * 60_000), // not on the minute: the panel's clock is up to 5 s behind
          },
        ],
      })
      await waitFor(() =>
        expect(screen.getByTestId('meter-spend').textContent).toContain('$412 of $1,000 this month, as of 3 min ago'),
      )
      const usage = screen.getByTestId('session-usage')
      expect(within(usage).queryByTestId('meter-week')).toBeNull()
      expect(usage.textContent).not.toMatch(/This week/)
      expect(usage.textContent).toMatch(/^Company limit: \$412/)
      const bar = within(screen.getByTestId('meter-spend')).getByRole('progressbar')
      expect(bar.getAttribute('aria-valuenow')).toBe('41')
      expect(bar.getAttribute('aria-valuetext')).toBe('$412 of $1,000 this month, as of 3 min ago')
    })
  })
})
