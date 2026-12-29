import { describe, expect, it } from 'vitest'
import {
  HEARTBEAT_META_KEY,
  HeartbeatItem,
  HeartbeatResult,
  HeartbeatSourceConfig,
  heartbeatMuteOnlyChange,
  parseHeartbeatSourceResponse,
} from '../src/index.ts'

const T1 = '2026-10-05T13:45:00.000Z'
const T2 = '2026-10-05T16:15:00.000Z'
const item = (over: Record<string, unknown> = {}) => ({
  source: 'gh-main',
  key: 'pr:acme/widgets#12',
  sig: 'a1',
  title: 'Add a widget',
  url: 'https://example.com/acme/widgets/pull/12',
  level: 'fyi',
  class: 'own',
  why: 'github.pr-open',
  deadline: null,
  first_seen: T1,
  last_seen: T2,
  count: 2,
  ...over,
})
const gh = { id: 'gh-main', kind: 'github', enabled: true, args: { repos: ['acme/widgets'] }, timeout_s: 30 }
const inbox = { id: 'inbox', kind: 'inbox', enabled: true, args: {}, timeout_s: 20 }
const cmd = {
  id: 'work-watch',
  kind: 'command',
  enabled: true,
  args: { argv: ['/usr/bin/python3', '/home/alex/watch.py', 'check'] },
  timeout_s: 60,
}
const config = (over: Record<string, unknown> = {}) => ({
  schema: 'talos.heartbeat/1',
  mode: 'shadow',
  sources: [gh, inbox],
  mutes: [{ source: 'gh-main', key: 'pr:acme/widgets#7', until: '2026-10-12T00:00:00.000Z' }],
  wake_cap_per_day: 3,
  run_timeout_s: 120,
  ...over,
})
const metaOf = (c: unknown) => ({ [HEARTBEAT_META_KEY]: c })

describe('BUG 4: ItemUrl is https only and shows what it opens', () => {
  const url = (u: string) => HeartbeatItem.safeParse(item({ url: u })).success
  it('refuses http, javascript, data, file and relative links', () => {
    for (const u of ['http://example.com/a', 'javascript:alert(1)', 'data:text/html,hi', 'file:///home/alex/x', '/a/b'])
      expect(url(u), u).toBe(false)
  })
  it('refuses a bidi override, zero-width, C1 and NUL character anywhere in the link', () => {
    for (const bad of ['‮', '​', '⁦', '\u0085', '\u009f', '\u0000', '­', '﻿', ' ', ' '])
      expect(url(`https://example.com/a${bad}b`), JSON.stringify(bad)).toBe(false)
  })
  it('refuses a link with a login in it (what is shown first is not the host)', () => {
    expect(url(`https://example.com${'@'}evil.example/x`)).toBe(false)
  })
})

const answer = (items: unknown[]) =>
  JSON.stringify({ schema: 'talos.heartbeat-source/1', status: 'ok', cursor: null, items })

describe('HeartbeatConfig: limits and per-kind args', () => {
  const src = (over: Record<string, unknown>) => HeartbeatSourceConfig.safeParse({ ...inbox, ...over }).success
  it('command: argv 1 to 20 strings, argv[0] absolute, run directly', () => {
    const c = (args: unknown) => src({ kind: 'command', args })
    expect(c({ argv: ['/usr/bin/true'] })).toBe(true)
    expect([c({ argv: [] }), c({ argv: ['true'] }), c({ argv: ['./true'] }), c({ argv: [1] }), c({})]).toEqual([
      false,
      false,
      false,
      false,
      false,
    ])
    expect(c({ argv: ['/bin/x', ...Array.from({ length: 19 }, () => 'a')] })).toBe(true)
    expect(c({ argv: ['/bin/x', ...Array.from({ length: 20 }, () => 'a')] })).toBe(false)
    expect(c({ argv: ['/bin/x', 'a\u0000b'] })).toBe(false)
    expect(c({ argv: ['/bin/x'], shell: true })).toBe(false)
  })
})

describe('BUG 2: mute-only change compares the raw heartbeat', () => {
  const NOW = '2026-10-05T12:00:00.000Z'
  const base = metaOf(config())
  it('any other change is high: sources, cap, mode, timeouts, other meta keys', () => {
    expect(heartbeatMuteOnlyChange(base, metaOf(config({ wake_cap_per_day: 4 })), NOW)).toBe(false)
    expect(heartbeatMuteOnlyChange(base, metaOf(config({ mode: 'live' })), NOW)).toBe(false)
    expect(heartbeatMuteOnlyChange(base, metaOf(config({ run_timeout_s: 100 })), NOW)).toBe(false)
    expect(heartbeatMuteOnlyChange(base, metaOf(config({ sources: [gh, { ...inbox, timeout_s: 21 }] })), NOW)).toBe(
      false,
    )
    expect(heartbeatMuteOnlyChange(base, metaOf(config({ mutes: [], future_cap: 99 })), NOW)).toBe(false)
    expect(heartbeatMuteOnlyChange(base, metaOf(config({ mutes: [] })), NOW)).toBe(true)
  })
})

describe('R2-2: dropped items are visible in the result', () => {
  const lv = (silent: number, fyi: number, act: number) => ({ silent, fyi, act })
  const res = (outcome: string, unreadable: number) => ({
    run_key: '2026-10-05T0945',
    outcome,
    items_seen: 0,
    items_new: 0,
    seen_by_level: lv(0, 0, 0),
    new_by_level: lv(0, 0, 0),
    sources: [{ id: 'gh-main', ok: true, ms: 10, unreadable }],
  })
  it('a source that sent items of which ALL were unreadable cannot be reported silent; partial is allowed', () => {
    const r = parseHeartbeatSourceResponse(answer([{ nope: 1 }, { level: 'loud' }]))
    expect(r.ok && [r.items.length, r.unreadable]).toEqual([0, 2])
    const unreadable = r.ok ? r.unreadable : 0
    expect(HeartbeatResult.safeParse(res('silent', unreadable)).success).toBe(false)
    expect(HeartbeatResult.safeParse(res('partial', unreadable)).success).toBe(true)
  })
})

describe('R2-3: environment names that change how a program loads or finds things are refused', () => {
  const env = (name: string) =>
    HeartbeatSourceConfig.safeParse({ ...cmd, args: { argv: ['/bin/x'], env: { [name]: 'x' } } }).success
  const refused = ['LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'PYTHONPATH', 'BASH_ENV', 'PATH', 'HOME']
  for (const n of refused) it(`${n} is refused`, () => expect(env(n)).toBe(false))
})

describe('R2-4: no secrets in env (it is shown on the approval card and stored in jobs.json)', () => {
  const val = (v: string) =>
    HeartbeatSourceConfig.safeParse({ ...cmd, args: { argv: ['/bin/x'], env: { FOO: v } } }).success
  const secrets = [
    'gh' + 'p_abcdefghijklmnopqrstuvwxyz0123456789',
    'gho_abcdef',
    'github_pat_11ABC',
    'xox' + 'b-1234-abcd',
    'xox' + 'p-1234-abcd',
    'sk-abc',
    'AKI' + 'AIOSFODNN7EXAMPLE',
  ]
  for (const v of secrets) it(`${v.slice(0, 8)}… is refused`, () => expect(val(v)).toBe(false))
})
