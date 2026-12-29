import {
  AgentConfig,
  type AgentConfigT,
  type SessionInventoryT,
  type SessionStateT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
} from '@talos-app/protocol'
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

// The one place for a chat's model, the first row of the Session panel: it names what is in use, a tap opens the list, a pick goes to the session that answers this chat (Main's command, or the chat's own agent settings), and where nothing could be changed the row only says it.
describe('model row', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const settle = () => act(async () => {})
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

// Settings > Session > Plugins: a line under each enabled plugin that can approve tool calls without asking the phone (a warning, nothing forced off), and the form that asks the bridge for ONE card to add a plugin, shown only when the relay lists plugin-add/1.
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
    it('names that are not plain are refused in words and nothing is sent', async () => {
      const client = mount(inv([]))
      const send = vi.spyOn(client, 'sendOwnerFrame')
      const [a, b] = screen.getAllByRole('textbox') as HTMLInputElement[]
      fireEvent.change(a as HTMLInputElement, { target: { value: 'a;rm -rf' } })
      fireEvent.change(b as HTMLInputElement, { target: { value: 'market' } })
      fireEvent.click(screen.getByTestId('add-plugin-button'))
      expect(screen.getByTestId('add-plugin-said').textContent).toBe(W.badName)
      expect(send).not.toHaveBeenCalled()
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
    it('the panel shows the company spend and limit', async () => {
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
      await waitFor(() => expect(screen.getByTestId('meter-spend').textContent).toContain('$412 of $1,000'))
      const bar = within(screen.getByTestId('meter-spend')).getByRole('progressbar')
      expect(bar.getAttribute('aria-valuenow')).toBe('41')
    })
  })
})
