// Plan usage from every session (usage-readings.ts): the newest reading per kind, a reset window dropped, a worker's usage file
// read for its own session only, and `as_of` on the wire without breaking a peer that predates it.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  IsoTs,
  newestReadings,
  type RateLimitT,
  readingsFromUsageFile,
  SessionState,
  SessionStateFrame,
  USAGE_RECORDER_PY,
  windowFromContextFile,
  withoutAsOf,
  withoutSource,
  workerContextPath,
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

  it('gives each window with the time it was taken (epoch seconds, as the status line gives them)', () => {
    const r = readingsFromUsageFile(file(), { sessionId: SID.toUpperCase(), nowMs: NOW })
    expect(r).toEqual({
      ok: true,
      readings: [
        { kind: 'five_hour', percent: 12.5, resets_at: LATER, as_of: ago(1) },
        { kind: 'seven_day', percent: 35, resets_at: LATER, as_of: ago(1) },
      ],
    })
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

  it('this build reads a state with as_of, and one without it (an older Mac)', () => {
    const withAsOf = SessionState.safeParse(state(rows))
    expect(withAsOf.success && withAsOf.data.rate_limits[0]?.as_of).toBe(ago(3))
    expect(SessionState.safeParse(state(withoutAsOf(rows))).success).toBe(true)
    // the whole frame, as the relay and the app parse it
    const frame = { v: 1, type: 'session.state', id: '01JC0000000000000000000000', ts: ago(0), state: state(rows) }
    expect(SessionStateFrame.safeParse(frame).success).toBe(true)
  })

  it('an older app refuses as_of, which is why it goes only to a relay that lists usage-as-of/1; without it, it parses', () => {
    expect(OldState.safeParse(state(rows)).success).toBe(false)
    expect(OldState.safeParse(state(withoutAsOf(rows))).success).toBe(true)
  })
})

// The recorder, run by a real python3 the way Claude Code runs it (`python3 -I -c <program> <usage file>`, the status-line JSON on
// stdin). The context window is written to a file of its own, because usage.json is written only with rate limits.
describe('the recorder keeps the true context window and the spend limit', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const run = (input: unknown, existing?: { usage?: string; context?: string }) => {
    const dir = mkdtempSync(join(tmpdir(), 'recorder-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'workers', 'trip'), { recursive: true })
    const usage = join(dir, 'workers', 'trip', 'usage.json')
    const context = workerContextPath(dir, 'trip')
    if (existing?.usage !== undefined) writeFileSync(usage, existing.usage)
    if (existing?.context !== undefined) writeFileSync(context, existing.context)
    const r = spawnSync('python3', ['-I', '-c', USAGE_RECORDER_PY, usage], {
      input: typeof input === 'string' ? input : JSON.stringify(input),
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
    })
    const read = (f: string) => {
      try {
        return readFileSync(f, 'utf8')
      } catch {
        return undefined
      }
    }
    return { status: r.status, out: r.stdout, usage: read(usage), context: read(context) }
  }
  const status = (window: unknown, extra: Record<string, unknown> = {}) => ({
    session_id: SID,
    model: { display_name: 'Opus' },
    context_window: { context_window_size: window },
    ...extra,
  })

  it('writes context.json beside usage.json from a status line with a 1M window and no rate limits, and leaves usage.json alone', () => {
    const before = '{"v":1,"session_id":"x","at":1,"rate_limits":{"seven_day":{"used_percentage":9}}}'
    const r = run(status(1_000_000), { usage: before })
    expect(r.status).toBe(0)
    expect(r.usage).toBe(before) // byte for byte
    const c = JSON.parse(r.context as string)
    expect(c).toEqual({ v: 1, session_id: SID, window: 1_000_000, at: expect.any(Number) })
    expect(Math.abs(c.at - Date.now() / 1000)).toBeLessThan(60)
  })

  // json.dump writes NaN and Infinity as bare words, which is not JSON: one such figure would have replaced a good usage.json
  // with a file the bridge cannot parse, and every window would have been lost. Python's own parser accepts those words and 1e999.
  it('a NaN or infinite figure loses itself only: the file stays valid JSON and the other windows survive', () => {
    const good = '{"v":1,"session_id":"x","at":1,"rate_limits":{"seven_day":{"used_percentage":9}}}'
    const raw = `{"session_id":"${SID}","model":{"display_name":"Opus"},"rate_limits":{"seven_day":{"used_percentage":NaN,"resets_at":1763164800},"five_hour":{"used_percentage":Infinity,"resets_at":-Infinity},"spend_limit":{"used_percentage":41,"used_usd":1e999,"limit_usd":-1e999,"period":"daily"},"weekly":{"used_percentage":12}}}`
    const r = run(raw, { usage: good })
    expect(r.status).toBe(0)
    expect(JSON.parse(r.usage as string).rate_limits).toEqual({
      seven_day: { resets_at: 1763164800 },
      five_hour: {},
      spend_limit: { used_percentage: 41, period: 'daily' },
      weekly: { used_percentage: 12 },
    })
    expect(r.out).toBe('Talos: Opus\n')
    const ok = `{"session_id":"${SID}","rate_limits":{"seven_day":{"used_percentage":35,"resets_at":1763164800},"five_hour":{"used_percentage":1e999}}}`
    expect(JSON.parse(run(ok).usage as string).rate_limits).toEqual({
      seven_day: { used_percentage: 35, resets_at: 1763164800 },
      five_hour: {},
    })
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

describe('an SDK thread’s reading: source, and the SDK window ids', () => {
  const o = { sessionId: SID, nowMs: NOW }

  it('the state parses with source, and an app that predates the field (strict, no source) refuses it unless it is stripped', () => {
    const reading = { kind: 'seven_day', percent: 1, source: 'sdk' as const }
    const state = { session_id: 'm', source: 'mod', capabilities: [], at: ago(1), rate_limits: [reading] }
    expect(SessionState.safeParse(state).success).toBe(true)
    // the old app's schema: this one's reading object without `source`
    const old = z.strictObject({ kind: z.string(), percent: z.number().optional() })
    expect(old.safeParse(reading).success).toBe(false)
    expect(old.safeParse(withoutSource([reading])[0]).success).toBe(true)
  })
})
