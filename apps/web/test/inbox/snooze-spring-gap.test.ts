import { describe, expect, it } from 'vitest'
import { snoozeUntil } from '../../src/features/inbox/logic.ts'

describe('snoozeUntil started before quiet hours', () => {
  it('returns at the real quiet end when that wall time is skipped by the spring-forward gap', () => {
    const now = new Date('2026-03-08T01:00:00.000Z') // 20:00 EST Mar 7
    const got = snoozeUntil(now, 'America/New_York', { start: '23:00', end: '02:30' })
    expect(got.toISOString()).toBe('2026-03-08T07:00:00.000Z') // 03:00 EDT
  })
  it('an ordinary night still ends at the quiet end', () => {
    const now = new Date('2026-03-04T01:00:00.000Z') // 20:00 EST Mar 3
    const got = snoozeUntil(now, 'America/New_York', { start: '23:00', end: '07:00' })
    expect(got.toISOString()).toBe('2026-03-04T12:00:00.000Z')
  })
})
