// Plan usage from every session (usage-readings.ts): the newest reading per kind, a reset window dropped, a worker's usage file
// read for its own session only, and `as_of` on the wire without breaking a peer that predates it.
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  IsoTs,
  newestReadings,
  type RateLimitT,
  readingsFromUsageFile,
  SessionState,
  windowFromContextFile,
  withoutAsOf,
} from '../src/index.ts'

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

describe('`as_of` on the wire, old and new peers', () => {
  // the rate-limit row as every app and relay before this change parsed it (packages/protocol session.ts, origin/main be45fb5c)
  const OldRow = z.strictObject({
    kind: z.string().max(24),
    percent: z.number().min(0).max(100).optional(),
    resets_at: IsoTs.optional(),
  })
  const OldState = SessionState.extend({ rate_limits: z.array(OldRow).max(6).default([]) })
  const state = (rows: RateLimitT[]) => ({
    session_id: 'main-1',
    source: 'mod',
    capabilities: ['stop'],
    rate_limits: rows,
    surfaces: [],
    at: ago(0),
  })
  const rows: RateLimitT[] = [{ kind: 'seven_day', percent: 35, resets_at: LATER, as_of: ago(3) }]

  it('an older app refuses as_of, which is why it goes only to a relay that lists usage-as-of/1; without it, it parses', () => {
    expect(OldState.safeParse(state(rows)).success).toBe(false)
    expect(OldState.safeParse(state(withoutAsOf(rows))).success).toBe(true)
  })
})

describe('windowFromContextFile', () => {
  const MTIME = NOW - 60_000
  const file = (over: Record<string, unknown> = {}) => ({
    v: 1,
    session_id: SID,
    window: 1_000_000,
    at: MTIME / 1000,
    ...over,
  })
  const o = { sessionId: SID, nowMs: NOW, mtimeMs: MTIME }

  it('refuses another session, a missing one, a missing time and a non-object', () => {
    expect(windowFromContextFile(file({ session_id: 'other' }), o)).toEqual({ ok: false, reason: 'another session' })
    expect(windowFromContextFile(file({ session_id: undefined }), o).ok).toBe(false)
    expect(windowFromContextFile(file({ at: undefined }), o)).toEqual({ ok: false, reason: 'no time' })
    expect(windowFromContextFile([1], o).ok).toBe(false)
    expect(windowFromContextFile(null, o).ok).toBe(false)
  })
})
