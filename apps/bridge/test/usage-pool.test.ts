import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DedicatedConfig, type RateLimitT, type WorkersFileT, workerUsagePath } from '@talos-app/protocol'
import { governor } from '../src/router/governor.ts'
import { UsagePool } from '../src/router/usage-pool.ts'

const SID = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const T0 = Date.parse('2026-11-12T18:00:00.000Z')
const RESET = Date.parse('2099-11-15T00:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function home() {
  const d = mkdtempSync(join(tmpdir(), 'usage-pool-'))
  dirs.push(d)
  return d
}
const workers = (threads: Record<string, string | undefined>): WorkersFileT =>
  ({
    v: 1,
    supervisor: { pid: 1, heartbeat_at: iso(T0), workers_supported: true },
    unavailable: [],
    threads: Object.fromEntries(
      Object.entries(threads).map(([id, sid]) => [
        id,
        { state: 'live', session_id: sid, tmux: `t-${id}`, pane_pid: 0, cwd: '/home/alex/x', error: null },
      ]),
    ),
  }) as unknown as WorkersFileT

/** A usage file as the recorder writes it, `atMs` its time (the file's mtime set to match). */
function writeUsage(h: string, thread: string, atMs: number, seven: number, extra: Record<string, unknown> = {}) {
  const p = workerUsagePath(h, thread)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(
    p,
    JSON.stringify({
      v: 1,
      session_id: SID,
      at: atMs / 1000,
      rate_limits: { seven_day: { used_percentage: seven, resets_at: RESET / 1000 } },
      ...extra,
    }),
  )
  utimesSync(p, atMs / 1000, atMs / 1000)
}
const seven = (rs: RateLimitT[]) => rs.find((r) => r.kind === 'seven_day')

describe('the newest reading of any session is the one shown', () => {
  test('the newest reading wins and the weekly reset clears it', () => {
    const h = home()
    const pool = new UsagePool()
    writeUsage(h, 'trip', RESET - 60_000, 99)
    writeUsage(h, 'work', RESET - 90_000, 27)
    pool.readThreads(h, workers({ trip: SID, work: SID }), RESET - 30_000)
    expect(seven(pool.readings(undefined, RESET - 30_000))?.percent).toBe(99)
    expect(seven(pool.readings(undefined, RESET + 1))).toBeUndefined()
  })
})

describe('the governor with readings of mixed age', () => {
  const settings = DedicatedConfig.parse({ enabled: true, governor: { on: true } })
  const at = (pct: number, ageMin: number, over: Partial<RateLimitT> = {}): RateLimitT => ({
    kind: 'seven_day',
    percent: pct,
    resets_at: iso(RESET),
    as_of: iso(T0 - ageMin * 60_000),
    ...over,
  })

  test('a fresh high reading parks; the same reading 31 minutes old is no reading (unknown, as a missing one is today)', () => {
    expect(governor(settings, { rate_limits: [at(96, 5)] }, T0)).toEqual({ state: 'park_all', resets_at: iso(RESET) })
    expect(governor(settings, { rate_limits: [at(96, 31)] }, T0)).toEqual({ state: 'unknown' })
    expect(governor(settings, { rate_limits: [] }, T0)).toEqual({ state: 'unknown' })
  })
})
