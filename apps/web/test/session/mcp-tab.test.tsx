// The Tools tab on an SDK Main: the SDK's server list in two groups, with words, Sign in, the on/off switch and the claude.ai link; and the tmux Main's inventory view, which stays as it was.
import type { McpServerEntryT, SessionInventoryT } from '@talos-app/protocol'
import { AgentConfig, SESSION_TYPE_COMMAND_FEATURE } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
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
      expect(row('talos-app').querySelector('button, [role=switch]')).toBeNull()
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
})
