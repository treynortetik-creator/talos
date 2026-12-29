// What config.json and a settings change may hold: one bad or newer value costs that value only, and who may set what.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { isAgentConfigPath, refusalFor } from '../src/config-propose.ts'
import {
  AGENT_CONFIG_ALLOWLIST,
  AGENT_CONFIG_REFUSED,
  AgentConfig,
  type AgentConfigPath,
  applyMergePatch,
  CONFIG_PATCH_ALLOWLIST,
  ConfigCardPayload,
  cardOffersAlways,
  checkConfigPatch,
  configHolds,
  Message,
  newId,
  nyxHost,
  nyxOpenUrl,
  nyxSignInUrl,
  PageRef,
  resolveConfigChanges,
  sentConfigWithDefaults,
  verifyConfigPayload,
} from '../src/index.ts'
import { redact } from '../src/redact.ts'

describe('config unset old', () => {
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
  const payload = (changes: unknown[]) => JSON.parse(JSON.stringify({ v: 1, base_rev: 0, reason: 'r', changes }))

  describe('a setting with no value yet', () => {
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

describe('dev', () => {
  describe('the Developer rows', () => {
    it('a garbled dev section reads as the guard on, never off', () => {
      for (const dev of [null, 'off', { thread_fence: 'false' }, { thread_fence: 0 }, []])
        expect(AgentConfig.parse({ ...defaultConfig, dev }).dev.thread_fence).toBe(true)
      expect(AgentConfig.parse({ ...defaultConfig, dev: { thread_fence: false } }).dev.thread_fence).toBe(false)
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

describe('patches', () => {
  describe('applyMergePatch (RFC 7386 appendix A vectors)', () => {
    it('a __proto__ key in a patch is dropped and pollutes nothing', () => {
      const out = applyMergePatch({}, JSON.parse('{"__proto__":{"polluted":true}}')) as Record<string, unknown>
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect(Object.hasOwn(out, '__proto__')).toBe(false)
    })
  })
})

describe('trust mode', () => {
  describe('who writes trust_mode', () => {
    it('the owner may patch it from the app, the agent may not propose it', () => {
      expect(CONFIG_PATCH_ALLOWLIST as readonly string[]).toContain('trust_mode')
      expect(AGENT_CONFIG_ALLOWLIST as readonly string[]).not.toContain('trust_mode')
      expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('trust_mode')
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
