// The sign-in card a system row offers (features/mcp-signin): the row holds no address; the button sends the signed start, the reply's
// address is opened in a new tab and only then does the paste box show, and the paste box posts the signed complete frame (through the
// client). No real network, no real tab (window.open is a stub).
import { MCP_PASTED_TOO_LONG, MCP_PASTED_WIRE_MAX, MCP_SIGN_IN_FEATURE, type MessageT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { onMcpSignInNote, startMcpSignIn } from '../../src/features/mcp-signin/index.ts'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const PAGE = 'https://auth.example.com/authorize?client_id=x&state=abc'
const row = (action: Record<string, unknown> = {}): MessageT =>
  ({
    id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
    thread_id: 'general',
    author: 'system',
    kind: 'text',
    text: 'Sign in to docs',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-11-26T15:00:00.000Z',
    actions: [{ kind: 'mcp_signin', server: 'docs', ...action }],
  }) as MessageT

type Start = () => Promise<{ ok: boolean; why?: string; url?: string }>
function mount(opts: { listsFeature?: boolean; start?: Start; action?: Record<string, unknown> } = {}) {
  const client = setup({})
  client.store.setState((s) => ({
    ...s,
    presence: {
      ...s.presence,
      features: opts.listsFeature === false ? [] : [...(s.presence.features ?? []), MCP_SIGN_IN_FEATURE],
    },
  }))
  const start = vi.fn(opts.start ?? (async () => ({ ok: true, url: PAGE })))
  const complete = vi.fn(async () => ({ ok: true, status: 'connected' }))
  client.mcpSignIn = { start, complete }
  render(
    <MemoryRouter>
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MetaProvider store={createMetaStore()}>
            <MessageView
              message={row(opts.action)}
              cards={[]}
              inbox={[]}
              onOpenImage={() => {}}
              onOpenItem={() => {}}
            />
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>
    </MemoryRouter>,
  )
  return { start, complete }
}

/** A tab the card opens: the page is put into it once the signed reply has the address. */
function stubTab(blocked = false) {
  const tab = { opener: 'x' as unknown, location: { href: '' }, close: vi.fn() }
  const open = vi.spyOn(window, 'open').mockImplementation(() => (blocked ? null : (tab as unknown as Window)))
  return { tab, open }
}
afterEach(() => vi.restoreAllMocks())

describe('the MCP sign-in card', () => {
  it('holds no address: a button that sends the signed start, and the page address appears only from its reply', async () => {
    const { tab } = stubTab()
    const { start, complete } = mount({ action: { host: 'mcp.example.com' } })
    expect(document.body.innerHTML).not.toContain('auth.example.com')
    expect(screen.getByTestId('mcp-signin-host').textContent).toBe('at mcp.example.com')
    expect(screen.queryByTestId('mcp-signin-paste')).toBeNull() // the box comes with the page
    expect(screen.getByTestId('mcp-signin-open').textContent).toBe('Sign in to docs')
    await userEvent.click(screen.getByTestId('mcp-signin-open'))
    await waitFor(() => expect(start).toHaveBeenCalledWith('docs'))
    await waitFor(() => expect(tab.location.href).toBe(PAGE))
    expect(tab.opener).toBeNull()
    expect(document.body.innerHTML).not.toContain('auth.example.com') // opened in the tab; never put in the page
    expect(screen.getByText('If the page ends on an error, copy the address and paste it here')).toBeTruthy()
    await userEvent.type(screen.getByTestId('mcp-signin-paste'), 'http://localhost:3118/cb?code=a&state=b')
    await userEvent.click(screen.getByTestId('mcp-signin-done'))
    await waitFor(() => expect(complete).toHaveBeenCalledWith('docs', 'http://localhost:3118/cb?code=a&state=b'))
    await waitFor(() =>
      expect(within(screen.getByTestId('mcp-signin-card')).getByRole('status').textContent).toBe('Signed in to docs.'),
    )
  })

  it('a browser that blocks the tab gets a link to the address from the reply, and nothing before it', async () => {
    stubTab(true)
    mount()
    expect(screen.queryByTestId('mcp-signin-link')).toBeNull()
    await userEvent.click(screen.getByTestId('mcp-signin-open'))
    const link = (await screen.findByTestId('mcp-signin-link')) as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe(PAGE)
    expect(link.rel).toContain('noopener')
  })

  it('Done with the box empty sends no address (the page finished on this computer)', async () => {
    stubTab()
    const { complete } = mount()
    await userEvent.click(screen.getByTestId('mcp-signin-open'))
    await userEvent.click(await screen.findByTestId('mcp-signin-done'))
    await waitFor(() => expect(complete).toHaveBeenCalledWith('docs', undefined))
  })

  it('a pasted address over the limit is refused as too long: never cut, never sent, and still there to correct', async () => {
    stubTab()
    const { complete } = mount()
    await userEvent.click(screen.getByTestId('mcp-signin-open'))
    const box = (await screen.findByTestId('mcp-signin-paste')) as HTMLInputElement
    const head = 'http://localhost:3118/cb?state=b&code='
    const edge = head + 'x'.repeat(MCP_PASTED_WIRE_MAX - head.length)
    const long = `${edge}x`
    await userEvent.click(box)
    await userEvent.paste(long)
    await userEvent.click(screen.getByTestId('mcp-signin-done'))
    const note = () => within(screen.getByTestId('mcp-signin-card')).getByRole('status').textContent
    await waitFor(() => expect(note()).toBe(MCP_PASTED_TOO_LONG))
    expect(complete).not.toHaveBeenCalled()
    expect(box.value).toBe(long)
    // the right address goes through on the same card; one at the limit is sent whole, and spaces around it do not count
    await userEvent.clear(box)
    await userEvent.paste(`  ${edge}  `)
    await userEvent.click(screen.getByTestId('mcp-signin-done'))
    await waitFor(() => expect(complete).toHaveBeenCalledWith('docs', edge))
    await waitFor(() => expect(note()).toBe('Signed in to docs.'))
  })

  it('a start that fails shows its words on this card, and opens nothing', async () => {
    const { tab } = stubTab()
    mount({ start: async () => ({ ok: false, why: 'The session has no MCP server called docs.' }) })
    await userEvent.click(screen.getByTestId('mcp-signin-open'))
    await waitFor(() =>
      expect(within(screen.getByTestId('mcp-signin-card')).getByRole('status').textContent).toBe(
        'The session has no MCP server called docs.',
      ),
    )
    expect(tab.close).toHaveBeenCalled()
    expect(screen.queryByTestId('mcp-signin-paste')).toBeNull()
  })

  it("a thread's note says to sign in from the agent, by its name, and its tap is the start for Main (one argument: no thread)", async () => {
    stubTab()
    const { start } = mount({ action: { thread: 'trip' } })
    expect(screen.getByTestId('mcp-signin-from-main').textContent).toContain('/mcp reconnect docs')
    expect(screen.getByTestId('mcp-signin-open').textContent).toBe('Sign in from Talos')
    await userEvent.click(screen.getByTestId('mcp-signin-open'))
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    expect(start.mock.calls[0]).toEqual(['docs'])
  })

  it('startMcpSignIn sends the start for the bound client and returns the reply (with its address), and says why when the Mac cannot', async () => {
    const { start } = mount()
    await expect(startMcpSignIn('docs')).resolves.toEqual({ ok: true, why: '', url: PAGE })
    expect(start).toHaveBeenCalledWith('docs')
    cleanup()
    const notes: string[] = []
    const off = onMcpSignInNote((n) => notes.push(`${n.ok}:${n.why}`))
    const m = mount({ listsFeature: false })
    await expect(startMcpSignIn('docs')).resolves.toMatchObject({ ok: false })
    expect(m.start).not.toHaveBeenCalled()
    expect(notes).toEqual(['false:Your computer needs the latest Talos update before it can sign in to a server.'])
    off()
  })
})
