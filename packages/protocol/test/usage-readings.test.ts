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
  kindOfLimitId,
  limitIdOfKind,
  newestReadings,
  type RateLimitT,
  readingsFromUsageFile,
  SessionState,
  SessionStateFrame,
  USAGE_RECORDER_PY,
  usageRecorderCommand,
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

  it('a reading with no time loses to any timed one, and is kept when it is alone', () => {
    const untimed: RateLimitT[] = [{ kind: 'seven_day', percent: 27 }]
    const old: RateLimitT[] = [{ kind: 'seven_day', percent: 35, as_of: ago(600) }]
    expect(newestReadings([untimed, old], NOW)).toEqual(old)
    expect(newestReadings([untimed], NOW)).toEqual(untimed)
  })

  it('a reading past its reset is dropped (the window rolled over), and an older live one stands', () => {
    const reset: RateLimitT[] = [{ kind: 'five_hour', percent: 97, resets_at: ago(1), as_of: ago(2) }]
    const live: RateLimitT[] = [{ kind: 'five_hour', percent: 4, resets_at: LATER, as_of: ago(10) }]
    expect(newestReadings([reset, live], NOW)).toEqual(live)
    expect(newestReadings([reset], NOW)).toEqual([])
  })

  it('kinds are kept apart, and a tie keeps the higher figure (a duplicate never lowers one)', () => {
    const a: RateLimitT[] = [
      { kind: 'seven_day', percent: 40, as_of: ago(1) },
      { kind: 'five_hour', percent: 10, as_of: ago(1) },
    ]
    const b: RateLimitT[] = [{ kind: 'seven_day', percent: 41, as_of: ago(1) }]
    expect(newestReadings([a, b], NOW)).toEqual([
      { kind: 'seven_day', percent: 41, as_of: ago(1) },
      { kind: 'five_hour', percent: 10, as_of: ago(1) },
    ])
    expect(
      newestReadings(
        [
          [
            { kind: 'seven_day', percent: 90 },
            { kind: 'seven_day', percent: 20 },
          ],
        ],
        NOW,
      )[0]?.percent,
    ).toBe(90)
  })

  it('maxAgeMs drops a timed reading older than that, never an untimed one', () => {
    const old: RateLimitT[] = [{ kind: 'seven_day', percent: 96, as_of: ago(31) }]
    const untimed: RateLimitT[] = [{ kind: 'seven_day', percent: 50 }]
    expect(newestReadings([old], NOW, { maxAgeMs: 30 * 60_000 })).toEqual([])
    expect(newestReadings([old, untimed], NOW, { maxAgeMs: 30 * 60_000 })).toEqual(untimed)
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

  it('a window’s own `at` caps its time; the file’s `at` and the mtime still cap it too; a later own `at` changes nothing', () => {
    const own = (ago_: number) => ({
      five_hour: { used_percentage: 12.5, resets_at: Date.parse(LATER) / 1000, at: (NOW - ago_ * 60_000) / 1000 },
      seven_day: { used_percentage: 35, resets_at: Date.parse(LATER) / 1000 },
    })
    const early = readingsFromUsageFile(file({ rate_limits: own(30) }), { sessionId: SID, nowMs: NOW })
    expect(early.ok && early.readings.map((r) => r.as_of)).toEqual([ago(30), ago(1)])
    // later than the file's own `at` (1 minute ago): the file's time stays
    const late = readingsFromUsageFile(file({ rate_limits: own(0) }), { sessionId: SID, nowMs: NOW })
    expect(late.ok && late.readings.map((r) => r.as_of)).toEqual([ago(1), ago(1)])
    // the mtime caps a window's own time as it caps the file's
    const m = readingsFromUsageFile(file({ rate_limits: own(30) }), {
      sessionId: SID,
      nowMs: NOW,
      mtimeMs: NOW - 45 * 60_000,
    })
    expect(m.ok && m.readings.map((r) => r.as_of)).toEqual([ago(45), ago(45)])
    // a time that is not a time is ignored (the file's time is used), and one ahead of the clock is refused like the file's
    const odd = { five_hour: { used_percentage: 1, at: 'soon' } }
    const o = readingsFromUsageFile(file({ rate_limits: odd }), { sessionId: SID, nowMs: NOW })
    expect(o.ok && o.readings[0]?.as_of).toBe(ago(1))
    const ahead = { five_hour: { used_percentage: 1, at: (NOW + 10 * 60_000) / 1000 } }
    expect(readingsFromUsageFile(file({ rate_limits: ahead }), { sessionId: SID, nowMs: NOW })).toEqual({
      ok: false,
      reason: 'time ahead of the clock',
    })
  })

  it('counts only for the session the thread runs: another session id, or none, gives no reading', () => {
    expect(readingsFromUsageFile(file({ session_id: 'someone-else' }), { sessionId: SID, nowMs: NOW })).toEqual({
      ok: false,
      reason: 'another session',
    })
    expect(readingsFromUsageFile(file({ session_id: undefined }), { sessionId: SID, nowMs: NOW }).ok).toBe(false)
  })

  it('a time ahead of the clock is refused; the file’s modification time caps a later stamp', () => {
    expect(readingsFromUsageFile(file({ at: (NOW + 10 * 60_000) / 1000 }), { sessionId: SID, nowMs: NOW })).toEqual({
      ok: false,
      reason: 'time ahead of the clock',
    })
    const r = readingsFromUsageFile(file({ at: NOW / 1000 }), { sessionId: SID, nowMs: NOW, mtimeMs: NOW - 5 * 60_000 })
    expect(r.ok && r.readings[0]?.as_of).toBe(ago(5))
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

  it('no time, or not an object: no reading, with a reason', () => {
    expect(readingsFromUsageFile(file({ at: 'yesterday' }), { sessionId: SID, nowMs: NOW })).toEqual({
      ok: false,
      reason: 'no time',
    })
    expect(readingsFromUsageFile([1, 2], { sessionId: SID, nowMs: NOW }).ok).toBe(false)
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

  it('a bad as_of is refused by the schema (the bridge only ever writes ISO times)', () => {
    expect(SessionState.safeParse(state([{ kind: 'seven_day', percent: 1, as_of: 'ten minutes ago' }])).success).toBe(
      false,
    )
  })

  it('six rows each with as_of still fit the state', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => ({
      kind: k.repeat(24),
      percent: 100,
      resets_at: LATER,
      as_of: ago(1),
    }))
    expect(SessionState.safeParse(state(six)).success).toBe(true)
  })
})

describe('the recorder program', () => {
  it('has no backslash and no single quote, so it travels unchanged in a shell word and a Swift literal', () => {
    expect(USAGE_RECORDER_PY).not.toContain('\\')
    expect(USAGE_RECORDER_PY).not.toContain("'")
  })
  it('the command quotes a path with a quote in it', () => {
    const c = usageRecorderCommand("/opt/py's/python3", '/home/alex/.talos/workers/trip/usage.json')
    expect(
      c.startsWith("exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=en_US.UTF-8 '/opt/py'\\''s/python3' -I -c '"),
    ).toBe(true)
    expect(c.endsWith(" '/home/alex/.talos/workers/trip/usage.json'")).toBe(true)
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

  it('writes both files when the status line has both, and the usage file has the shape it always had', () => {
    const r = run(status(200_000, { rate_limits: { seven_day: { used_percentage: 35.2, resets_at: 1763164800 } } }))
    expect(JSON.parse(r.usage as string)).toEqual({
      v: 1,
      session_id: SID,
      at: expect.any(Number),
      rate_limits: { seven_day: { used_percentage: 35.2, resets_at: 1763164800 } },
    })
    expect(JSON.parse(r.context as string).window).toBe(200_000)
  })

  it.each([
    ['a bool', true],
    ['a float', 1_000_000.5],
    ['a whole float', '1000000.0'],
    ['a string', '1000000'],
    ['zero', 0],
    ['below the floor', 999],
    ['a negative', -1_000_000],
    ['a huge number', 20_000_001],
    ['null (an early status line)', null],
    ['an object', {}],
  ])('%s as the window writes nothing and leaves the last good file', (_n, w) => {
    const good = '{"v":1,"session_id":"x","window":1000000,"at":1}'
    const body =
      typeof w === 'string' && w.includes('.')
        ? `{"session_id":"${SID}","context_window":{"context_window_size":${w}}}`
        : status(w)
    const r = run(body, { context: good })
    expect(r.status).toBe(0)
    expect(r.context).toBe(good)
    expect(run(body).context).toBeUndefined()
  })

  it('no session id, or a context_window that is not an object, writes nothing', () => {
    expect(run({ context_window: { context_window_size: 1_000_000 } }).context).toBeUndefined()
    expect(run({ session_id: '', context_window: { context_window_size: 1_000_000 } }).context).toBeUndefined()
    expect(run({ session_id: SID, context_window: 1_000_000 }).context).toBeUndefined()
    expect(run({ session_id: SID, context_window: [1_000_000] }).context).toBeUndefined()
  })

  it('the bounds themselves are kept', () => {
    expect(JSON.parse(run(status(1000)).context as string).window).toBe(1000)
    expect(JSON.parse(run(status(20_000_000)).context as string).window).toBe(20_000_000)
  })

  it('keeps used_usd, limit_usd and a known period for spend_limit, and nothing else new', () => {
    const r = run(
      status(null, {
        rate_limits: {
          spend_limit: {
            used_percentage: 41,
            resets_at: 1763164800,
            used_usd: 412.5,
            limit_usd: 1000,
            period: 'monthly',
            note: 'x',
          },
          five_hour: { used_percentage: 3, used_usd: 5, limit_usd: 9, period: 'daily' },
        },
      }),
    )
    expect(JSON.parse(r.usage as string).rate_limits).toEqual({
      spend_limit: { used_percentage: 41, resets_at: 1763164800, used_usd: 412.5, limit_usd: 1000, period: 'monthly' },
      five_hour: { used_percentage: 3 },
    })
  })

  it.each(['daily', 'weekly', 'monthly'])('period %s is kept', (p) => {
    const r = run(status(null, { rate_limits: { spend_limit: { used_percentage: 1, period: p } } }))
    expect(JSON.parse(r.usage as string).rate_limits.spend_limit.period).toBe(p)
  })

  it('a string or bool dollar figure, or an unknown period, is dropped (that field only)', () => {
    const r = run(
      status(null, {
        rate_limits: { spend_limit: { used_percentage: 41, used_usd: '412', limit_usd: true, period: 'yearly' } },
      }),
    )
    expect(JSON.parse(r.usage as string).rate_limits).toEqual({ spend_limit: { used_percentage: 41 } })
    const q = run(status(null, { rate_limits: { spend_limit: { used_percentage: 41, period: ['daily'] } } }))
    expect(JSON.parse(q.usage as string).rate_limits).toEqual({ spend_limit: { used_percentage: 41 } })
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

  it('a figure at or past 1e15 is dropped, one just under it is kept', () => {
    const raw = `{"session_id":"${SID}","rate_limits":{"seven_day":{"used_percentage":999999999999999,"resets_at":1e15},"five_hour":{"used_percentage":-999999999999999,"resets_at":-1e15}}}`
    expect(JSON.parse(run(raw).usage as string).rate_limits).toEqual({
      seven_day: { used_percentage: 999999999999999 },
      five_hour: { used_percentage: -999999999999999 },
    })
  })

  it('a NaN window writes nothing', () => {
    const raw = `{"session_id":"${SID}","context_window":{"context_window_size":NaN}}`
    expect(run(raw).context).toBeUndefined()
  })

  // The printed row is what the key guard matches (box-frame.ts, BoxFrame.swift): every case below printed these exact rows before.
  it('the printed row is unchanged, with and without a window and dollars', () => {
    const rl = (pct: number) => ({ rate_limits: { seven_day: { used_percentage: pct } } })
    const cases: [unknown, string][] = [
      [{ model: { display_name: 'Opus' }, ...rl(35.2) }, 'Talos: Opus | 7d: 35%\n'],
      [status(1_000_000, rl(35.2)), 'Talos: Opus | 7d: 35%\n'],
      [status(1_000_000, rl(150)), 'Talos: Opus | 7d: 100%\n'],
      [status(1_000_000, rl(-1)), 'Talos: Opus | 7d: 0%\n'],
      [status(1_000_000), 'Talos: Opus\n'],
      [{ model: { display_name: '' }, context_window: { context_window_size: 1_000_000 }, session_id: SID }, 'Talos\n'],
      [
        status(null, {
          rate_limits: { spend_limit: { used_percentage: 41, used_usd: 1, limit_usd: 2, period: 'daily' } },
        }),
        'Talos: Opus\n',
      ],
      [
        status(null, { model: { display_name: 'Sonnet 4.5' }, rate_limits: { seven_day: { used_percentage: 100 } } }),
        'Talos: Sonnet 4 | 7d: 100%\n',
      ],
      ['not json', 'Talos\n'],
    ]
    for (const [input, row] of cases) expect(run(input).out).toBe(row)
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

  it('gives the reported window for this session', () => {
    expect(windowFromContextFile(file(), o)).toEqual({ ok: true, window: 1_000_000 })
    expect(windowFromContextFile(file({ session_id: SID.toUpperCase() }), o)).toEqual({ ok: true, window: 1_000_000 })
  })
  it('refuses another session, a missing one, a missing time and a non-object', () => {
    expect(windowFromContextFile(file({ session_id: 'other' }), o)).toEqual({ ok: false, reason: 'another session' })
    expect(windowFromContextFile(file({ session_id: undefined }), o).ok).toBe(false)
    expect(windowFromContextFile(file({ at: undefined }), o)).toEqual({ ok: false, reason: 'no time' })
    expect(windowFromContextFile([1], o).ok).toBe(false)
    expect(windowFromContextFile(null, o).ok).toBe(false)
  })
  it('refuses a time ahead of the clock, by the file or by its modification time, but not within the skew', () => {
    expect(windowFromContextFile(file({ at: (NOW + 3_600_000) / 1000 }), { ...o, mtimeMs: undefined }).ok).toBe(false)
    expect(windowFromContextFile(file({ at: (NOW + 3_600_000) / 1000 }), { ...o, mtimeMs: NOW + 3_600_000 }).ok).toBe(
      false,
    )
    expect(windowFromContextFile(file({ at: (NOW + 30_000) / 1000 }), { ...o, mtimeMs: NOW + 30_000 }).ok).toBe(true)
    // the earlier of the two times counts: a file stamped far ahead but really written now is not from the future
    expect(windowFromContextFile(file({ at: (NOW + 3_600_000) / 1000 }), o).ok).toBe(true)
  })
  it.each([
    ['a bool', true],
    ['a float', 1_000_000.5],
    ['a string', '1000000'],
    ['zero', 0],
    ['below the floor', 999],
    ['above the cap', 20_000_001],
    ['missing', undefined],
  ])('%s as the window is refused', (_n, w) => {
    expect(windowFromContextFile(file({ window: w }), o).ok).toBe(false)
  })
  it('the path sits beside the usage file', () => {
    expect(workerContextPath('/home/alex/.talos', 'trip')).toBe('/home/alex/.talos/workers/trip/context.json')
  })
})

describe('an SDK thread’s reading: source, and the SDK window ids', () => {
  const sdkFile = (extra: Record<string, unknown> = {}) => ({
    v: 1,
    session_id: SID,
    at: NOW / 1000,
    rate_limits: { five_hour: { used_percentage: 12, resets_at: LATER_S } },
    ...extra,
  })
  const LATER_S = Date.parse(LATER) / 1000
  const o = { sessionId: SID, nowMs: NOW }

  it('a file that says source sdk gives readings marked sdk; a pane’s file (no source) gives none marked', () => {
    const sdk = readingsFromUsageFile(sdkFile({ source: 'sdk' }), o)
    expect(sdk.ok && sdk.readings).toEqual([expect.objectContaining({ kind: 'five_hour', source: 'sdk' })])
    const pane = readingsFromUsageFile(sdkFile(), o)
    expect(pane.ok && pane.readings[0]).not.toHaveProperty('source')
    // only the one word counts: anything else a file says is not carried
    const other = readingsFromUsageFile(sdkFile({ source: 'pane' }), o)
    expect(other.ok && other.readings[0]).not.toHaveProperty('source')
  })
  it('the state parses with source, and an app that predates the field (strict, no source) refuses it unless it is stripped', () => {
    const reading = { kind: 'seven_day', percent: 1, source: 'sdk' as const }
    const state = { session_id: 'm', source: 'mod', capabilities: [], at: ago(1), rate_limits: [reading] }
    expect(SessionState.safeParse(state).success).toBe(true)
    // the old app's schema: this one's reading object without `source`
    const old = z.strictObject({ kind: z.string(), percent: z.number().optional() })
    expect(old.safeParse(reading).success).toBe(false)
    expect(old.safeParse(withoutSource([reading])[0]).success).toBe(true)
  })
  it('maps plan kinds to W0’s window ids and back, and leaves other kinds alone', () => {
    const kinds = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_fable', 'spend_limit', 'extra']
    expect(kinds.map(limitIdOfKind)).toEqual([
      'session',
      'weekly',
      'weekly_opus',
      'weekly_fable',
      'spend_limit',
      'extra',
    ])
    expect(kinds.map(limitIdOfKind).map(kindOfLimitId)).toEqual(kinds)
  })
})
