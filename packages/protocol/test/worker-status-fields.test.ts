// The late, optional fields of a workers.json entry (`needs_you`, `stopped_why`, `turn_started_at`) and Main's `needs_you` in
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { MainRestartCheckFile, readWorkersFile, WorkerEntry, WorkersFile } from '../src/index.ts'

const entry = (x: Record<string, unknown> = {}) => ({ state: 'parked', tmux: 't-trip', cwd: '/home/alex/trip', ...x })
const file = (threads: Record<string, unknown>) =>
  JSON.stringify({ v: 1, supervisor: { pid: 1, heartbeat_at: '2026-11-12T10:00:00.000Z' }, threads })

describe('workers.json entry: the status fields', () => {
  it('an entry an older Mac wrote has none of them', () => {
    const e = WorkerEntry.parse(entry())
    expect(e.needs_you).toBeUndefined()
    expect(e.stopped_why).toBeUndefined()
    expect(e.turn_started_at).toBeUndefined()
  })

  it('a value that does not fit is none (or unknown) for that entry, never the file, and the other threads read', () => {
    const r = readWorkersFile(
      file({
        trip: entry({ needs_you: { kind: 7 }, stopped_why: 'solar_flare', turn_started_at: 'soon' }),
        garden: entry({ stopped_why: 'idle' }),
        nulls: entry({ needs_you: null, stopped_why: null, turn_started_at: null }),
      }),
    )
    expect(r?.unavailable).toEqual([])
    expect(r?.threads.trip?.needs_you).toBeUndefined()
    expect(r?.threads.trip?.stopped_why).toBe('unknown')
    expect(r?.threads.trip?.turn_started_at).toBeUndefined()
    expect(r?.threads.garden?.stopped_why).toBe('idle')
    expect(r?.threads.nulls?.needs_you ?? null).toBeNull()
    expect(r?.threads.nulls?.stopped_why ?? null).toBeNull()
  })

  it('an older reader (the schema before these fields) reads the new entry whole', () => {
    const Old = WorkersFile.extend({
      threads: z.record(z.string(), WorkerEntry.omit({ needs_you: true, stopped_why: true, turn_started_at: true })),
    })
    const r = Old.safeParse(
      JSON.parse(
        file({
          trip: entry({
            needs_you: { kind: 'trust', since: '2026-11-12T10:00:00.000Z' },
            stopped_why: 'idle',
            turn_started_at: '2026-11-12T10:00:00.000Z',
          }),
        }),
      ),
    )
    expect(r.success).toBe(true)
  })
})

describe("main-restart-check.json: Main's needs_you", () => {
  const base = { v: 1, at: '2026-11-12T10:00:00Z', will_return: true, reasons: [] }
  it('reads when written, is absent from an older app, and one that does not fit is none, never the file', () => {
    expect(MainRestartCheckFile.parse(base).needs_you).toBeUndefined()
    expect(
      MainRestartCheckFile.parse({ ...base, needs_you: { kind: 'folder trust', since: '2026-11-12T10:00:00Z' } })
        .needs_you,
    ).toEqual({ kind: 'folder trust', since: '2026-11-12T10:00:00Z' })
    const bad = MainRestartCheckFile.safeParse({ ...base, needs_you: { kind: '', since: 'x' } })
    expect(bad.success && bad.data.needs_you).toBe(undefined)
  })
})
