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
    it('shows a failed talos-app row with the warning tone and no switch', () => {
      mount({ servers: own('failed') })
      const r = row('talos-app')
      expect(r.textContent).toContain('Failed')
      expect(within(r).getByText('Failed').className).toContain('text-warn')
      expect(within(r).queryByRole('switch')).toBeNull()
      expect(within(r).queryByRole('button')).toBeNull()
      expect(r.textContent).toContain('always on')
      expect(r.textContent).toMatch(/can.t be turned off/)
    })
    it('shows a pending talos-app row in the neutral tone, with no switch', () => {
      mount({ servers: own('pending') })
      const r = row('talos-app')
      expect(within(r).getByText('Starting').className).not.toContain('text-warn')
      expect(within(r).queryByRole('switch')).toBeNull()
    })
    it('shows a needs-auth talos-app row without a Sign in button', () => {
      mount({ servers: own('needs-auth') })
      expect(within(row('talos-app')).queryByRole('button')).toBeNull()
    })
    it('still gives other servers their switch, and a click on talos-app sends nothing', () => {
      const { ctl } = mount({ servers: own('connected') })
      const run = vi.spyOn(ctl, 'runPalette')
      expect(within(row('notes')).getByRole('switch')).toBeTruthy()
      fireEvent.click(row('talos-app'))
      fireEvent.keyDown(row('talos-app'), { key: ' ' })
      expect(run).not.toHaveBeenCalled()
    })
  })

  it('shows the Claude account connectors in their own group, apart from the servers of this Mac', () => {
    mount({ servers })
    const own = screen.getByTestId('mcp-group-own')
    const account = screen.getByTestId('mcp-group-account')
    expect(within(account).getByRole('heading').textContent).toBe('From your Claude account')
    for (const n of ['notes', 'calendar', 'files', 'search', 'broken']) expect(within(own).getByText(n)).toBeTruthy()
    for (const n of ['claude.ai Docs', 'claude.ai Mail']) expect(within(account).getByText(n)).toBeTruthy()
    expect(within(own).queryByText('claude.ai Docs')).toBeNull()
  })

  it('says each status in plain words and the tool count when it is known', () => {
    mount({ servers })
    expect(row('notes').textContent).toContain('Connected')
    expect(row('notes').textContent).toContain('3 actions')
    expect(row('calendar').textContent).toContain('Needs sign-in')
    expect(row('files').textContent).toContain('Off')
    expect(row('search').textContent).toContain('Starting')
    expect(row('broken').textContent).toContain('Failed')
    expect(row('calendar').textContent).not.toMatch(/\d actions?/)
    expect(row('claude.ai Docs').textContent).toContain('1 action')
  })

  it('uses no jargon in its words', () => {
    mount({ servers })
    expect(screen.getByTestId('mcp-sdk-tools').textContent).not.toMatch(/mcp/i)
  })

  it('Sign in shows only for a server that needs one, and calls startMcpSignIn with its name', () => {
    mount({ servers })
    expect(within(row('notes')).queryByRole('button', { name: 'Sign in' })).toBeNull()
    expect(within(row('claude.ai Mail')).queryByRole('button', { name: 'Sign in' })).toBeNull()
    fireEvent.click(within(row('calendar')).getByRole('button', { name: 'Sign in' }))
    expect(startMcpSignIn).toHaveBeenCalledExactlyOnceWith('calendar')
  })

  it('Sign in shows the words of a start that did not go through', async () => {
    startMcpSignIn.mockResolvedValueOnce({ ok: false, why: 'Not signed in on this phone.' })
    mount({ servers })
    fireEvent.click(within(row('calendar')).getByRole('button', { name: 'Sign in' }))
    expect(await within(row('calendar')).findByText('Not signed in on this phone.')).toBeTruthy()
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

  it('a session.mcp_servers frame fills the tab, and an empty one empties it', async () => {
    const { client } = mount({})
    expect(screen.getByText('No tools listed.')).toBeTruthy()
    await act(async () => {
      client.emit('session.mcp_servers', {
        servers: [{ name: 'notes', status: 'connected', scope: 'user', tools: 2 }],
        at: '2026-12-01T10:00:00.000Z',
      })
    })
    expect(await screen.findByText('notes')).toBeTruthy()
    await act(async () => {
      client.emit('session.mcp_servers', { servers: [], at: '2026-12-01T10:00:05.000Z' })
    })
    expect(screen.getByText('No tools listed.')).toBeTruthy()
  })

  it('a new list from the bridge replaces the old one', async () => {
    const { ctl } = mount({ servers })
    await act(async () => ctl.store.setState({ mcpServers: [{ name: 'only', status: 'connected', scope: 'user' }] }))
    expect(screen.queryByText('notes')).toBeNull()
    expect(screen.getByText('only')).toBeTruthy()
    expect(screen.queryByTestId('mcp-group-account')).toBeNull()
  })
})

describe('Tools tab on a thread with its own session', () => {
  it('does not show Main’s list or a switch there; it shows the inventory view instead', () => {
    mount({
      servers,
      worker: true,
      thread: 'trip',
      inventory: inventory([{ name: 'files', tools: 2, status: 'connected' }]),
    })
    expect(screen.queryByTestId('mcp-sdk-tools')).toBeNull()
    expect(screen.queryByText('calendar')).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.getByText('files')).toBeTruthy()
  })
  it('a thread Main answers still gets the list, in the same config', () => {
    mount({ servers, worker: true, thread: 'general' })
    expect(screen.getByTestId('mcp-sdk-tools')).toBeTruthy()
  })
})

describe('Tools tab on a tmux Main', () => {
  it('still lists the mod inventory when no server list came', () => {
    mount({ inventory: inventory([{ name: 'files', tools: 2, status: 'connected' }]) })
    expect(screen.getByText('files')).toBeTruthy()
    expect(screen.getByText('2 actions')).toBeTruthy()
    expect(screen.getByText('Connected')).toBeTruthy()
    expect(screen.queryByTestId('mcp-sdk-tools')).toBeNull()
  })
  it('says there are none when there is nothing at all', () => {
    mount({})
    expect(screen.getByText('No tools listed.')).toBeTruthy()
  })
})
