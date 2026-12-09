import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { NotConnectedYet, useNeverConnected } from '../../src/features/health/NotConnectedYet.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { AT, statusOf } from './status.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function AgentScreen() {
  return useNeverConnected() ? <NotConnectedYet /> : <p>Agent screen</p>
}

function setup(unreachable = false, refused = false) {
  const status = statusOf({
    bridge: { online: false, last_seen: null, down_since: null, ...(refused && { auth_refused_at: AT }) },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(status)),
  )
  const client = createFakeClient()
  client.store.setState((s) => ({
    connection: unreachable ? 'unreachable' : 'online',
    lastSeq: 0,
    threads: [],
    config: null,
    presence: { ...s.presence, bridge_online: false, last_seen: null },
  }))
  render(
    <ClientProvider client={client}>
      <AgentScreen />
    </ClientProvider>,
  )
  return client
}

it('identifies a failed browser connection and leaves the unobserved computer unknown', () => {
  setup(true)
  expect(screen.queryByRole('list', { name: 'Connection hops' })).toBeTruthy()
  const hops = within(screen.getByRole('list', { name: 'Connection hops' })).getAllByRole('listitem')
  expect(hops[0]?.textContent).toMatch(/server.*Failed/i)
  expect(hops[1]?.textContent).toMatch(/Mac.*Unknown/i)
})

it('shows the absent computer and recovers on the same screen after retry', async () => {
  const client = setup()
  const hops = within(screen.getByRole('list', { name: 'Connection hops' })).getAllByRole('listitem')
  expect(hops[0]?.textContent).toMatch(/server.*Connected/i)
  expect(hops[1]?.textContent).toMatch(/Mac.*Failed/i)
  await screen.findByText(/Start your agent/)
  const reconnect = vi.spyOn(client, 'reconnect')
  // The Health response can observe the bridge before socket presence catches up.
  vi.mocked(fetch).mockImplementation(async () => Response.json(statusOf()))
  const reads = vi.mocked(fetch).mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: 'Retry now' }))
  expect(reconnect).toHaveBeenCalledOnce()
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(reads))
  await waitFor(() => expect(hops[1]?.textContent).toMatch(/Connected/))
  act(() => client.store.setState({ connection: 'connecting' }))
  const pending = within(screen.getByRole('list', { name: 'Connection hops' }))
  expect(pending.getAllByText('Unknown')).toHaveLength(2)
  expect(screen.queryByText('Agent screen')).toBeNull()
  act(() => client.store.setState((s) => ({ connection: 'online', presence: { ...s.presence, bridge_online: true } })))
  expect(screen.queryByRole('list', { name: 'Connection hops' })).toBeNull()
  expect(screen.getByText('Agent screen')).toBeTruthy()
})

it('shows the refused key at the computer hop and copies the diagnosis with Health facts', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { userAgent: navigator.userAgent, clipboard: { writeText } })
  setup(false, true)
  const hops = screen.getByRole('list', { name: 'Connection hops' })
  expect(await within(hops).findByText(/key refused/i)).toBeTruthy()
  expect(screen.queryByText(/Start your agent/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }))
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Key refused'))
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Relay version: 0.4.1'))
})
