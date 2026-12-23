// A Mac the server has never heard must not be told "it is probably asleep, check Claude is still running": nothing was ever
// running. Every place that words a Mac problem (the presence banner, the Home health banner, the Health row) says
// "Not connected yet" with the one step, the same words as the empty-window card.
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { presenceMacState } from '../../src/features/health/rows.ts'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(cleanup)
const NOW = Date.parse('2026-10-29T20:00:00.000Z')

describe('never connected', () => {
  it('presenceMacState: offline with no last-seen time is "never", not "asleep"', () => {
    expect(presenceMacState(false, null, NOW)).toBe('never')
    expect(presenceMacState(false, '2026-10-29T19:59:00.000Z', NOW)).toBe('dropped')
    expect(presenceMacState(true, null, NOW)).toBeNull()
  })
  it('the presence banner on a thread says it', () => {
    const client = createFakeClient()
    client.store.setState({
      connection: 'online',
      presence: { bridge_online: false, last_seen: null, queue_depth: 0, features: [] },
    })
    render(
      <ClientProvider client={client as never}>
        <MemoryRouter>
          <Banners />
        </MemoryRouter>
      </ClientProvider>,
    )
    const t = document.body.textContent ?? ''
    expect(t).toContain('Not connected yet')
    expect(t).not.toMatch(/probably asleep/)
    expect(screen).toBeTruthy()
  })
})
