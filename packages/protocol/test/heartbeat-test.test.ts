import { describe, expect, it } from 'vitest'
import {
  configHash,
  HEARTBEAT_TEST_VALID_MS,
  HeartbeatConfig,
  type HeartbeatConfigT,
  heartbeatTestPassed,
  parseHeartbeatTestResult,
} from '../src/index.ts'

const NOW = Date.parse('2026-10-28T15:40:00.000Z')

const config = (over: Record<string, unknown> = {}): HeartbeatConfigT =>
  HeartbeatConfig.parse({
    schema: 'talos.heartbeat/1',
    mode: 'shadow',
    sources: [
      {
        id: 'github',
        kind: 'github',
        enabled: true,
        class: 'own',
        args: { repos: ['example-org/example-repo'] },
        timeout_s: 30,
      },
      { id: 'inbox', kind: 'inbox', enabled: true, args: {}, timeout_s: 30 },
      { id: 'disk', kind: 'command', enabled: false, args: { argv: ['/usr/bin/true'] }, timeout_s: 30 },
    ],
    mutes: [],
    wake_cap_per_day: 3,
    run_timeout_s: 120,
    ...over,
  })
const row = (id: string, o: Record<string, unknown> = {}) => ({
  id,
  ok: true,
  ms: 900,
  read: 3,
  act: 0,
  fyi: 1,
  dropped: 2,
  held: 0,
  unreadable: 0,
  ...o,
})
const result = (c: HeartbeatConfigT, o: Record<string, unknown> = {}) => ({
  config_hash: configHash(c),
  at: '2026-10-28T15:32:10.120Z',
  window_h: 24,
  sources: [row('github'), row('inbox')],
  ...o,
})
const read = (r: unknown) => {
  const p = parseHeartbeatTestResult(r)
  if (!p.ok) throw new Error(p.problem)
  return p.result
}

describe('parseHeartbeatTestResult', () => {
  it('one unreadable source row costs that row and blocks a pass, not the whole result', () => {
    const c = config()
    const r = read(result(c, { sources: [row('github'), { id: 'inbox', ok: 'maybe' }, 'junk', row('inbox')] }))
    expect(r.sources.map((s) => s.id)).toEqual(['github', 'inbox'])
    expect(r.unreadable_rows).toBe(2)
    expect(heartbeatTestPassed(r, c, NOW)).toBe(false)
  })
})

describe('heartbeatTestPassed', () => {
  const c = config()
  const ok = () => read(result(c))

  it('a pass goes stale after 24 hours, and a result from the future is not trusted', () => {
    const r = ok()
    expect(heartbeatTestPassed(r, c, NOW)).toBe(true)
    expect(heartbeatTestPassed(r, { ...c, wake_cap_per_day: 4 }, NOW)).toBe(false)
    expect(heartbeatTestPassed(r, c, Date.parse(r.at) + HEARTBEAT_TEST_VALID_MS + 1)).toBe(false)
    expect(heartbeatTestPassed(r, c, Date.parse(r.at) - 3600_000)).toBe(false)
  })
})
