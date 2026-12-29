// Which route, frame or tool is open to whom, and what an older or a second Mac is told.
import { describe, expect, it, test } from 'vitest'
import {
  AGENT_CONFIG_REFUSED,
  AGENT_SETTING_PATHS,
  DIRECTION_TYPES,
  FRAME_TABLE,
  type FrameRow,
  type FrameType,
  HIGH_RISK_SETTING_PATHS,
  InboxItem,
  Message,
  MessageAction,
  NyxCallbackFrame,
  NyxConnectFrame,
  OWNER_FRAME_TYPES,
  PHONE_PATCH_ENTRIES,
  parseFrame,
  ROUTE_LIST,
  routes,
  spendReadingFromUsage,
  THREAD_SESSION_OPT_ROWS,
} from '../src/index.ts'

describe('http', () => {
  describe('http route table', () => {
    it('every /bridge route uses bridge-sig; every /api route (except auth bootstrap) needs a session', () => {
      for (const r of ROUTE_LIST) {
        if (r.path === '/bridge/join') expect(r.auth, r.path).toBe('join-code')
        else if (r.path === '/bridge/new-mac') expect(r.auth, r.path).toBe('new-mac')
        else if (r.path.startsWith('/bridge/')) expect(r.auth, r.path).toBe('bridge-sig')
      }
      const open = new Set([
        '/api/auth/enroll/options',
        '/api/auth/enroll/verify',
        '/api/auth/enroll/session',
        '/api/auth/login/options',
        '/api/auth/login/verify',
        '/api/auth/new-mac/options',
        '/api/auth/new-mac/verify',
        '/api/bridge/attest', // public: a phone asks before it has any session (BYOR phase 4)
      ])
      // The v2 share bearer has its own auth mode, for exactly one route
      const bearer: Record<string, string> = {
        '/api/share': 'share-token',
        '/api/native/act': 'native-act',
        '/api/bug-inbox': 'bug-inbox',
        '/api/widgets': 'widget-key', // an iPhone's Home Screen: reads the owner's lists, and
        '/api/widgets/ticks': 'widget-key', // ticks them
        '/api/push/activity/box': 'box-ticket', // the Lock Screen box's own token: a one-time ticket, no cookie
      }
      for (const r of ROUTE_LIST) {
        if (!r.path.startsWith('/api/') || open.has(r.path)) continue
        if (bearer[r.path]) expect(r.auth, r.path).toBe(bearer[r.path])
        else expect(r.auth, r.path).toMatch(/^session/)
      }
      const paths = (auth: string) => ROUTE_LIST.filter((r) => r.auth === auth).map((r) => `${r.method} ${r.path}`)
      expect(paths('share-token')).toEqual(['POST /api/share'])
      expect(paths('native-act')).toEqual(['POST /api/native/act'])
      expect(paths('join-code')).toEqual(['POST /bridge/join'])
      expect(paths('bug-inbox')).toEqual(['POST /api/bug-inbox'])
    })
    it('POST /bridge/enroll carries only the hash', () => {
      const ok = {
        code_id: '0123456789abcdef',
        code_auth_hash: 'a'.repeat(64),
        expires_at: '2026-10-28T15:42:10.000Z',
        label: 'phone',
      }
      expect(routes.bridgeEnroll.req.safeParse(ok).success).toBe(true)
      expect(routes.bridgeEnroll.req.safeParse({ ...ok, code_auth_hash: 'short' }).success).toBe(false)
      expect(routes.bridgeEnroll.req.safeParse({ ...ok, code_id: 'short' }).success).toBe(false)
      const { label: _label, ...noLabel } = ok
      expect(routes.bridgeEnroll.req.safeParse(noLabel).success).toBe(true) // the label is optional
    })
  })
})

describe('frame table', () => {
  // Check frame directions and signatures against the schemas.
  const rows = Object.entries(FRAME_TABLE) as Array<[FrameType, FrameRow]>

  it('an owner frame comes from an app and reaches the Mac', () => {
    for (const t of OWNER_FRAME_TYPES) {
      expect(DIRECTION_TYPES.app_to_relay, t).toContain(t)
      expect(DIRECTION_TYPES.relay_to_bridge, t).toContain(t)
    }
  })

  it('what is consumable is also stored, and goes to the Mac', () => {
    for (const [t, r] of rows) {
      if (r.consume === 'none') continue
      expect(r.durable, t).toBe(true)
      expect(r.dirs, t).toContain('relay_to_bridge')
    }
  })
})

describe('mcp signin', () => {
  // The MCP sign-in frames and the card's action (src/mcp-signin.ts, models.ts MessageAction, frame-table.ts rows).
  const env = (type: string) => ({ v: 1, id: '01JBF3V7Q8K2M4N6P8R0S1T2V3', ts: '2026-11-26T15:00:00.000Z', type })
  const ULID = '01JBF3V7Q8K2M4N6P8R0S1T2V4'

  describe('mcp sign-in frames', () => {
    it('a request without an owner signature does not parse, and an extra key is refused', () => {
      const bare = { ...env('mcp_sign_in_start'), request_id: ULID, server: 'docs' }
      expect(parseFrame(bare).ok).toBe(false)
      const signed = { ...bare, device_id: 'd_'.padEnd(10, 'a'), osig: 'A'.repeat(86) }
      expect(parseFrame({ ...signed, extra: 1 }).ok).toBe(false)
    })
  })

  describe('the mcp_signin message action', () => {
    const base = {
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V3',
      thread_id: 'general',
      author: 'system',
      kind: 'text',
      text: 'x',
      created_at: '2026-11-26T15:00:00.000Z',
    }
    it('names the server and its configured host, and never keeps a page address (the address comes only in the signed start reply)', () => {
      const r = MessageAction.parse({
        kind: 'mcp_signin',
        server: 'docs',
        host: 'mcp.example.com',
        url: 'https://auth.example.com/authorize?state=abc',
      })
      expect(r).toEqual({ kind: 'mcp_signin', server: 'docs', host: 'mcp.example.com' })
      expect(JSON.stringify(Message.parse({ ...base, actions: [r] }))).not.toContain('auth.example.com')
      expect(MessageAction.safeParse({ kind: 'mcp_signin', server: '' }).success).toBe(false)
    })
  })
})

describe('nyx read', () => {
  // The Nyx sign-in relay hop: the capability name, the two frames and the one public route are registered where every other
  // frame and route is, and the frames refuse what the relay must never carry.
  const env = { v: 1, id: '01HZX0000000000000000000A0', ts: '2026-12-09T10:00:00.000Z' }
  const STATE = 'A'.repeat(43)
  const connect = {
    ...env,
    type: 'nyx.connect',
    state: STATE,
    consumer: 'memory',
    client_id: 'c1',
    issuer: 'https://nyx.example.com',
  }
  const callback = { ...env, type: 'nyx.callback', state: STATE, code: 'abc', iss: 'https://nyx.example.com' }

  describe('nyx sign-in registration', () => {
    it('refuses a guessable state and an issuer that is not https', () => {
      expect(NyxConnectFrame.safeParse({ ...connect, state: 'short' }).success).toBe(false)
      expect(NyxConnectFrame.safeParse({ ...connect, issuer: 'http://nyx.example.com' }).success).toBe(false)
      expect(NyxCallbackFrame.safeParse({ ...callback, state: 'short' }).success).toBe(false)
    })

    it('refuses a connect that carries a verifier or token field', () => {
      expect(NyxConnectFrame.safeParse({ ...connect, code_verifier: 'x' }).success).toBe(false)
      expect(NyxConnectFrame.safeParse({ ...connect, access_token: 'x' }).success).toBe(false)
    })
  })
})

describe('usage spend', () => {
  // The company spend meter's data (usage-readings.ts, usage-spend.ts): the get_usage answer of Claude Code read strictly on its figures,
  // the gateway's spend_limit window from a status line, dollars that travel only to a relay that lists usage-spend/1, and dollars kept
  // across a newer reading that has only a percent.
  const NOW = Date.parse('2026-12-01T12:00:00.000Z')
  const AT = new Date(NOW).toISOString()

  // the answer's shape from Claude Code's own schema (experimental); amounts are minor units of `currency`
  const answer = (over: Record<string, unknown> = {}, extra: Record<string, unknown> | null = {}) => ({
    session: 'x',
    subscription_type: 'enterprise',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 3 },
      extra_usage:
        extra === null
          ? null
          : {
              is_enabled: true,
              monthly_limit: 50_000,
              used_credits: 41_250,
              utilization: 82.5,
              currency: 'USD',
              ...extra,
            },
    },
    ...over,
  })

  describe('the get_usage answer as a spend reading', () => {
    it('cents become dollars and the percent comes from the two amounts, not from utilization', () => {
      expect(spendReadingFromUsage(answer(), AT)).toEqual({
        ok: true,
        reading: { kind: 'spend_limit', percent: 82.5, used_usd: 412.5, limit_usd: 500, period: 'monthly', as_of: AT },
      })
      const r = spendReadingFromUsage(answer({}, { utilization: 1 }), AT)
      expect(r.ok && r.reading.percent).toBe(82.5)
      const small = spendReadingFromUsage(answer({}, { monthly_limit: 3, used_credits: 1 }), AT)
      expect(small.ok && small.reading).toMatchObject({ percent: 33.3, used_usd: 0.01, limit_usd: 0.03 })
    })
    it('team and enterprise show it; a personal plan, an unknown or missing plan, or a wrong type does not', () => {
      for (const t of ['team', 'enterprise', 'Enterprise'])
        expect(spendReadingFromUsage(answer({ subscription_type: t }), AT).ok).toBe(true)
      for (const t of ['pro', 'max', null, undefined, '', 5, ['team']])
        expect(spendReadingFromUsage(answer({ subscription_type: t }), AT)).toEqual({ ok: false, reason: 'plan' })
    })
  })
})

describe('fleet messages', () => {
  describe('fleet_lead is the owner’s alone', () => {
    test('its row is Mac-only, in the registry view, and no agent or phone path reaches it', () => {
      expect(THREAD_SESSION_OPT_ROWS.fleet_lead).toMatchObject({ phone: false, agent: false, risk: 'mac' })
      expect(HIGH_RISK_SETTING_PATHS).toContain('threads.session_opts.fleet_lead')
      expect(AGENT_SETTING_PATHS.some((p) => p.includes('fleet_lead'))).toBe(false)
      expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('threads.session_opts.fleet_lead')
      expect(PHONE_PATCH_ENTRIES.some((p) => p.includes('fleet_lead'))).toBe(false)
    })
  })
})

describe('slack reply to', () => {
  // The reply target a Slack bot event carries (#1812) and the two bridge-signed Slack bot reads. The field is optional, so
  // an old bridge (which has no such field in its schema) must still take the frame, and drop what it does not know.
  const REPLY = {
    channel: 'D0EXAMPLE01',
    ts: '1900000000.000100',
    team_id: 'T0EXAMPLE01',
    bot_user_id: 'U0BOT00001',
  }
  const EVENT = {
    id: 'e_01JBF3WA0H1J2K3M4N5P6Q7R8S',
    source: 'slack',
    connection: 'cn_0123456789abcdefghijkl',
    kind: 'slack.bot_dm',
    title: 'Direct message to the bot from @U0SENDER01',
    summary: '@U0SENDER01: hi',
    actor: { id: 'U0SENDER01' },
    ts: '2030-01-01T00:00:00.000Z',
    thread: 'inbox',
    work: false,
    priority: 'high',
    dedup_key: 'slack:Ev0A',
  }

  describe('reply_to on a hook.event', () => {
    it('never reaches the browser: an inbox item has no reply_to', () => {
      const item = InboxItem.parse({ ...EVENT, reply_to: REPLY, state: 'new' })
      expect(item).not.toHaveProperty('reply_to')
    })
  })
})
