// Two bridges used one key. While the older one has not rejoined, the app says "bridge superseded" instead of a plain
// "offline", and while two bridges share the key it says another bridge connected. Driven through the real components.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { onPresence } from '../../src/lib/socket-frames-threads.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const NOW = Date.parse('2026-10-29T20:00:00.000Z')
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()

describe('the presence frame', () => {
  it('keeps the superseded mark', () => {
    let state: { presence?: unknown } = {}
    const ctx = {
      appliedSync: { seen: false },
      set: (fn: (s: typeof state) => typeof state) => {
        state = { ...state, ...fn(state) }
      },
    }
    onPresence(
      ctx as never,
      {
        bridge_online: false,
        last_seen: iso(1000),
        queue_depth: 0,
        superseded: true,
      } as never,
    )
    expect(state.presence).toMatchObject({ bridge_online: false, superseded: true })
  })
})

function mount(presence: { online: boolean; lastSeen: string | null; superseded?: boolean }) {
  const client = createFakeClient()
  client.store.setState({
    connection: 'online',
    presence: {
      ...client.store.getState().presence,
      bridge_online: presence.online,
      last_seen: presence.lastSeen,
      ...(presence.superseded ? { superseded: true } : {}),
    },
  })
  return render(
    <MemoryRouter>
      <ClientProvider client={client}>
        <Banners />
      </ClientProvider>
    </MemoryRouter>,
  )
}

describe('Banners', () => {
  it('offline and superseded: one banner that says superseded', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    )
    mount({ online: false, lastSeen: new Date(Date.now() - 30_000).toISOString(), superseded: true })
    await waitFor(() => expect(screen.getByTestId('mac-banner').getAttribute('data-kind')).toBe('superseded'))
    expect(screen.getByText(/took your (Mac|PC|computer)'s place/i)).toBeTruthy()
  })
  it('online while two bridges share the key: a notice that another bridge connected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    )
    mount({ online: true, lastSeen: new Date().toISOString(), superseded: true })
    await waitFor(() => expect(screen.getByTestId('bridge-notice')).toBeTruthy())
    expect(screen.getByTestId('bridge-notice').textContent).toMatch(/took your (Mac|PC|computer)'s place/i)
    expect(screen.queryByTestId('mac-banner')).toBeNull()
  })
})
