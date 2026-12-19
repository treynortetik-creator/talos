// Settings > Account: "Extra lock on protected files (experimental)" sits with Trust mode and the settings lock. Off by default,
// the limit lines under it, and one tap writes os_sandbox as an ordinary owner-signed config patch. Neutral fixtures only.
import {
  OS_SANDBOX_CONNECTORS,
  OS_SANDBOX_LIMITS,
  OS_SANDBOX_MCP_LEAD,
  OS_SANDBOX_MCP_LIMITS,
  OS_SANDBOX_TITLE,
} from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { ApprovalsSection } from '../../src/features/settings/sections.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useSession.setState({ status: 'authed', me: null, offline: false })
})

function mount(opts: { macOnline?: boolean; fail?: string } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })),
  )
  useSession.setState({ status: 'authed', me: null, offline: false })
  const client = createFakeClient()
  const s = client.store.getState()
  client.store.setState({ presence: { ...s.presence, bridge_online: opts.macOnline ?? true } } as never)
  const patch = vi.spyOn(client, 'patchConfig')
  if (opts.fail) client.failNextPatchWith(opts.fail as never)
  render(
    <ClientProvider client={client}>
      <StorageProvider storage={createMemoryStorage()}>
        <MemoryRouter>
          <ApprovalsSection />
        </MemoryRouter>
      </StorageProvider>
    </ClientProvider>,
  )
  return { patch }
}

const row = () => screen.getByTestId('dev-row-os_sandbox')
const sw = () => within(row()).getByRole('switch')

describe('Account page: the experimental extra lock', () => {
  it('is there, says experimental, is off by default, and lists what it does not stop', () => {
    mount()
    expect(row().querySelector('label')?.textContent).toBe(OS_SANDBOX_TITLE)
    expect(OS_SANDBOX_TITLE.toLowerCase()).toContain('experimental')
    expect(sw().getAttribute('aria-checked')).toBe('false')
    expect(row().textContent).toContain("Experimental. It doesn't stop everything:")
    for (const l of OS_SANDBOX_LIMITS) expect(row().textContent).toContain(l)
    expect(row().textContent).toContain(OS_SANDBOX_CONNECTORS)
    expect(row().textContent).toContain(
      "With the extra lock on, your agent's commands can't use passwords saved in your Mac's keychain or your SSH keys (for example git or gh signed in through the keychain, or git over SSH). Token files still work.",
    )
    expect(row().textContent).toContain(OS_SANDBOX_MCP_LEAD)
    for (const l of OS_SANDBOX_MCP_LIMITS) expect(row().textContent).toContain(l)
  })

  it('sits after Trust mode and the settings lock, inside Approvals', () => {
    mount()
    const trust = screen.getByRole('heading', { name: 'Trust mode' })
    expect(trust.compareDocumentPosition(row()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Sign out of this device' })).toBeNull()
  })

  it('one tap sends exactly os_sandbox true, and back sends false', async () => {
    const { patch } = mount()
    await act(async () => userEvent.click(sw()))
    expect(patch).toHaveBeenLastCalledWith({ os_sandbox: true })
    await waitFor(() => expect(sw().getAttribute('aria-checked')).toBe('true'))
    await act(async () => userEvent.click(sw()))
    expect(patch).toHaveBeenLastCalledWith({ os_sandbox: false })
  })

  it('is greyed while the Mac is offline, and says so', () => {
    mount({ macOnline: false })
    expect((sw() as HTMLButtonElement).disabled).toBe(true)
    expect(within(row()).getByText(/has to be online to change this/)).toBeTruthy()
  })

  it('a refused change leaves the switch where it was and shows the error', async () => {
    mount({ fail: 'config_conflict' })
    await act(async () => userEvent.click(sw()))
    expect((await within(row()).findByRole('alert')).textContent).toMatch(/at the same time/)
    expect(sw().getAttribute('aria-checked')).toBe('false')
  })

  it('an older Mac that forbids the field gets the update line', async () => {
    mount({ fail: 'config_field_forbidden' })
    await act(async () => userEvent.click(sw()))
    expect((await within(row()).findByRole('alert')).textContent).toBe('Update Talos on your Mac to change this.')
  })
})
