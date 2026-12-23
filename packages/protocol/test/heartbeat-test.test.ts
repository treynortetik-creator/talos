// The Heartbeat test frames and the reader for their result (HB5). The golden frames in fixtures/frames/ go through the real
// parser; older, newer and hostile results go through the real reader.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  configHash,
  HEARTBEAT_TEST_VALID_MS,
  HeartbeatConfig,
  type HeartbeatConfigT,
  heartbeatTestPassed,
  parseFrame,
  parseHeartbeatTestResult,
} from '../src/index.ts'

const fixture = (n: string) =>
  JSON.parse(readFileSync(new URL(`../fixtures/frames/${n}.json`, import.meta.url), 'utf8'))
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

describe('heartbeat.test and heartbeat.test_result frames', () => {
  it('a config key or source kind from a newer app does not kill the frame (work.enabled lesson)', () => {
    const f = fixture('heartbeat.test')
    const newer = {
      ...f,
      config: { ...f.config, future_key: { x: 1 }, sources: [...f.config.sources, { id: 'cal', kind: 'calendar-v9' }] },
    }
    expect(parseFrame(newer).ok).toBe(true)
  })

  it('an unsigned heartbeat.test is refused (it is an owner frame)', () => {
    const { osig: _o, ...unsigned } = fixture('heartbeat.test')
    expect(parseFrame(unsigned).ok).toBe(false)
  })
})

describe('parseHeartbeatTestResult', () => {
  it('an old result (only the required keys) reads, with the rest empty', () => {
    const c = config()
    const r = read({
      config_hash: configHash(c),
      at: '2026-10-28T15:32:10Z',
      window_h: 8,
      sources: [{ id: 'github', ok: true, ms: 5 }],
    })
    expect(r.would_wake).toEqual([])
    expect(r.held).toBe(0)
    expect(r.est_wakes).toBeNull()
  })

  it('one unreadable source row costs that row and blocks a pass, not the whole result', () => {
    const c = config()
    const r = read(result(c, { sources: [row('github'), { id: 'inbox', ok: 'maybe' }, 'junk', row('inbox')] }))
    expect(r.sources.map((s) => s.id)).toEqual(['github', 'inbox'])
    expect(r.unreadable_rows).toBe(2)
    expect(heartbeatTestPassed(r, c, NOW)).toBe(false)
  })

  it('hostile text from a source is escaped, and a failed source with no reason still says it failed', () => {
    const c = config()
    const r = read(
      result(c, { sources: [row('github', { ok: false, error: 'bad ‮evil\u0007' }), row('inbox', { ok: false })] }),
    )
    expect(r.sources[0]?.error).toBe('bad ⟦U+202E⟧evil⟦U+0007⟧')
    expect(r.sources[1]?.error).toBe('no reason was given')
  })
})

describe('heartbeatTestPassed', () => {
  const c = config()
  const ok = () => read(result(c))

  it('a failed source fails it', () => {
    const r = read(result(c, { sources: [row('github'), row('inbox', { ok: false, error: 'gh not signed in' })] }))
    expect(heartbeatTestPassed(r, c, NOW)).toBe(false)
  })

  it('a result for another config (any change, even a mute) fails it', () => {
    const changed = config({ wake_cap_per_day: 4 })
    expect(heartbeatTestPassed(ok(), changed, NOW)).toBe(false)
  })

  it('a pass goes stale after 24 hours, and a result from the future is not trusted', () => {
    const r = ok()
    expect(heartbeatTestPassed(r, c, Date.parse(r.at) + HEARTBEAT_TEST_VALID_MS + 1)).toBe(false)
    expect(heartbeatTestPassed(r, c, Date.parse(r.at) - 3600_000)).toBe(false)
  })

  it('a config with every source off cannot pass', () => {
    const off = config({
      sources: [{ id: 'inbox', kind: 'inbox', enabled: false, args: {}, timeout_s: 30 }],
    })
    const r = read({ config_hash: configHash(off), at: '2026-10-28T15:32:10Z', window_h: 24, sources: [] })
    expect(heartbeatTestPassed(r, off, NOW)).toBe(false)
  })
})

describe('HB5b review: mode, "if live" and a broken run', () => {
  const pass = () => {
    const raw = JSON.parse(
      readFileSync(new URL('../../testkit/fixtures/heartbeat-frames/01-test-pass.json', import.meta.url), 'utf8'),
    ).result
    return { ...raw, config_hash: configHash(config()), at: new Date(NOW).toISOString() }
  }
  it('reads mode, the "if live" lines and an error; unknown values degrade to null, never refuse the frame', () => {
    const r = parseHeartbeatTestResult({
      ...pass(),
      mode: 'shadow',
      error: 'The test could not finish.',
      if_live: {
        would_wake: [{ source: 'github', title: 'T', why: 'w' }],
        would_post: [],
        est_wakes: 1,
        est_tokens: 180000,
      },
    })
    expect(r.ok && r.result.mode).toBe('shadow')
    expect(r.ok && r.result.error).toBe('The test could not finish.')
    expect(r.ok && r.result.if_live?.would_wake).toHaveLength(1)
    const odd = parseHeartbeatTestResult({ ...pass(), mode: 'sideways', if_live: 7, error: 5 })
    expect(odd.ok && [odd.result.mode, odd.result.if_live, odd.result.error]).toEqual([null, null, null])
  })
  it('a result that says it broke is never a pass, even when every source row is ok', () => {
    const r = parseHeartbeatTestResult({ ...pass(), error: 'The test could not finish.' })
    expect(r.ok && heartbeatTestPassed(r.result, config(), NOW)).toBe(false)
    const clean = parseHeartbeatTestResult(pass())
    expect(clean.ok && heartbeatTestPassed(clean.result, config(), NOW)).toBe(true)
  })
})
