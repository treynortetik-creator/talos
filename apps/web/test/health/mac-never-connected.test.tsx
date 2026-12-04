// A Mac the server has never heard must not be told "it is probably asleep, check Claude is still running": nothing was ever
// running. Every place that words a Mac problem (the presence banner, the Home health banner, the Health row) says
// "Not connected yet" with the one step, the same words as the empty-window card.
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { bannerFor, healthRows, macMessage, presenceMacState } from '../../src/features/health/rows.ts'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { statusOf } from './status.ts'

afterEach(cleanup)
const NOW = Date.parse('2026-10-29T20:00:00.000Z')

describe('never connected', () => {
  it('presenceMacState: offline with no last-seen time is "never", not "asleep"', () => {
    expect(presenceMacState(false, null, NOW)).toBe('never')
    expect(presenceMacState(false, '2026-10-29T19:59:00.000Z', NOW)).toBe('dropped')
    expect(presenceMacState(true, null, NOW)).toBeNull()
  })
  it('macMessage never: Not connected yet and one step, for every host, with no sleep or Claude wording', () => {
    for (const host of ['mac', 'windows', 'linux', null] as const) {
      const m = macMessage('never', { host })
      expect(m.cause, `${host}`).toMatch(/^Not connected yet/)
      expect(m.cause, `${host}`).not.toMatch(/never/i) // the server cannot know "never"
      expect(`${m.cause} ${m.next}`, `${host}`).not.toMatch(/asleep|probably|Claude is still running/)
      expect(m.next.length, `${host}`).toBeGreaterThan(10)
    }
    expect(macMessage('never', { host: 'mac' }).next).toContain('Start your agent')
  })
  it('the Home health banner says it too', () => {
    const s = statusOf({ bridge: { online: false, last_seen: null, down_since: null } } as never)
    const b = bannerFor({ ...s, mac_problems: ['bridge_offline'] }, false, NOW, 'mac')
    expect(b?.text).toMatch(/^Not connected yet/)
    expect(`${b?.text} ${b?.next}`).not.toMatch(/asleep|Claude is still running/)
  })
  it('the Health row says "not connected yet", not a bare "offline"', () => {
    const s = statusOf({ bridge: { online: false, last_seen: null, down_since: null } } as never)
    expect(healthRows(s, { scheduler: undefined }).find((r) => r.id === 'bridge')?.detail).toBe('not connected yet')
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
