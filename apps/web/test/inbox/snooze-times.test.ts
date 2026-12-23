// Ported from t3code packages/client-runtime/src/state/customSnooze.test.ts, commit a154aa719262b714f65e043f020516cfb3764ef1, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Changes: the cases follow our choices and read the clock in the owner's time zone, not the device's.
import { describe, expect, it } from 'vitest'
import { snoozeChoices } from '../../src/features/inbox/snoozeTimes.ts'

const at = (iso: string) => Date.parse(iso)
const shown = (nowIso: string, tz: string) =>
  snoozeChoices(at(nowIso), tz).map((c) => [c.label, new Date(c.until).toISOString()])

describe('the snooze choices', () => {
  it('on a Wednesday afternoon: in an hour, this evening, tomorrow at 9 and Monday at 9', () => {
    expect(shown('2026-10-28T14:30:20Z', 'UTC')).toEqual([
      ['In an hour', '2026-10-28T15:30:20.000Z'],
      ['Later today', '2026-10-28T18:00:00.000Z'],
      ['Tomorrow morning', '2026-10-29T09:00:00.000Z'],
      ['Monday', '2026-11-02T09:00:00.000Z'],
    ])
  })

  it('are times on the clock of the owner, across a clock change', () => {
    // New York leaves summer time on Sunday 1 November 2026: 9:00 is 13:00 UTC before it and 14:00 UTC after it
    expect(shown('2026-10-28T14:30:00Z', 'America/New_York')).toEqual([
      ['In an hour', '2026-10-28T15:30:00.000Z'],
      ['Later today', '2026-10-28T22:00:00.000Z'],
      ['Tomorrow morning', '2026-10-29T13:00:00.000Z'],
      ['Monday', '2026-11-02T14:00:00.000Z'],
    ])
    // already Thursday in Auckland
    expect(shown('2026-10-28T14:30:00Z', 'Pacific/Auckland')[2]).toEqual([
      'Tomorrow morning',
      '2026-10-29T20:00:00.000Z',
    ])
  })
})
