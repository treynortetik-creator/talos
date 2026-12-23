// The Tools tab on an SDK Main: the SDK's server list in two groups, with words, Sign in, the on/off switch and the claude.ai link;
// and the tmux Main's inventory view, which stays as it was.
import type { McpServerEntryT, SessionInventoryT } from '@talos-app/protocol'
import { AgentConfig, SESSION_TYPE_COMMAND_FEATURE } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const openExternal = vi.fn((_url: string) => true)
vi.mock('../../src/lib/platform.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/platform.ts')>()),
  getPlatform: () => ({ openExternal }),
}))
const startMcpSignIn = vi.fn(
  async (_s: string): Promise<{ ok: boolean; why: string; url?: string }> => ({ ok: true, why: '' }),
)
vi.mock('../../src/features/mcp-signin', () => ({ startMcpSignIn: (s: string) => startMcpSignIn(s) }))

import { McpTab } from '../../src/features/session/McpTab.tsx'
import { getSessionController } from '../../src/features/session/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)
beforeEach(() => {
  openExternal.mockClear()
  startMcpSignIn.mockClear()
})

const inventory = (mcp: SessionInventoryT['mcp_servers']): SessionInventoryT =>
  ({
    commands: [],
    models: [],
    efforts: [],
    mcp_servers: mcp,
    plugins: [],
    at: '2026-11-26T15:00:00.000Z',
  }) as SessionInventoryT

function mount(
  opts: { servers?: McpServerEntryT[]; inventory?: SessionInventoryT; thread?: string; worker?: boolean } = {},
) {
  const client = setup({})
  if (opts.worker) {
    const cur = client.store.getState().config!
    const trip = { ...cur.threads[0]!, id: 'trip', name: 'Trip', kind: 'fixed' as const, session: 'dedicated' as const }
    const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip], dedicated: { enabled: true } })
    client.store.setState({ config: next, threads: next.threads })
  }
  client.store.setState((s) => ({
    ...s,
    presence: { ...s.presence, features: [SESSION_TYPE_COMMAND_FEATURE] } as typeof s.presence,
  }))
  const ctl = getSessionController(client)
  if (opts.servers) ctl.store.setState({ mcpServers: opts.servers })
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <McpTab inventory={opts.inventory} threadId={opts.thread ?? 'general'} />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return { client, ctl }
}

const servers: McpServerEntryT[] = [
  { name: 'notes', status: 'connected', scope: 'user', tools: 3 },
  { name: 'calendar', status: 'needs-auth', scope: 'user' },
  { name: 'files', status: 'disabled', scope: 'project' },
  { name: 'search', status: 'pending', scope: 'user' },
  { name: 'broken', status: 'failed', scope: 'user' },
  { name: 'claude.ai Docs', status: 'connected', scope: 'claudeai', tools: 1 },
  { name: 'claude.ai Mail', status: 'needs-auth', scope: 'claudeai' },
]
const row = (name: string) => screen.getByText(name).closest('[data-testid="mcp-row"]') as HTMLElement

describe('Tools tab on an SDK Main', () => {
  describe("Talos's own server (#1887)", () => {
    const own = (status: McpServerEntryT['status']): McpServerEntryT[] => [
      { name: 'talos-app', status, scope: 'project' },
      ...servers,
    ]
    it('still gives other servers their switch, and a click on talos-app sends nothing', () => {
      const { ctl } = mount({ servers: own('connected') })
      const run = vi.spyOn(ctl, 'runPalette')
      expect(within(row('notes')).getByRole('switch')).toBeTruthy()
      fireEvent.click(row('talos-app'))
      fireEvent.keyDown(row('talos-app'), { key: ' ' })
      expect(run).not.toHaveBeenCalled()
    })
  })

  it('Sign in shows only for a server that needs one, and calls startMcpSignIn with its name', () => {
    mount({ servers })
    expect(within(row('notes')).queryByRole('button', { name: 'Sign in' })).toBeNull()
    expect(within(row('claude.ai Mail')).queryByRole('button', { name: 'Sign in' })).toBeNull()
    fireEvent.click(within(row('calendar')).getByRole('button', { name: 'Sign in' }))
    expect(startMcpSignIn).toHaveBeenCalledExactlyOnceWith('calendar')
  })

  it('a connector that is not connected links to claude.ai and opens it outside; a connected one has no link', () => {
    mount({ servers })
    const link = within(row('claude.ai Mail')).getByRole('link', { name: 'Connect on claude.ai' })
    expect(link.getAttribute('href')).toBe('https://claude.ai/settings/connectors')
    expect(link.getAttribute('rel')).toContain('noopener')
    fireEvent.click(link)
    expect(openExternal).toHaveBeenCalledWith('https://claude.ai/settings/connectors')
    expect(within(row('claude.ai Docs')).queryByRole('link')).toBeNull()
    expect(within(row('claude.ai Mail')).queryByRole('switch')).toBeNull() // Talos cannot turn those off or on
  })

  it('the switch reflects on and off, and a flip sends the existing /mcp disable and enable', async () => {
    const { client, ctl } = mount({ servers })
    expect(within(row('notes')).getByRole('switch').getAttribute('aria-checked')).toBe('true')
    expect(within(row('files')).getByRole('switch').getAttribute('aria-checked')).toBe('false')
    await act(async () => {
      fireEvent.click(within(row('notes')).getByRole('switch'))
    })
    await waitFor(() => expect(client.sent.some((f) => f.type === 'session.control')).toBe(true))
    // the scripted fake session sends the mod's inventory after a first control; an SDK Main never has one
    await act(async () => ctl.store.setState({ inventory: undefined }))
    await act(async () => {
      fireEvent.click(within(row('files')).getByRole('switch'))
    })
    await waitFor(() => expect(client.sent.filter((f) => f.type === 'session.control')).toHaveLength(2))
    const sent = client.sent.filter((f) => f.type === 'session.control') as Array<Record<string, unknown>>
    expect(sent.map((f) => [f.action, f.command, f.args])).toEqual([
      ['type_command', 'mcp', 'disable notes'],
      ['type_command', 'mcp', 'enable files'],
    ])
  })
})
