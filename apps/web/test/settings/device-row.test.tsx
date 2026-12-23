// Settings, Account, Devices: which row is this session's device, and how "last used" reads. Real components and the real
// /api/devices parser path; only the network is stubbed.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { DeviceRow } from '../../src/features/settings/DeviceRow.tsx'
import { AccountSection } from '../../src/features/settings/sections.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useSession.setState({ status: 'authed', me: null, offline: false })
})

const A = 'd_aaaaaaaaaaaaaaaaaaaa'
const B = 'd_bbbbbbbbbbbbbbbbbbbb'
const dev = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  pubkey_jwk: {},
  pinned: true,
  revoked: false,
  created_at: '2026-10-01T00:00:00.000Z',
  last_used_at: null,
  ...extra,
})
const me = (device_id?: string) => ({
  ...(device_id ? { device_id } : {}),
  device_pinned: true,
  has_passkey: true,
  rp_id: 'relay.example.com',
  version: 'test',
  bridge_online: true,
})

function mount(
  list: unknown[] | (() => Promise<Response>),
  session: ReturnType<typeof me>,
  localKeyId: string | null = null,
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      typeof list === 'function'
        ? list
        : async () =>
            new Response(JSON.stringify(list), { status: 200, headers: { 'content-type': 'application/json' } }),
    ),
  )
  useSession.setState({ status: 'authed', me: session, offline: false })
  const client = createFakeClient()
  client.store.setState((s) => ({ ...s, deviceId: localKeyId }))
  render(
    <ClientProvider client={client}>
      <StorageProvider storage={createMemoryStorage()}>
        <MemoryRouter>
          <AccountSection readOnly={false} />
        </MemoryRouter>
      </StorageProvider>
    </ClientProvider>,
  )
  return client
}

describe('Account: which row is this device', () => {
  it('marks the device the relay attached to this session, by id', async () => {
    mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(B))
    const rows = await screen.findAllByTestId('device-row')
    expect(within(rows[0] as HTMLElement).queryByText('This device')).toBeNull()
    expect(within(rows[1] as HTMLElement).getByText('This device')).toBeTruthy()
  })

  it('two devices with the same name: only the session device carries the marker', async () => {
    mount([dev(A, 'Phone'), dev(B, 'Phone')], me(A))
    const rows = await screen.findAllByTestId('device-row')
    expect(within(rows[0] as HTMLElement).getByText('This device')).toBeTruthy()
    expect(within(rows[1] as HTMLElement).queryByText('This device')).toBeNull()
  })

  it('a different key left in this browser does not decide it: the relay session does', async () => {
    mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(A), B)
    const rows = await screen.findAllByTestId('device-row')
    expect(within(rows[0] as HTMLElement).getByText('This device')).toBeTruthy()
    expect(within(rows[1] as HTMLElement).queryByText('This device')).toBeNull()
  })

  it('an older relay that names no device marks nothing, and the list still shows', async () => {
    mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(undefined), A)
    expect((await screen.findAllByTestId('device-row')).length).toBe(2)
    expect(screen.queryByText('This device')).toBeNull()
  })
})

describe("Account: Remove on this browser's own row", () => {
  // The relay names no device (an older relay, or a cached `me` from before it did). The browser still knows its own key.
  const own = async (rowName: string) => {
    const rows = await screen.findAllByTestId('device-row')
    const row = rows.find((r) => within(r).queryByText(rowName)) as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: /Remove/ }))
  }
  const revokeCalls = () =>
    (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) => String(c[0]).includes('/revoke'))

  it('with me.device_id missing it still asks first, and nothing is revoked before the answer', async () => {
    mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(undefined), A)
    await own('Phone')
    expect(await screen.findByText('Remove this device?')).toBeTruthy()
    expect(screen.getByText(/You are on this device right now/)).toBeTruthy()
    expect(revokeCalls().length).toBe(0)
    // and the marker is still the relay's alone: it names nothing
    expect(screen.queryByText('This device')).toBeNull()
  })

  it('confirming signs this browser out here: the revoke is sent, the client stops and the session is cleared', async () => {
    const client = mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(undefined), A)
    const close = vi.spyOn(client, 'close')
    await own('Phone')
    await userEvent.click(await screen.findByRole('button', { name: 'Remove this device' }))
    await waitFor(() => expect(useSession.getState().status).not.toBe('authed'))
    expect(revokeCalls().length).toBe(1)
    expect(String(revokeCalls()[0]?.[0])).toContain(A)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("another device's row asks first (a revoke can't be undone), then revokes it with no sign-out here", async () => {
    mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(undefined), A)
    await own('Laptop')
    expect(await screen.findByText('Remove Laptop?')).toBeTruthy()
    expect(revokeCalls().length).toBe(0)
    // the sheet's button names the device it revokes, never "this device"
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove Laptop' }))
    await waitFor(() => expect(revokeCalls().length).toBe(1))
    expect(String(revokeCalls()[0]?.[0])).toContain(B)
    expect(useSession.getState().status).toBe('authed')
  })
})

describe('DeviceRow', () => {
  const row = (d: ReturnType<typeof dev>, isThisDevice = false) =>
    render(<DeviceRow device={d as never} isThisDevice={isThisDevice} onRevoke={() => {}} />)

  it('one unreadable id degrades that row only: the name and the rest still render', () => {
    row(dev('not-an-id', 'Odd phone'))
    expect(screen.getByText('Odd phone')).toBeTruthy()
    expect(screen.getByText(/Last seen: not known/)).toBeTruthy()
  })

  it('a removed device offers no Remove and says Removed', () => {
    row(dev(A, 'Gone', { revoked: true }))
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull()
    expect(screen.getByText('Removed')).toBeTruthy()
  })
})

it('recovers the device list after a failed reconnect can be retried', async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error('Offline'))
    .mockRejectedValueOnce(new Error('Relay unavailable'))
    .mockResolvedValue(Response.json([dev(A, 'Phone')]))
  mount(request, me(A))
  await screen.findByText("Couldn't load your devices.")
  fireEvent(window, new Event('online'))
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('This device')).toBeTruthy()
  expect(screen.queryByText("Couldn't load your devices.")).toBeNull()
})

it('returns focus to Sign out everywhere after a previous device dialog', async () => {
  mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(A))
  await userEvent.click(await screen.findByRole('button', { name: 'Remove Laptop' }))
  await userEvent.keyboard('{Escape}')
  const signOut = screen.getByRole('button', { name: 'Sign out everywhere' })
  await userEvent.click(signOut)
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).not.toBe('Remove Laptop'))
  expect(document.activeElement).toBe(signOut)
})
