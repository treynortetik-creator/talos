import { describe, expect, it } from 'vitest'
import status from '../fixtures/claude-code/statusline.json' with { type: 'json' }
import { newestReadings, type RateLimitT, readingsFromUsageFile, sessionStateFromStatusline } from '../src/index.ts'

const NOW = Date.parse('2026-11-12T18:00:00.000Z')
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()
const LATER = '2026-11-15T00:00:00.000Z'
const SID = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'

describe('the newest reading per kind', () => {
  it('a busy worker’s newer reading replaces main’s older one', () => {
    const main: RateLimitT[] = [{ kind: 'seven_day', percent: 27, resets_at: LATER, as_of: ago(90) }]
    const worker: RateLimitT[] = [{ kind: 'seven_day', percent: 35, resets_at: LATER, as_of: ago(1) }]
    expect(newestReadings([main, worker], NOW)).toEqual(worker)
    // order of the sources does not matter: time decides
    expect(newestReadings([worker, main], NOW)).toEqual(worker)
  })

  it('a reading past its reset is dropped (the window rolled over), and an older live one stands', () => {
    const reset: RateLimitT[] = [{ kind: 'five_hour', percent: 97, resets_at: ago(1), as_of: ago(2) }]
    const live: RateLimitT[] = [{ kind: 'five_hour', percent: 4, resets_at: LATER, as_of: ago(10) }]
    expect(newestReadings([reset, live], NOW)).toEqual(live)
    expect(newestReadings([reset], NOW)).toEqual([])
  })
})

describe('a worker’s usage file', () => {
  const file = (over: Record<string, unknown> = {}) => ({
    v: 1,
    session_id: SID,
    at: (NOW - 60_000) / 1000,
    rate_limits: {
      five_hour: { used_percentage: 12.5, resets_at: Date.parse(LATER) / 1000 },
      seven_day: { used_percentage: 35, resets_at: Date.parse(LATER) / 1000 },
    },
    ...over,
  })

  it('counts only for the session the thread runs: another session id, or none, gives no reading', () => {
    expect(readingsFromUsageFile(file({ session_id: 'someone-else' }), { sessionId: SID, nowMs: NOW })).toEqual({
      ok: false,
      reason: 'another session',
    })
    expect(readingsFromUsageFile(file({ session_id: undefined }), { sessionId: SID, nowMs: NOW }).ok).toBe(false)
  })

  it('an odd window loses itself (or its figure), never the others; a window from a newer Claude Code is kept as a kind', () => {
    const r = readingsFromUsageFile(
      file({
        rate_limits: {
          seven_day: { used_percentage: 'lots', resets_at: Date.parse(LATER) / 1000 },
          five_hour: 'not a window',
          spend_limit: { used_percentage: 140 },
          weekly_new_kind: { used_percentage: 3 },
        },
      }),
      { sessionId: SID, nowMs: NOW },
    )
    expect(r).toEqual({
      ok: true,
      readings: [
        { kind: 'seven_day', resets_at: LATER, as_of: ago(1) },
        { kind: 'spend_limit', percent: 100, as_of: ago(1) }, // past the limit reads as full, not as no reading
        { kind: 'weekly_new_kind', percent: 3, as_of: ago(1) },
      ],
    })
  })
})

it('retains the company spending limit, dollars and reset instant from the status line', () => {
  const r = sessionStateFromStatusline(status.statusline, { at: ago(0) })
  expect(r.ok && r.state.rate_limits.find((row) => row.kind === 'spend_limit')).toMatchObject({
    used_usd: 314.12,
    limit_usd: 500,
    percent: 62.8,
    resets_at: new Date(1740787200 * 1000).toISOString(),
  })
})
