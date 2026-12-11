// The "Not connected yet" card cannot know a Mac "never" connected: a Mac whose key the server refuses never finishes its hello
// either, and a server that lost its state forgets a sleeping Mac. So the card says "not connected", and while the health
// snapshot reports a refused key it shows the key message instead of "Start your agent", which could not fix that.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

const shellState = vi.hoisted(() => ({ macApp: false }))
vi.mock('../../src/lib/native/shell.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/shell.ts')>()),
  getShell: () => (shellState.macApp ? ({ kind: 'desktop' } as never) : null),
  inShell: () => shellState.macApp,
}))

import { NotConnectedYet } from '../../src/features/health/NotConnectedYet.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { statusOf } from './status.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
  shellState.macApp = false
  vi.unstubAllGlobals()
})

function show(status: unknown, opts: { features?: string[] } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(status), { status: 200 })),
  )
  const client = createFakeClient()
  client.store.setState((s) => ({
    connection: 'online',
    presence: {
      ...s.presence,
      bridge_online: false,
      last_seen: null,
      features: opts.features ?? [],
    },
  }))
  render(
    <MemoryRouter>
      <ClientProvider client={client as never}>
        <NotConnectedYet />
      </ClientProvider>
    </MemoryRouter>,
  )
}
const text = () => document.body.textContent ?? ''
const never = (extra = {}) => ({ online: false, last_seen: null, down_since: null, ...extra })

describe('NotConnectedYet', () => {
  it('a refused key: the key message, not Start your agent', async () => {
    show(statusOf({ bridge: never({ auth_refused_at: new Date().toISOString() }) }), { features: ['host/mac'] })
    await waitFor(() => expect(text()).toMatch(/turned away this Mac.s key/))
    const details = screen.getByText('Send this to whoever runs your server').closest('details')
    expect(details?.open).toBe(false)
    expect(details?.textContent).toContain('talos-app doctor --key-details')
    expect(text()).not.toContain('Start your agent')
    expect(text()).not.toMatch(/never connected/)
  })
  it('no refusal on file: the not-connected step', async () => {
    show(statusOf({ bridge: never() }), { features: ['host/mac'] })
    await waitFor(() => expect(text()).toContain('Start your agent'))
    expect(text()).not.toMatch(/never connected/)
    expect(text()).toContain('has not connected to your server')
  })
  it('the step waits for the snapshot, so it never flashes before the key message', async () => {
    show(statusOf({ bridge: never({ auth_refused_at: new Date().toISOString() }) }), { features: ['host/mac'] })
    expect(text()).not.toContain('Start your agent') // before the snapshot has answered
    await waitFor(() => expect(text()).toMatch(/turned away/))
  })
  it('inside the Mac app window the host is a Mac even with no features heard', async () => {
    shellState.macApp = true
    show(statusOf({ bridge: never() }), { features: [] })
    await waitFor(() => expect(text()).toContain('Start your agent'))
    expect(screen.getByRole('heading', { name: 'Not connected yet' })).toBeTruthy()
    expect(text()).toContain('Talos on your Mac')
  })
})
