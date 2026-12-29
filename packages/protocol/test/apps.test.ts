// MCP Apps protocol (AP0). Every claim in the PR maps to a test here; see the PR body.
import { describe, expect, it } from 'vitest'
import {
  AppCsp,
  AppToRelay,
  BridgeToRelay,
  buildAppCsp,
  cspRelayHostProblem,
  McpCallToolResult,
  parseFrame,
  RelayToApp,
  routes,
  verifyOwnerFrame,
} from '../src/index.ts'
import { loadFixtures, loadTestKey } from './helpers.ts'

const fixtures = loadFixtures()
const clone = <T>(v: T): T => structuredClone(v)
const RELAY = 'https://relay.example.com'
const H256 = `sha256-${'A'.repeat(43)}=`

type Csp = Record<
  | 'connect_domains'
  | 'resource_domains'
  | 'frame_domains'
  | 'base_uri_domains'
  | 'script_hashes'
  | 'script_urls'
  | 'style_urls',
  string[]
>
const goodCsp = (): Csp => ({
  connect_domains: ['https://api.example.com'],
  resource_domains: ['https://cdn.example.com'],
  frame_domains: [],
  base_uri_domains: [],
  script_hashes: [H256],
  script_urls: ['https://cdn.example.com/lib/app.js'],
  style_urls: ['https://cdn.example.com/app.css'],
})

describe('AppCsp', () => {
  const bad: Array<[string, (c: ReturnType<typeof goodCsp>) => void]> = [
    ["'unsafe-eval'", (c) => c.connect_domains.push("'unsafe-eval'")],
    ['bare *', (c) => c.connect_domains.push('*')],
    ['https://*', (c) => c.connect_domains.push('https://*')],
    ['*.com', (c) => c.connect_domains.push('https://*.com')],
    ['wildcard of one label', (c) => c.connect_domains.push('https://*.co')],
    ['http://', (c) => c.connect_domains.push('http://api.example.com')],
    ['data:', (c) => c.resource_domains.push('data:')],
    ['blob:', (c) => c.resource_domains.push('blob:')],
    ["'self'", (c) => c.connect_domains.push("'self'")],
    ['a path in a domain list', (c) => c.connect_domains.push('https://api.example.com/v1')],
    ['a trailing slash', (c) => c.connect_domains.push('https://api.example.com/')],
    ['a query in a pinned url', (c) => c.script_urls.push('https://cdn.example.com/a.js?x=1')],
    ['a fragment in a pinned url', (c) => c.script_urls.push('https://cdn.example.com/a.js#x')],
    ['a dot segment in a pinned url', (c) => c.script_urls.push('https://cdn.example.com/a/../b.js')],
    ['a single-dot segment in a pinned url', (c) => c.script_urls.push('https://cdn.example.com/./b.js')],
    ['a pinned url without a path', (c) => c.script_urls.push('https://cdn.example.com')],
    ['http in a pinned url', (c) => c.style_urls.push('http://cdn.example.com/a.css')],
    ['a semicolon', (c) => c.connect_domains.push('https://a.example.com;script-src *')],
    ['a comma', (c) => c.connect_domains.push('https://a.example.com,https://b.example.com')],
    ['a space', (c) => c.connect_domains.push('https://a.example.com https://b.example.com')],
    ['a quote', (c) => c.connect_domains.push("https://a.example.com'")],
    ['a newline', (c) => c.connect_domains.push('https://a.example.com\nscript-src *')],
    ['an IPv4 literal', (c) => c.connect_domains.push('https://10.0.0.1')],
    ['an IPv4 literal with a port', (c) => c.connect_domains.push('https://192.168.1.10:8443')],
    ['an IPv6 literal', (c) => c.connect_domains.push('https://[::1]')],
    ['localhost', (c) => c.connect_domains.push('https://localhost')],
    ['upper case', (c) => c.connect_domains.push('https://API.example.com')],
    ['port 99999', (c) => c.connect_domains.push('https://api.example.com:99999')],
    ['port 0', (c) => c.connect_domains.push('https://api.example.com:0')],
    ['17 entries', (c) => (c.connect_domains = Array.from({ length: 17 }, (_, i) => `https://a${i}.example.com`))],
    ['65 hashes', (c) => (c.script_hashes = Array.from({ length: 65 }, () => H256))],
    ['a short hash', (c) => c.script_hashes.push('sha256-AAAA')],
    ['a hash with a quote', (c) => c.script_hashes.push(`sha256-${'A'.repeat(43)}'`)],
    ['a sha256 hash of the wrong length', (c) => c.script_hashes.push(`sha256-${'A'.repeat(60)}=`)],
    ['an unknown key (strict)', (c) => Object.assign(c, { worker_domains: [] })],
  ]
  for (const [name, mutate] of bad) {
    it(`rejects ${name}`, () => {
      const c = goodCsp()
      mutate(c)
      expect(AppCsp.safeParse(c).success).toBe(false)
    })
  }
})

describe('relay host refinement (scan and relay share it)', () => {
  const withEntry = (list: 'connect_domains' | 'frame_domains' | 'resource_domains', entry: string) => {
    const c = goodCsp()
    c[list].push(entry)
    return c
  }
  it('refuses the relay host in any list, with or without a port, and in a pinned url', () => {
    for (const list of ['connect_domains', 'frame_domains', 'resource_domains'] as const) {
      expect(cspRelayHostProblem(withEntry(list, 'https://relay.example.com'), RELAY)).toBe('https://relay.example.com')
      expect(cspRelayHostProblem(withEntry(list, 'wss://relay.example.com:8443'), RELAY)).toBeDefined()
    }
    const c = goodCsp()
    c.script_urls.push('https://relay.example.com/x.js')
    expect(cspRelayHostProblem(c, RELAY)).toBeDefined()
  })
  it('refuses a wildcard that covers the relay host, and one that covers it at depth', () => {
    expect(cspRelayHostProblem(withEntry('connect_domains', 'https://*.example.com'), RELAY)).toBeDefined()
    expect(
      cspRelayHostProblem(withEntry('connect_domains', 'https://*.example.com'), 'https://a.b.example.com'),
    ).toBeDefined()
  })
})

// ---- frames ---------------------------------------------------------------------------------------------------------

describe('buildAppCsp', () => {
  it('equals the expected string byte for byte', () => {
    expect(buildAppCsp(goodCsp())).toBe(
      [
        "default-src 'none'",
        `script-src '${H256}' https://cdn.example.com/lib/app.js`,
        "style-src 'unsafe-inline' https://cdn.example.com/app.css",
        'img-src data: blob: https://cdn.example.com',
        'font-src data: https://cdn.example.com',
        'media-src data: blob: https://cdn.example.com',
        'connect-src https://api.example.com',
        "frame-src 'none'",
        "base-uri 'none'",
        "worker-src 'none'",
        "form-action 'none'",
        "object-src 'none'",
      ].join('; '),
    )
  })
})

describe('app frames', () => {
  const req = () => clone(fixtures['app.request'] as Record<string, unknown>)
  const reqMsg = () => clone(fixtures['app.request.ui_message'] as Record<string, unknown>)

  it('app.request without user_gesture fails, for both methods, and a non-boolean fails', () => {
    for (const make of [req, reqMsg]) {
      const f = make()
      delete f.user_gesture
      expect(parseFrame(f).ok).toBe(false)
      expect(parseFrame({ ...make(), user_gesture: 'true' }).ok).toBe(false)
      expect(parseFrame({ ...make(), user_gesture: 1 }).ok).toBe(false)
    }
  })

  it('AppToRelay rejects author app: an app cannot send a reply, and an owner frame cannot carry one', () => {
    expect(AppToRelay.safeParse(fixtures['reply.app_view']).success).toBe(false)
    expect(AppToRelay.safeParse(fixtures['reply.app_echo']).success).toBe(false)
    expect(parseFrame(fixtures['reply.app_view'], { direction: 'app_to_relay' }).ok).toBe(false)
    const f = { ...(fixtures.message as object), author: 'app', kind: 'app' }
    expect(AppToRelay.safeParse(f).success).toBe(false)
    // the bridge can send them
    expect(BridgeToRelay.safeParse(fixtures['reply.app_view']).success).toBe(true)
    expect(RelayToApp.safeParse(fixtures['reply.app_echo']).success).toBe(true)
  })
})

describe('signed app.request binds everything (second caller, tampering)', () => {
  it('verifies as committed, and every field flip breaks it', async () => {
    const key = loadTestKey()
    const raw = clone(fixtures['app.request'] as Record<string, unknown>)
    expect(await verifyOwnerFrame(raw, key.publicJwk)).toBe(true)
    const flips: Record<string, unknown> = {
      view_id: 'av_01JBF3V7Q8K2M4N6P8R0S2T4ZZ',
      request_id: 'ar_01JBF3V7Q8K2M4N6P8R0S2T4ZZ',
      tool_name: 'set_note',
      arguments: { id: 'n2' },
      user_gesture: false,
      thread_id: 'inbox',
      method: 'ui/message',
      ts: '2026-10-28T15:33:10.120Z',
    }
    for (const [k, v] of Object.entries(flips))
      expect(await verifyOwnerFrame({ ...raw, [k]: v }, key.publicJwk), k).toBe(false)
    // a second caller (another device id) replaying the first caller's signature
    expect(await verifyOwnerFrame({ ...raw, device_id: 'd_aaaaaaaaaaaaaaaaaaaa' }, key.publicJwk)).toBe(false)
  })
})

describe('hardening after review (WHATWG parser decides)', () => {
  const pin = (u: string) => AppCsp.safeParse({ ...goodCsp(), script_urls: [u] }).success
  it('pinned urls: a file passes; directories, //, encoded dots (any case), encoded slashes, default port fail', () => {
    expect(pin('https://cdn.example.com/lib/app.js')).toBe(true)
    for (const u of [
      'https://cdn.example.com/lib/',
      'https://cdn.example.com//',
      'https://cdn.example.com/a//b.js',
      'https://cdn.example.com/x/%2e%2e/evil.js',
      'https://cdn.example.com/x/%2E%2E/evil.js',
      'https://cdn.example.com/x/%2e/evil.js',
      'https://cdn.example.com/x%2Fevil.js',
      'https://cdn.example.com/x%5Cevil.js',
      'https://cdn.example.com:443/a.js',
      'https://cdn.example.com/%zz.js',
    ])
      expect(pin(u), u).toBe(false)
  })
  it('host _meta is stripped inside nested content (embedded resource) too', () => {
    const r = McpCallToolResult.parse({
      content: [
        {
          type: 'resource',
          resource: { uri: 'x', _meta: { 'claudecode/a': 1, keep: 2 } },
          _meta: { 'com.anthropic/b': 1 },
        },
      ],
    })
    expect(JSON.stringify(r)).not.toMatch(/claudecode\/|com\.anthropic\//)
    expect(JSON.stringify(r)).toContain('keep')
  })
  it('ready and history keep the readable items when one is unknown, and say which survive', () => {
    const ready = clone(fixtures.ready as Record<string, unknown>)
    const card = (fixtures['card.create'] as { card: Record<string, unknown> }).card
    ready.open_cards = [card, { ...card, kind: 'future' }, 'junk', null]
    const r = parseFrame(ready)
    expect(r.ok).toBe(true)
    if (r.ok && r.frame.type === 'ready') expect(r.frame.open_cards).toHaveLength(1)
    const page = clone(fixtures['history.page'] as Record<string, unknown>)
    const base = (fixtures.reply as { message: Record<string, unknown> }).message
    const before = (page.messages as unknown[]).length
    page.messages = [...(page.messages as unknown[]), { ...base, kind: 'future' }, { ...base, id: 'bad' }]
    const p = parseFrame(page)
    if (p.ok && p.frame.type === 'history.page') expect(p.frame.messages).toHaveLength(before)
    else throw new Error('history page dropped')
  })
  it('POST /bridge/post refuses any app field on the raw body, even a view this build would read as absent', () => {
    const reply = clone(fixtures.reply as { message: Record<string, unknown> })
    expect(routes.bridgePost.req.safeParse({ ...reply, message: { ...reply.message, app: { junk: 1 } } }).success).toBe(
      false,
    )
    expect(routes.bridgePost.req.safeParse({ ...reply, message: { ...reply.message, app_view_id: 'x' } }).success).toBe(
      false,
    )
    expect(routes.bridgePost.req.safeParse(reply).success).toBe(true)
  })
})
