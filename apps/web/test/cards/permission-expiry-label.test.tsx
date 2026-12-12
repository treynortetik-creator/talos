// The "Expires" line of a permission card. The card lives seven days, so a bare HH:MM is the minute it was raised, and the
// line read as "Expires 15:00" for a card made at 15:00 (issue 1440). It now names the day the card runs out as well.
import { composePermissionCard, PERMISSION_CARD_TTL_S } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const CREATED = Date.parse('2026-10-28T15:00:00.000Z') // a Wednesday
const HOUR = 3_600_000

const make = (ttlMs?: number) =>
  composePermissionCard({
    request: {
      request_id: 'abcde',
      tool_name: 'Bash',
      description: 'Push the branch',
      input_preview: '{"command": "git push origin main"}',
    },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4G0',
    thread_id: 'general',
    now: CREATED,
    client_version: '2.1.312',
    ...(ttlMs === undefined ? {} : { ttl_ms: ttlMs }),
  })

let restoreIO = () => {}
beforeEach(() => {
  restoreIO = installAlwaysVisible()
  // "now" is the moment the card was raised, so the day names below do not move with the real date
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(CREATED)
})
afterEach(() => {
  vi.useRealTimers()
  restoreIO()
})

const label = (c: ReturnType<typeof make>) => {
  renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
  return screen.getByTestId('card-expiry').textContent
}

describe('a permission card expiry line', () => {
  it('a card that runs out today shows the time alone: creation plus its lifetime', () => {
    const c = make(HOUR + 20 * 60_000) // a hook card, closed by the bridge after its backstop
    expect(label(c)).toBe('Expires 16:20 if untouched')
  })

  it('a card that runs out in two days names the weekday, not the creation minute', () => {
    const c = make(2 * 24 * HOUR)
    expect(label(c)).toBe('Expires Fri 15:00 if untouched')
  })

  it('a channel card (7 days) shows the date it runs out', () => {
    const c = make()
    expect(Date.parse(c.expires_at)).toBe(CREATED + PERMISSION_CARD_TTL_S * 1000)
    expect(label(c)).toBe('Expires 2026-11-04 15:00 if untouched')
  })
})
