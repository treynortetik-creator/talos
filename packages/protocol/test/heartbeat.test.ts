// gate-reads: packages/testkit/fixtures/heartbeat/*
import { describe, expect, it } from 'vitest'
import {
  HEARTBEAT_META_KEY,
  HeartbeatItem,
  HeartbeatResult,
  HeartbeatSourceConfig,
  HeartbeatSourceItem,
  heartbeatConfigFromMeta,
  heartbeatMetaProblem,
  heartbeatMuteMatches,
  heartbeatMuteOnlyChange,
  parseHeartbeatSourceResponse,
  visibleMetaText,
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

// The one place untrusted text is escaped: a source's answer.
describe('source item text is capped and escaped once, at the source parse', () => {
  const { source: _s, first_seen: _f, last_seen: _l, count: _c, ...bare } = item()
  const src = (over: Record<string, unknown>) => HeartbeatSourceItem.parse({ ...bare, ...over })
  it('title is capped at 120 code points and detail at 500, then escaped; a cut text ends with …', () => {
    expect(src({ title: 'T'.repeat(121) }).title).toBe(`${'T'.repeat(120)}…`)
    expect(src({ title: 'T'.repeat(120) }).title).toBe('T'.repeat(120))
    expect(src({ detail: 'D'.repeat(501) }).detail).toBe(`${'D'.repeat(500)}…`)
    expect(src({ detail: 'D'.repeat(500) }).detail).toBe('D'.repeat(500))
  })
  it('caps and escapes a hostile detail the way visibleMetaText does', () => {
    const hostile = `ok‮​\u0000${'A'.repeat(50 * 1024)}`
    const d = src({ detail: hostile }).detail as string
    for (const raw of ['‮', '​', '\u0000']) expect(d.includes(raw)).toBe(false)
    expect(d.startsWith(`${visibleMetaText('ok‮​\u0000')}AAA`)).toBe(true)
    expect(d.endsWith('…')).toBe(true)
    expect(new TextEncoder().encode(d).length).toBeLessThan(8 * 1024)
  })
})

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

describe('R2-1: text is escaped in exactly one place', () => {
  it('raw hidden characters fed straight to the store are refused, not escaped', () => {
    for (const f of ['title', 'detail', 'why'])
      expect(HeartbeatItem.safeParse(item({ [f]: `a‮b` })).success, f).toBe(false)
    expect(HeartbeatItem.safeParse(item({ title: '​' })).success).toBe(false)
  })
})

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
  it('command: cwd is absolute, env has at most 10 names matching [A-Z_][A-Z0-9_]*', () => {
    const c = (extra: Record<string, unknown>) => src({ kind: 'command', args: { argv: ['/bin/x'], ...extra } })
    expect([c({ cwd: '/home/alex' }), c({ cwd: 'home' }), c({ cwd: '../x' })]).toEqual([true, false, false])
    expect(c({ env: { FOO_1: 'x', _B: 'y' } })).toBe(true)
    for (const bad of ['foo', '1A', 'A-B', 'A B', ''] as const) expect(c({ env: { [bad]: 'x' } }), bad).toBe(false)
    const env = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`V${i}`, 'x']))
    expect(c({ env: env(10) })).toBe(true)
    expect(c({ env: env(11) })).toBe(false)
  })
})

describe('BUG 7: the read side is loose at every depth', () => {
  const read = (c: unknown) => heartbeatConfigFromMeta(metaOf(c))
  it('unknown keys inside a source, its args, a mute and the config are ignored', () => {
    const c = config({
      future: 1,
      sources: [
        { ...gh, extra: 1, args: { repos: ['acme/widgets'], branch: 'main' } },
        { ...cmd, args: { ...cmd.args, shell: true } },
      ],
      mutes: [{ source: 'gh-main', key: 'k', until: T2, note: 'x' }],
    })
    const r = read(c)
    expect(r && 'config' in r).toBe(true)
    if (r && 'config' in r) {
      expect(r.config.sources).toHaveLength(2)
      expect(JSON.stringify(r.config)).not.toContain('branch')
    }
  })
  it('none, readable, or a plain problem; an unknown source kind is skipped (with its mutes) and counted', () => {
    expect(heartbeatConfigFromMeta(null)).toBeNull()
    expect(heartbeatConfigFromMeta({ heartbeat: config() })).toBeNull() // the old key is not Heartbeat's
    const future = config({
      sources: [gh, { id: 'chat', kind: 'slack', enabled: true, args: { x: 1 }, timeout_s: 10 }],
      mutes: [{ source: 'chat', until: T2 }],
    })
    const r = read(future)
    expect(r && 'config' in r && [r.config.sources.length, r.config.mutes.length, r.skipped]).toEqual([1, 0, 1])
    const bad = read({ sources: 'x' })
    expect(bad && 'problem' in bad).toBe(true)
  })
})

describe('BUG 6: the strict check every write path asks (heartbeatMetaProblem)', () => {
  const times = { type: 'times' }
  it('an unreadable heartbeat is refused with a plain message', () => {
    const p = heartbeatMetaProblem(metaOf({ sources: 'x' }), times)
    expect(p).toMatch(/not valid/)
    expect(p).toContain('Nothing was saved')
  })
})

describe('BUG 2: mute-only change compares the raw heartbeat', () => {
  const NOW = '2026-10-05T12:00:00.000Z'
  const base = metaOf(config())
  const withMutes = (mutes: unknown, extra: Record<string, unknown> = {}) => metaOf({ ...config(extra), mutes })
  const mute = (over: Record<string, unknown>) => ({
    source: 'gh-main',
    key: 'pr:acme/widgets#9',
    until: '2026-10-20T00:00:00.000Z',
    ...over,
  })
  const kept = config().mutes
  it('adding an exact-key mute ending within 30 days is a mute-only change', () => {
    expect(heartbeatMuteOnlyChange(base, withMutes([...kept, mute({})]), NOW)).toBe(true)
  })
  it('a whole-source mute (no key) is not low risk, whatever its end', () => {
    const { key: _k, ...whole } = mute({})
    expect(heartbeatMuteOnlyChange(base, withMutes([...kept, whole]), NOW)).toBe(false)
  })
  it('a mute longer than 30 days is not low risk', () => {
    expect(heartbeatMuteOnlyChange(base, withMutes([...kept, mute({ until: '2026-12-31T00:00:00.000Z' })]), NOW)).toBe(
      false,
    )
  })
  it('an unknown key smuggled in beside a mute change that otherwise would pass is high (the old loose compare said low)', () => {
    const loose = metaOf({ ...config(), wake_cap_per_day: 3, extra_cap: 999, mutes: [] })
    expect(heartbeatMuteOnlyChange(base, loose, NOW)).toBe(false)
  })
  it('any other change is high: sources, cap, mode, timeouts, other meta keys', () => {
    expect(heartbeatMuteOnlyChange(base, metaOf(config({ wake_cap_per_day: 4 })), NOW)).toBe(false)
    expect(heartbeatMuteOnlyChange(base, metaOf(config({ mode: 'live' })), NOW)).toBe(false)
    expect(heartbeatMuteOnlyChange(base, metaOf(config({ run_timeout_s: 100 })), NOW)).toBe(false)
    expect(heartbeatMuteOnlyChange(base, metaOf(config({ sources: [gh, { ...inbox, timeout_s: 21 }] })), NOW)).toBe(
      false,
    )
    expect(heartbeatMuteOnlyChange(base, { ...base, extra: 1 }, NOW)).toBe(false)
  })
})

describe('source process I/O', () => {
  it('not JSON, a wrong schema, an unknown status, and ok carrying an error are source errors', () => {
    const ok = { schema: 'talos.heartbeat-source/1', status: 'ok', cursor: null, items: [] }
    const bad = (o: unknown) => parseHeartbeatSourceResponse(typeof o === 'string' ? o : JSON.stringify(o))
    for (const o of [
      '{oops',
      '',
      '[]',
      { ...ok, schema: 'talos.heartbeat-source/9' },
      { ...ok, status: 'maybe' },
      { ...ok, error: 'but fine' },
      { ...ok, items: 'x' },
      { schema: ok.schema, status: 'ok', items: [] },
    ])
      expect(bad(o).ok, JSON.stringify(o)).toBe(false)
  })
  it('an ok answer with no items key is an error, never an empty list', () => {
    expect(
      parseHeartbeatSourceResponse(JSON.stringify({ schema: 'talos.heartbeat-source/1', status: 'ok', cursor: null }))
        .ok,
    ).toBe(false)
  })
  it('hostile text in an item or an error is capped and escaped on the way in', () => {
    const r = parseHeartbeatSourceResponse(
      JSON.stringify({
        schema: 'talos.heartbeat-source/1',
        status: 'ok',
        cursor: null,
        items: [
          {
            key: 'k',
            sig: 's',
            title: `‮${'t'.repeat(500)}`,
            level: 'act',
            class: 'work',
            why: 'r',
            deadline: null,
            url: 'javascript:1',
          },
          { key: 'k2', sig: 's', title: `‮x`, level: 'act', class: 'work', why: 'r', deadline: null },
        ],
      }),
    )
    expect(r.ok && r.items).toHaveLength(1) // the javascript: url costs that one item
    expect(r.ok && r.unreadable).toBe(1)
    expect(r.ok && r.items[0]?.title).toBe('⟦U+202E⟧x')
    const e = parseHeartbeatSourceResponse(
      JSON.stringify({ schema: 'talos.heartbeat-source/1', status: 'error', error: `‮${'e'.repeat(9000)}` }),
    )
    expect(!e.ok && e.error.startsWith('⟦U+202E⟧eee')).toBe(true)
    expect(!e.ok && e.error.length).toBeLessThan(260)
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
  const refused = [
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'DYLD_LIBRARY_PATH',
    'NODE_OPTIONS',
    'NODE_PATH',
    'PYTHONPATH',
    'PYTHONSTARTUP',
    'PYTHONHOME',
    'PERL5LIB',
    'PERL5OPT',
    'RUBYOPT',
    'BASH_ENV',
    'ENV',
    'PATH',
    'HOME',
    'SHELL',
    'IFS',
  ]
  for (const n of refused) it(`${n} is refused`, () => expect(env(n)).toBe(false))
  it('ordinary names are still fine, including ones that merely contain a refused word', () => {
    for (const n of ['LANG', 'TZ', 'MY_PATH', 'HOMEDIR', 'ENVIRON', 'PATHS', 'SHELLY', 'NODE_ENV', 'TOKEN_FILE'])
      expect(env(n), n).toBe(true)
  })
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
  it('a long high-entropy string over 32 characters is refused', () => {
    expect(val('q8Zr3KvB1xLw9PtN4yHs7DfG2jMc6VbX5aE0')).toBe(false)
    expect(val('9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c')).toBe(false)
  })
})

describe('R2-7: a mute matches by exact string equality, never by pattern', () => {
  const NOW = '2026-10-05T12:00:00.000Z'
  const m = (key: string | undefined, until = '2026-10-12T00:00:00.000Z') => ({
    source: 'gh-main',
    ...(key === undefined ? {} : { key }),
    until,
  })
  const hit = (mute: ReturnType<typeof m>, source: string, key: string, now = NOW) =>
    heartbeatMuteMatches([mute], { source, key }, now)
  it('a key with pattern characters matches only itself', () => {
    for (const k of ['pr:*', 'pr:.*', 'pr:[0-9]', 'pr:?', '^pr:1$']) {
      expect(hit(m(k), 'gh-main', 'pr:1'), k).toBe(false)
      expect(hit(m(k), 'gh-main', k), k).toBe(true)
    }
  })
  it('a mute that has ended does not match (at the instant it ends, it is over)', () => {
    expect(hit(m('pr:1', '2026-10-05T12:00:00.000Z'), 'gh-main', 'pr:1')).toBe(false)
    expect(hit(m('pr:1', '2026-10-05T12:00:00.001Z'), 'gh-main', 'pr:1')).toBe(true)
  })
})
