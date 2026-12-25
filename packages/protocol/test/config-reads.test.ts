// What config.json and a settings change may hold: one bad or newer value costs that value only, and who may set what.
import { describe, expect, it, test } from 'vitest'
import { z } from 'zod'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { isAgentConfigPath, isConfigTrustPath, refusalFor } from '../src/config-propose.ts'
import {
  AGENT_CONFIG_ALLOWLIST,
  AGENT_CONFIG_REFUSED,
  AGENT_SETTING_PATHS,
  AgentConfig,
  type AgentConfigPath,
  type AgentConfigT,
  AUTO_CONTINUE_AT_LIMIT_DEFAULT,
  agentConfigPatch,
  applyMergePatch,
  CONFIG_PATCH_ALLOWLIST,
  ConfigCardPayload,
  cardOffersAlways,
  checkConfigPatch,
  configHolds,
  describeValue,
  LIBRARY_PINS_MAX,
  Message,
  newId,
  nyxHost,
  nyxOpenUrl,
  nyxSignInUrl,
  PageRef,
  PHONE_PATCH_ENTRIES,
  parseNyxUrl,
  pinsWith,
  readConfigPath,
  resolveConfigChanges,
  riskForTrust,
  STOCK_THEMES,
  sentConfigWithDefaults,
  THREAD_FIELDS,
  THREAD_SESSION_OPT_ROWS,
  ThreadSessionOpts,
  trustOn,
  verifyConfigPayload,
} from '../src/index.ts'
import { redact } from '../src/redact.ts'

describe('auto continue at limit', () => {
  // The owner's "continue at the usage limit" setting (config.json `auto_continue_at_limit`): Claude Code's own wait-then-continue
  // at a usage limit. Its default is ONE constant, and anything unreadable reads as that default.
  const base = {
    version: 1,
    rev: 0,
    agent: {},
    owner: {},
    threads: defaultConfig.threads,
    default_thread: 'general',
    timezone: 'UTC',
    notifications: {},
    work: {},
    voice_notes: {},
  }

  describe('auto_continue_at_limit', () => {
    it.each([['yes'], [0], [1], [null], [{}], [[]]])(
      'junk %j reads as the default, and the file still loads',
      (junk) => {
        const c = AgentConfig.parse({ ...base, auto_continue_at_limit: junk })
        expect(c.auto_continue_at_limit).toBe(AUTO_CONTINUE_AT_LIMIT_DEFAULT)
        expect(c.default_thread).toBe('general')
      },
    )
  })
})

describe('compact window', () => {
  // The per-thread "compact at" setting: session_opts.compact_window, null (unset) or 100000 to 1000000 tokens. Read: a bad value is
  // unset and costs no other field. Written: a bad value is refused. An agent may propose it for its own thread (low risk).
  const withTrip = (session_opts: Record<string, unknown>) =>
    AgentConfig.parse({
      ...defaultConfig,
      threads: [
        ...defaultConfig.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'agent',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
          session_opts,
        },
      ],
    })
  const path = 'threads.trip.compact_window'

  describe('compact_window as read', () => {
    it('a bad value reads as unset and costs no other field', () => {
      for (const bad of [5, 99999, 1000001, 400000.5, '400000', 'auto', {}]) {
        const o = ThreadSessionOpts.parse({
          cwd: '/home/alex/trip',
          model: 'sonnet',
          idle_park_min: 90,
          compact_window: bad,
        })
        expect(o.compact_window, String(bad)).toBeUndefined()
        expect(o).toMatchObject({ cwd: '/home/alex/trip', model: 'sonnet', idle_park_min: 90 })
      }
    })
  })

  describe('threads.<id>.compact_window through config_propose', () => {
    const c = withTrip({ cwd: '/home/alex/trip', model: 'sonnet', compact_window: 300000, mcp_allow: ['github'] })
    it("a thread session may set its own thread's, and no other's", () => {
      expect(resolveConfigChanges([{ path, value: 400000 }], c, { thread: 'trip' }).ok).toBe(true)
      expect(resolveConfigChanges([{ path, value: 400000 }], c, { thread: 'general' }).ok).toBe(false)
    })
  })
})

describe('config theme', () => {
  const parse = (extra: Record<string, unknown>) => AgentConfig.parse({ ...defaultConfig, ...extra })

  describe('config theme', () => {
    for (const junk of ['neon', '', 'PAPER', 7, null, {}, ['paper'], '../paper'])
      it(`reads ${JSON.stringify(junk)} as absent instead of failing the whole config`, () => {
        const c = parse({ theme: junk })
        expect(c.theme).toBeUndefined()
        expect(c.agent.name).toBe('Talos')
      })
  })

  describe('config theme: a custom theme block (K9c)', () => {
    const dusk = { ...structuredClone(STOCK_THEMES[1]), name: 'dusk' }
    it('an older bridge schema (theme is a stock id only) ignores a custom theme block and keeps the rest', () => {
      const old = AgentConfig.extend({ theme: z.enum(['talos', 'paper', 'hearth']).optional().catch(undefined) })
      const c = old.parse({ ...defaultConfig, theme: dusk })
      expect(c.theme).toBeUndefined()
      expect(c.agent.name).toBe('Talos')
    })
  })
})

describe('config unset old', () => {
  // The old value of a setting config.json does not have: null on the card, so it survives the JSON the payload travels in, and
  // "not set" in words. Every setting the agent may propose is asked, on a config that leaves out all it can.
  const bare = AgentConfig.parse({
    version: 1,
    rev: 0,
    agent: {},
    owner: {},
    threads: defaultConfig.threads,
    default_thread: 'general',
    timezone: 'UTC',
    notifications: {},
    work: {},
    voice_notes: {},
  })
  const paths: string[] = [
    ...AGENT_CONFIG_ALLOWLIST.filter((p) => p !== 'threads'),
    ...THREAD_FIELDS.map((f) => `threads.general.${f}`),
  ]
  const payload = (changes: unknown[]) => JSON.parse(JSON.stringify({ v: 1, base_rev: 0, reason: 'r', changes }))

  describe('a setting with no value yet', () => {
    it.each(paths)('%s: its old value survives JSON and never reads undefined or null', (p) => {
      const old = readConfigPath(bare, p as AgentConfigPath)
      expect(old).not.toBeUndefined()
      expect(payload([{ path: p, old, new: 1 }]).changes[0]).toHaveProperty('old')
      expect(describeValue(p as AgentConfigPath, old, bare)).not.toMatch(/undefined|null/)
    })

    it('a card drawn on a value is stale once the setting is unset', () => {
      const card = payload([{ path: 'work.thread', old: 'inbox', new: 'general' }])
      expect(verifyConfigPayload(card, bare)).toMatchObject({ ok: false, stale: true })
    })

    it('a thread that is gone is not a value of null: its card is stale, and it never reads back as saved', () => {
      const p = 'threads.gone.parent' as AgentConfigPath
      expect(verifyConfigPayload(payload([{ path: p, old: null, new: 'general' }]), bare)).toMatchObject({
        ok: false,
        stale: true,
      })
      expect(configHolds(bare, p, null)).toBe(false)
    })

    it('an absent old value never opens "Always allow" for a setting that is kept from it', () => {
      for (const c of [
        { path: 'media_keep_days', new: 1 },
        { path: 'always_allow', new: ['email'] },
        { path: 'dev.thread_fence', new: false },
        { path: 'quiet_window', new: { start: '22:00', end: '07:00' } },
      ]) {
        expect(ConfigCardPayload.safeParse(payload([c])).success).toBe(true)
        expect(cardOffersAlways({ kind: 'config', risk: 'low', fields: [], payload: payload([c]) }, bare)).toBe(false)
      }
    })
  })
})

describe('config holds', () => {
  // configHolds: the read-back a restart uses to tell an applied card from one never written. A created thread is judged on the
  // fields its creation line set, in the form the writer stores them; defaults the schema fills in, and fields a later line of the
  // same card sets, are not the creation line's to judge.
  const thread = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    kind: 'agent',
    order: 5,
    notify: 'all',
    archived: false,
    created_at: '2001-03-04T00:00:00.000Z',
    ...extra,
  })
  const base: AgentConfigT = AgentConfig.parse({
    ...defaultConfig,
    dedicated: { enabled: true },
    threads: [...defaultConfig.threads, thread('garden')],
  })

  /** Resolve the card, write it as the apply does, and read every line back from the written config. */
  function writtenAndReadBack(raw: Array<{ path: string; value: unknown }>, edit?: (c: AgentConfigT) => AgentConfigT) {
    const r = resolveConfigChanges(raw, base, { roots: { agent: '/a', allowed: ['/a'] } as never })
    if (!r.ok) throw new Error(r.error)
    const patch = agentConfigPatch(r.changes, base, '2001-03-05T00:00:00.000Z')
    let after = AgentConfig.parse({ ...base, ...patch })
    if (edit) after = edit(after)
    const paths = r.changes.map((c) => c.path)
    return r.changes.map((c) => configHolds(after, c.path, c.new, paths))
  }

  describe('a created thread whose card was applied reads back as holding', () => {
    it('A: made with a model, its idle minutes set by a later line', () => {
      const held = writtenAndReadBack([
        { path: 'threads.fl', value: { name: 'Fl', session: 'dedicated', model: 'opus' } },
        { path: 'threads.fl.idle_park_min', value: 45 },
      ])
      expect(held).toEqual([true, true])
    })
  })

  describe('a created thread that does not hold what its card set is still not read as applied', () => {
    it('a model the card set, changed since, with another field set by a later line', () => {
      const otherModel = (c: AgentConfigT) => ({
        ...c,
        threads: c.threads.map((t) =>
          t.id === 'fl' ? { ...t, session_opts: { ...(t.session_opts ?? {}), model: 'haiku' } } : t,
        ),
      })
      const held = writtenAndReadBack(
        [
          { path: 'threads.fl', value: { name: 'Fl', session: 'dedicated', model: 'opus' } },
          { path: 'threads.fl.idle_park_min', value: 45 },
        ],
        otherModel as never,
      )
      expect(held).toEqual([false, true])
    })
  })
})

describe('dev', () => {
  // The Developer page's table (dev.ts) and the per-thread idle_park_min the agent may now change (Pantheon 2026-11-15).
  const config = AgentConfig.parse(defaultConfig)

  describe('the Developer rows', () => {
    it('a garbled dev section reads as the guard on, never off', () => {
      for (const dev of [null, 'off', { thread_fence: 'false' }, { thread_fence: 0 }, []])
        expect(AgentConfig.parse({ ...defaultConfig, dev }).dev.thread_fence).toBe(true)
      expect(AgentConfig.parse({ ...defaultConfig, dev: { thread_fence: false } }).dev.thread_fence).toBe(false)
    })
    it('turning the fence off is a change the agent may propose (the service decides: asked and unlocked, or a card)', () => {
      expect(resolveConfigChanges([{ path: 'dev.thread_fence', value: false }], config)).toEqual({
        ok: true,
        changes: [{ path: 'dev.thread_fence', old: true, new: false }],
      })
      expect(agentConfigPatch([{ path: 'dev.thread_fence', new: false }], config)).toEqual({
        dev: { thread_fence: false },
      })
      // a thread session may only change its own thread: never the fence
      const r = resolveConfigChanges([{ path: 'dev.thread_fence', value: false }], config, { thread: 'general' })
      expect(r.ok).toBe(false)
    })
  })

  describe('threads.<id>.idle_park_min', () => {
    const withTrip = AgentConfig.parse({
      ...defaultConfig,
      threads: [
        ...defaultConfig.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'agent',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
          session_opts: { cwd: '/home/alex/trip', model: 'sonnet', idle_park_min: 30, mcp_allow: ['github'] },
        },
      ],
    })
    it("a thread session may set its own thread's, and no other's", () => {
      expect(
        resolveConfigChanges([{ path: 'threads.trip.idle_park_min', value: 60 }], withTrip, { thread: 'trip' }).ok,
      ).toBe(true)
      expect(
        resolveConfigChanges([{ path: 'threads.trip.idle_park_min', value: 60 }], withTrip, { thread: 'general' }).ok,
      ).toBe(false)
    })
  })
})

describe('org pages', () => {
  // Org pages' protocol (docs/ORG-PAGES-SPEC.md): the page a message carries degrades to plain text when it cannot be read.
  const row = (page: unknown) => ({
    id: newId('m'),
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'Published a page: “Rota”.',
    created_at: '2026-11-11T12:00:00.000Z',
    page,
  })
  const ref = {
    page_id: 'pg_01JBF3V7Q8K2M4N6P8R0S2T4V9',
    title: 'Rota',
    version: 'a'.repeat(64),
  }

  describe('Message.page', () => {
    it('one that cannot be read reads as absent: the message stays, as its text', () => {
      for (const bad of [{ ...ref, version: 'x' }, { ...ref, extra: 1 }, 'pg_x', { ...ref, title: 'a\nb' }]) {
        const m = Message.parse(row(bad))
        expect(m.page).toBeUndefined()
        expect(m.text).toBe('Published a page: “Rota”.')
      }
      // no link rides on the message: the app builds /p/<page_id> itself
      expect(PageRef.safeParse({ ...ref, owner_url: 'https://evil.example.com/' }).success).toBe(false)
    })
  })
})

describe('nyx url', () => {
  // Where the owner's Nyx lives (memory.nyx_url): https only, checked by one rule in the schema, the patch check and the web form.
  const BAD = [
    'http://nyx.example.com',
    'javascript:alert(1)',
    'data:text/html,hi',
    'ftp://nyx.example.com',
    'https://nyx.example.com/a b',
    ' https://nyx.example.com',
    'https://nyx.example.com\n',
    `https://user:pw${'@'}nyx.example.com`,
    'https://nyx.example.com/?token=1',
    'https://nyx.example.com/#x',
    'nyx.example.com',
    '',
    'https://',
    'https://nyx.example.com/?',
    'https://nyx.example.com#',
    'https://nyx.example.com.',
    'https://nyx.example.com./nyx',
    'https://nyx.example.com/sign-in',
    'https://nyx.example.com/nyx/Sign-In/',
  ]

  describe('parseNyxUrl', () => {
    it('refuses http, javascript:, spaces, sign-in details, a query and anything that is not text', () => {
      for (const bad of BAD) expect(parseNyxUrl(bad), JSON.stringify(bad)).toBeNull()
      for (const bad of [null, undefined, 7, {}, ['https://nyx.example.com']]) expect(parseNyxUrl(bad)).toBeNull()
      expect(parseNyxUrl(`https://nyx.example.com/${'a'.repeat(2000)}`)).toBeNull()
    })
  })

  describe('the links Talos builds from the address', () => {
    it('a stored value that is not an https address gives no link at all', () => {
      for (const bad of BAD) {
        expect(nyxSignInUrl(bad)).toBeNull()
        expect(nyxOpenUrl(bad)).toBeNull()
        expect(nyxHost(bad)).toBeNull()
      }
    })
  })

  describe('the setting', () => {
    it('is the owner only: the agent is refused it by its full name', () => {
      expect(AGENT_CONFIG_ALLOWLIST as readonly string[]).not.toContain('memory.nyx_url')
      expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('memory.nyx_url')
    })
  })
})

describe('library pins', () => {
  // Library pins (#1819): the owner's pinned documents live in config.json (`library_pins`), so every device sees the same list.
  // The list is read leniently (a bad entry costs that entry only) and the helpers keep it capped and newest first.
  const parse = (extra: Record<string, unknown>) => AgentConfig.parse({ ...defaultConfig, ...extra })
  // a media id is `md_` + 26 characters of a ULID; these are made from a short name so a test can read them
  const mid = (n: string) => `md_${n.replace(/\W/g, '').toUpperCase().padStart(26, '0').slice(-26)}`
  const pin = (name: string, at = '2026-12-16T10:00:00.000Z') => ({
    id: mid(name),
    kind: 'file' as const,
    title: `Doc ${name}`,
    path: `/media/${mid(name)}`,
    pinned_at: at,
  })
  const PAGE = 'pg_01JBF3V7Q8K2M4N6P8R0S2T4AB'
  const pagePin = (over: Record<string, unknown> = {}) => ({
    id: PAGE,
    kind: 'page' as const,
    title: 'Rota',
    path: `/p/${PAGE}`,
    pinned_at: '2026-12-16T10:00:00.000Z',
    ...over,
  })

  describe('config library_pins', () => {
    it('drops a bad entry and keeps the rest and the whole config', () => {
      const c = parse({
        library_pins: [pin('1'), { id: 5 }, null, 'x', { ...pin('2'), kind: 'video' }, pin('3')],
      })
      expect(c.library_pins.map((p) => p.id)).toEqual([mid('1'), mid('3')])
      expect(c.agent.name).toBe('Talos')
    })
  })

  describe('pinsWith / pinsWithout', () => {
    it('at the cap a new pin is refused (null) and nothing is evicted; a pin already there is still fine', () => {
      const full = Array.from({ length: LIBRARY_PINS_MAX }, (_, i) => pin(`${i}`))
      expect(pinsWith(full, pin('new'))).toBeNull()
      expect(pinsWith(full, pin('0'))).toEqual(full)
    })
  })

  describe('the write path is strict (config.patch)', () => {
    const ok = (p: unknown) => checkConfigPatch({ library_pins: p }).ok
    it('refuses a path that is not the app path of its id, and an id that is not a media or page id', () => {
      expect(ok([{ ...pin('a'), path: 'https://elsewhere.example/a' }])).toBe(false)
      expect(ok([{ ...pin('a'), id: 'x/../y', path: '/media/x/../y' }])).toBe(false)
      expect(ok([pagePin({ path: `/media/${PAGE}` })])).toBe(false)
      expect(ok([pagePin({ id: mid('a'), path: `/p/${mid('a')}` })])).toBe(false)
    })
  })
})

describe('thread plugins', () => {
  // A thread's own plugin list (`threads.<id>.plugins`, name@marketplace keys): read tolerantly, written strictly, proposable by the thread's own
  // session for its own thread only, and part of the settings the agent is told about. The supervisor's side (the launch merge) is in the bridge tests.
  const trip = (extra: Record<string, unknown> = {}) => ({
    id: 'trip',
    name: 'Trip',
    kind: 'agent',
    order: 5,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    session: 'dedicated',
    session_opts: { cwd: '/home/alex/trip', model: 'sonnet' },
    ...extra,
  })
  const withTrip = (extra: Record<string, unknown> = {}) =>
    AgentConfig.parse({ ...defaultConfig, threads: [...defaultConfig.threads, trip(extra)] })
  const path = 'threads.trip.plugins'
  const threadOf = (c: ReturnType<typeof withTrip>, id: string) => c.threads.find((t) => t.id === id)

  describe('Thread.plugins as read', () => {
    it('a bad list reads as none and costs no other field (a hand edit never stops the config loading)', () => {
      for (const bad of ['notes@market', ['notes'], ['a b@c'], [1], [{}], 7, { a: 1 }, Array(33).fill('a@b')]) {
        const t = threadOf(withTrip({ plugins: bad }), 'trip')
        expect(t?.plugins, JSON.stringify(bad)).toBeUndefined()
        expect(t).toMatchObject({ name: 'Trip', session: 'dedicated', session_opts: { cwd: '/home/alex/trip' } })
      }
    })
  })

  describe('threads.<id>.plugins through config_propose', () => {
    const c = withTrip({ plugins: ['old@market'] })
    it('refuses what is not a list of plugin keys, and a list that is too long', () => {
      for (const bad of ['notes@market', ['notes'], ['a b@c'], [1], null, Array(33).fill('a@b')])
        expect(resolveConfigChanges([{ path, value: bad }], c).ok, JSON.stringify(bad)).toBe(false)
    })
    it('a thread session may set its own thread’s list and no other thread’s', () => {
      expect(resolveConfigChanges([{ path, value: ['notes@market'] }], c, { thread: 'trip' }).ok).toBe(true)
      const other = resolveConfigChanges([{ path, value: ['notes@market'] }], c, { thread: 'general' })
      expect(other.ok).toBe(false)
    })
  })
})

describe('voice archived', () => {
  // Voice input archived 2026-11-19 at the owner's request (dictation, the voice-note microphone, the live call).
  // Tag archive/voice-2026-11-19; how to bring it back: docs/archived/voice.md.
  // These tests prove the wire format no longer carries any of it, and that old config files still read.
  describe('voice input is archived: protocol', () => {
    it('a config file that still has the live-call keys parses (they are accepted and ignored)', () => {
      const old = structuredClone(defaultConfig) as unknown as {
        agent: Record<string, unknown>
        threads: Array<Record<string, unknown>>
        voice_notes: unknown
      }
      old.agent.voice = 'meridian'
      old.agent.voice_persona = 'calm'
      for (const t of old.threads) t.voice_context = 'recent'
      old.voice_notes = { reply_with_voice: 'when_voice', driving_until: null }
      const r = AgentConfig.safeParse(old)
      expect(r.success).toBe(true)
    })
  })
})

describe('sent config', () => {
  describe('sentConfigWithDefaults', () => {
    it('keeps what was sent, at every depth, and adds only what the sender left out', () => {
      const sent = { rev: 2, newer: 1, a: { x: 1, newer: 2 }, list: [{ id: 'a', newer: 3 }], theme: 'newer', off: null }
      const parsed = { rev: 2, a: { x: 1, y: 'default' }, list: [{ id: 'a', z: 0 }], theme: undefined, off: 5, d: [] }
      expect(sentConfigWithDefaults(sent, parsed)).toEqual({
        rev: 2,
        newer: 1,
        a: { x: 1, newer: 2, y: 'default' },
        list: [{ id: 'a', newer: 3, z: 0 }],
        theme: 'newer',
        off: null,
        d: [],
      })
    })
  })
})

describe('ops read table', () => {
  // `session_opts.ops_read` is a Mac-only, high-risk, per-thread option: its row sits in the one settings table, and no
  // agent or phone path reaches it.
  describe('ops_read in the settings table', () => {
    test('its row is Mac-only (risk mac), off by default and not an agent setting', () => {
      expect(THREAD_SESSION_OPT_ROWS.ops_read).toMatchObject({
        phone: false,
        agent: false,
        risk: 'mac',
        default: false,
      })
      expect(AGENT_SETTING_PATHS.some((p) => p.includes('ops_read'))).toBe(false)
      // the agent may propose a thread's own fields (app-control), never this option: it is refused by its full path
      expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('threads.session_opts.ops_read')
      expect(PHONE_PATCH_ENTRIES.some((p) => p.includes('ops_read'))).toBe(false)
    })
  })
})

describe('patches', () => {
  describe('applyMergePatch (RFC 7386 appendix A vectors)', () => {
    const vectors: Array<[unknown, unknown, unknown]> = [
      [{ a: 'b' }, { a: 'c' }, { a: 'c' }],
      [{ a: 'b' }, { b: 'c' }, { a: 'b', b: 'c' }],
      [{ a: 'b' }, { a: null }, {}],
      [{ a: 'b', b: 'c' }, { a: null }, { b: 'c' }],
      [{ a: ['b'] }, { a: 'c' }, { a: 'c' }],
      [{ a: 'c' }, { a: ['b'] }, { a: ['b'] }],
      [{ a: { b: 'c' } }, { a: { b: 'd', c: null } }, { a: { b: 'd' } }],
      [{ a: [{ b: 'c' }] }, { a: [1] }, { a: [1] }],
      [
        ['a', 'b'],
        ['c', 'd'],
        ['c', 'd'],
      ],
      [{ a: 'b' }, ['c'], ['c']],
      [{ a: 'foo' }, null, null],
      [{ a: 'foo' }, 'bar', 'bar'],
      [{ e: null }, { a: 1 }, { e: null, a: 1 }],
      [[1, 2], { a: 'b', c: null }, { a: 'b' }],
      [{}, { a: { bb: { ccc: null } } }, { a: { bb: {} } }],
    ]
    it.each(vectors)('MergePatch(%j, %j) = %j', (target, patch, expected) => {
      expect(applyMergePatch(target, patch)).toEqual(expected)
    })
    it('a __proto__ key in a patch is dropped and pollutes nothing', () => {
      const out = applyMergePatch({}, JSON.parse('{"__proto__":{"polluted":true}}')) as Record<string, unknown>
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect(Object.hasOwn(out, '__proto__')).toBe(false)
    })
  })

  describe('checkConfigPatch', () => {
    it('accepts only the listed leaves under work', () => {
      expect(checkConfigPatch({ mirror: { telegram: 'on' } })).toEqual({ ok: false, path: 'mirror' })
      expect(checkConfigPatch({ work: { thread: 'work' } })).toEqual({ ok: true })
      expect(checkConfigPatch({ work: { label: 'x' } })).toEqual({ ok: true })
      expect(checkConfigPatch({ work: { ask_note: 'x' } })).toEqual({ ok: true })
      // a key that is still Mac-only
      expect(checkConfigPatch({ work: { surprise: 1 } })).toEqual({ ok: false, path: 'work.surprise' })
    })
  })

  describe('turning the quiet window off (audit D33)', () => {
    it('a null merge patch over a config with a window still parses, and reads as off', () => {
      const on = AgentConfig.parse({ ...defaultConfig, quiet_window: { start: '22:00', end: '07:00' } })
      const merged = applyMergePatch(on, { quiet_window: null })
      expect(Object.hasOwn(merged as object, 'quiet_window')).toBe(false) // RFC 7386: null deletes the key
      const r = AgentConfig.safeParse(merged)
      expect(r.success).toBe(true)
      expect(r.success && r.data.quiet_window).toBeNull()
    })
  })

  describe('R2-2: work.enabled is read leniently and written strictly', () => {
    const cfg = (enabled: unknown) => ({ ...defaultConfig, work: { ...defaultConfig.work, enabled } })
    it('reading drops an id this build does not know, and keeps the rest (a newer peer does not kill the frame)', () => {
      const r = AgentConfig.safeParse(cfg(['gmail_work', 'some-future-switch', 'heartbeat']))
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.work.enabled).toEqual(['gmail_work', 'heartbeat'])
    })
    it('writing: a patch with an unknown id in work.enabled is refused', () => {
      expect(checkConfigPatch({ work: { enabled: ['heartbeat'] } }).ok).toBe(true)
      expect(checkConfigPatch({ work: { enabled: ['some-future-switch'] } })).toEqual({
        ok: false,
        path: 'work.enabled',
      })
      expect(checkConfigPatch({ work: { enabled: 'heartbeat' } })).toEqual({ ok: false, path: 'work.enabled' })
    })
  })
})

describe('trust mode', () => {
  // Trust mode (docs/SECURITY.md "Trust mode"): the setting itself, who may write it, and the passkey rule it changes.
  describe('trust_mode in the config', () => {
    it('true turns it on; false, junk and a newer peer value never throw and never turn it on', () => {
      expect(trustOn(AgentConfig.parse({ ...defaultConfig, trust_mode: true }))).toBe(true)
      for (const v of [false, 'yes', 1, null, { on: true }, ['x']]) {
        const c = AgentConfig.parse({ ...defaultConfig, trust_mode: v })
        expect(trustOn(c)).toBe(false)
      }
    })
  })

  describe('who writes trust_mode', () => {
    it('the owner may patch it from the app, the agent may not propose it', () => {
      expect(CONFIG_PATCH_ALLOWLIST as readonly string[]).toContain('trust_mode')
      expect(AGENT_CONFIG_ALLOWLIST as readonly string[]).not.toContain('trust_mode')
      expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('trust_mode')
    })
  })

  describe('riskForTrust', () => {
    it('on: purchase is high, every other kind is low', () => {
      expect(riskForTrust(true, 'purchase', 'low')).toBe('high')
      for (const k of ['email', 'message', 'deploy', 'publish', 'decision', 'generic', 'schedule', 'app_action'])
        expect(riskForTrust(true, k, 'high')).toBe('low')
    })
  })
})

describe('slack auto reply', () => {
  // #1812 part 2b: the owner's switch "Let my agent reply in Slack without asking" (`slack_auto_reply`) and the card key `slack_send`.
  // The switch is the owner's signed setting: a connection page patch may set it, no agent proposal, config card or peer may, and a
  // Slack send card never takes the generic "Always allow".
  const CONN = 'cn_0123456789abcdefghijAB'
  const base = defaultConfig

  describe('the slack_auto_reply config key', () => {
    it('is optional and off by default: nothing is on unless the owner turned it on for that connection', () => {
      const none = AgentConfig.safeParse(base)
      expect(none.success && none.data.slack_auto_reply).toBeUndefined()
      const on = AgentConfig.safeParse({ ...base, slack_auto_reply: { [CONN]: true } })
      expect(on.success && on.data.slack_auto_reply).toEqual({ [CONN]: true })
    })

    it('reads anything but `true` for a real connection id as off', () => {
      const r = AgentConfig.safeParse({
        ...base,
        slack_auto_reply: { [CONN]: false, cn_short: true, [`${CONN.slice(0, -1)}Z`]: 'yes', other: 1 },
      })
      expect(r.success && r.data.slack_auto_reply).toEqual({})
      const bad = AgentConfig.safeParse({ ...base, slack_auto_reply: 'on' })
      expect(bad.success && bad.data.slack_auto_reply).toBeUndefined()
    })

    it('no agent proposal reaches it, and the refusal says the owner does it in Settings', () => {
      expect(isAgentConfigPath('slack_auto_reply')).toBe(false)
      expect(refusalFor('slack_auto_reply')).toMatch(/can't be changed by you/)
      for (const path of ['slack_auto_reply', `slack_auto_reply.${CONN}`]) {
        const r = resolveConfigChanges([{ path, value: true }], AgentConfig.parse(base))
        expect(r.ok, path).toBe(false)
      }
    })

    it('is a trust key: no settings card can ever carry it, and none can be "always allowed"', () => {
      expect(isConfigTrustPath('slack_auto_reply')).toBe(true)
      expect(isConfigTrustPath(`slack_auto_reply.${CONN}`)).toBe(true)
    })
  })

  const sendCard = (payload: unknown) => ({
    kind: 'message',
    risk: 'high',
    fields: [],
    payload,
  })

  describe('the slack_send card key', () => {
    it('the generic message Always allow never covers a Slack send card (even a low one an old bundle may offer)', () => {
      const slack = { v: 1, slack_send: { connection: CONN, channel: 'D0123ABCD', event_id: 'ev_1' } }
      expect(cardOffersAlways(sendCard(slack))).toBe(false)
      expect(cardOffersAlways({ ...sendCard(slack), risk: 'low' })).toBe(false)
      // the control: the same kind without the key is offered, so the refusal above is the key's doing
      expect(cardOffersAlways({ ...sendCard({ v: 1 }), risk: 'low' })).toBe(true)
    })
  })
})

describe('slack reply status', () => {
  // #1812: `slack_reply` is written by the bridge only. No app, agent or owner `config.patch`, and no agent proposal, may set it, and an
  // old bundle that does not know it strips it (AgentConfig is a plain object).
  const CONN = 'cn_0123456789abcdefghijAB'

  describe('the slack_reply config key', () => {
    it('is refused in every config.patch, whoever sends it', () => {
      for (const v of [{}, { [CONN]: { name: 'Support', status: 'set' } }, null]) {
        expect(checkConfigPatch({ slack_reply: v })).toEqual({ ok: false, path: 'slack_reply' })
      }
      expect(checkConfigPatch({ slack_reply: { [CONN]: { status: 'set' } }, agent: { name: 'A' } })).toEqual({
        ok: false,
        path: 'slack_reply',
      })
    })
  })

  describe('redact and Slack tokens', () => {
    it('hides every token family, even a short one', () => {
      for (const t of [
        'xox' + 'b-1234567890-ab',
        'xox' + 'a-2-1234567890',
        'xox' + 'p-1234567890-abcd',
        'xox' + 'r-1234567890',
        'xox' + 's-1234567890',
      ]) {
        const out = redact(`failed with ${t} twice (${t})`)
        expect(out).not.toContain(t)
        expect(out).toContain('[redacted]')
      }
    })
  })
})
