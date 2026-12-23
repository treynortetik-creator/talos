// gate-reads: packages/protocol/fixtures/wake-decision/*
// The reader-side checks on a thread's wake file (wake-decision.ts). Same-uid code can write `workers/<id>/wake`, so the reader
// (the Mac's WorkerWakes.takeWakes, the Linux supervisor's takeWake) is the place of record: freshness by `at`, the reader's own
// gap and hourly cap on restart and fresh, fresh only when idle, and a notice for every control it carries out. The vectors in
// fixtures/wake-decision/ are hand-written expectations; the Swift reader runs the same files.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AGENT_REQUEST_MIN_GAP_MS,
  AGENT_RESTARTS_PER_HOUR,
  WAKE_AUDIT_EVENTS,
  WAKE_CAP_WINDOW_MS,
  WAKE_CAPPED_PER_HOUR,
  WAKE_MIN_GAP_MS,
  WAKE_NOTICE,
  WAKE_REFUSAL_WHYS,
  type WakeDecisionInputT,
  WakeFile,
  WakeState,
  wakeDecision,
} from '../src/index.ts'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'wake-decision')
type Vector = {
  name: string
  input: Omit<WakeDecisionInputT, 'wake'> & { wake: unknown }
  output: Record<string, unknown>
}
const vectors: Vector[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => ({ name: f, ...JSON.parse(readFileSync(join(dir, f), 'utf8')) }))

/** Every vector goes through the real wake-file parser first, exactly as a reader gets it off disk. */
const run = (v: Vector) => wakeDecision({ ...v.input, wake: WakeFile.parse(v.input.wake) })

describe('wake decision vectors (shared with the Swift reader)', () => {
  for (const v of vectors) it(v.name, () => expect(run(v)).toEqual(v.output))

  it('the vectors cover every refusal reason, audit kind, action and notice template', () => {
    const outs = vectors.map((v) => v.output)
    for (const why of WAKE_REFUSAL_WHYS)
      expect(
        outs.some((o) => o.why === why),
        why,
      ).toBe(true)
    for (const a of WAKE_AUDIT_EVENTS)
      expect(
        outs.some((o) => o.audit === a),
        a,
      ).toBe(true)
    for (const action of ['pointer', 'park', 'resume', 'restart', 'fresh'])
      expect(
        vectors.some((v) => (v.input.wake as { action: string }).action === action),
        action,
      ).toBe(true)
    const notices = outs.map((o) => o.notice).filter((n): n is string => typeof n === 'string')
    const opening = (t: string) => t.slice(0, t.search(/[{(]/) > 0 ? t.search(/[{(]/) : 20)
    for (const [k, t] of Object.entries(WAKE_NOTICE))
      expect(
        notices.some((n) => n.startsWith(opening(t))),
        k,
      ).toBe(true)
  })
})

describe('the reader’s own limits', () => {
  it('20 s apart and 12 an hour per thread: out of a person’s reach, a stop for a loop; Main’s own restart rules are apart', () => {
    expect(WAKE_MIN_GAP_MS).toBe(20_000)
    expect(WAKE_CAPPED_PER_HOUR).toBe(12)
    expect(WAKE_CAP_WINDOW_MS).toBe(3_600_000)
    expect(AGENT_REQUEST_MIN_GAP_MS).toBe(120_000) // Main's, unchanged
    expect(AGENT_RESTARTS_PER_HOUR).toBe(3)
  })
})

describe('the cap check the bridge also runs before it writes', () => {
  it('the reader state file: a good one parses, anything else does not', () => {
    const good = {
      v: 1,
      taken: [
        { at: 1, action: 'restart' },
        { at: 2, action: 'fresh' },
      ],
    }
    expect(WakeState.parse(good)).toEqual(good)
    for (const bad of [
      { v: 2, taken: [] },
      { v: 1, taken: [1, 2] },
      { v: 1, taken: [{ at: 1, action: 'park' }] },
      { v: 1, taken: Array(17).fill({ at: 1, action: 'restart' }) },
      {},
    ])
      expect(WakeState.safeParse(bad).success, JSON.stringify(bad).slice(0, 40)).toBe(false)
  })
})

describe('the wake file counter key (no longer used)', () => {
  const base = { v: 1, thread_id: 'trip', at: '2026-11-13T12:00:00.000Z', reason: 'control', action: 'restart' }
  it('a file written with one still parses, whatever the value; nothing decides on it', () => {
    for (const c of [1, 0, -1, 1.5, '7', null, Number.MAX_SAFE_INTEGER + 2]) {
      const r = WakeFile.safeParse({ ...base, counter: c })
      expect(r.success, String(c)).toBe(true)
    }
    const now = Date.parse(base.at)
    const a = wakeDecision({ wake: WakeFile.parse({ ...base, counter: 1 }), now, recentTaken: [], threadIdle: true })
    const b = wakeDecision({
      wake: WakeFile.parse({ ...base, counter: Number.MAX_SAFE_INTEGER }),
      now,
      recentTaken: [],
      threadIdle: true,
    })
    expect(a).toEqual(b)
  })
})
