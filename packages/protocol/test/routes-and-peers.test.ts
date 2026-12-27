// Which route, frame or tool is open to whom, and what an older or a second Mac is told.
import { describe, expect, it, test } from 'vitest'
import { z } from 'zod'
import {
  AGENT_CARD_KINDS,
  AGENT_CONFIG_REFUSED,
  AGENT_SETTING_PATHS,
  BROWSER_CLICK_MODS_FEATURE,
  BROWSER_VIEW_FEATURE,
  BugInboxDelivery,
  BugReportBody,
  bridgeHasFeature,
  CHANNEL_KINDS,
  CHANNEL_TRUSTS,
  ChannelMeta,
  classifyUnparsed,
  DIRECTION_TYPES,
  DURABLE_FRAME_TYPES,
  FEATURES_IMPLIED_2_FEATURE,
  FEATURES_IMPLIED_FEATURE,
  FEATURES_MAX,
  FEATURES_MAX_V1,
  FRAME_SETS,
  FRAME_TABLE,
  type FrameRow,
  type FrameType,
  frameSchemas,
  HelloBridgeFrame,
  HIGH_RISK_SETTING_PATHS,
  HookDigestFrame,
  HookEventFrame,
  helloFeatures,
  helloNeedsResend,
  IMPLIED_2_BRIDGE_FEATURES,
  IMPLIED_BRIDGE_FEATURES,
  InboxItem,
  IsoTs,
  isAgentCardKind,
  MESSAGE_ACTION_MINTERS,
  Message,
  MessageAction,
  NATIVE_ACT_FEATURE,
  NormalizedEvent,
  NyxCallbackFrame,
  NyxConnectFrame,
  NyxReadResultFrame,
  newFleetJobId,
  newPeerMessageId,
  OWNER_FRAME_TYPES,
  PeerConfig,
  PHONE_PATCH_ENTRIES,
  PluginAddRequestFrame,
  PluginKey,
  PROBLEMS_FEATURE,
  parseFrame,
  parsePeerMessage,
  type RateLimitT,
  READY_WIDE_FEATURE,
  ROUTE_LIST,
  readyFeaturesFor,
  routes,
  SessionState,
  SIGNED_FRAME_TYPES,
  signedTypesInSchemas,
  spendReadingFromUsage,
  THREAD_SESSION_OPT_ROWS,
  THREAD_TRACE_PAGE_FEATURE,
  TURN_PUSH_FEATURE,
  V2_READ_OWNER_FRAME_TYPES,
  V2_READ_RESPONSE_FOR,
  WIDE_FEATURES_FEATURE,
  withoutSpend,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

describe('http', () => {
  const fixtures = loadFixtures()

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
      expect(ROUTE_LIST.filter((r) => r.auth === 'share-token').map((r) => `${r.method} ${r.path}`)).toEqual([
        'POST /api/share',
      ])
      expect(ROUTE_LIST.filter((r) => r.auth === 'native-act').map((r) => `${r.method} ${r.path}`)).toEqual([
        'POST /api/native/act',
      ])
      expect(ROUTE_LIST.filter((r) => r.auth === 'join-code').map((r) => `${r.method} ${r.path}`)).toEqual([
        'POST /bridge/join',
      ])
      expect(ROUTE_LIST.filter((r) => r.auth === 'bug-inbox').map((r) => `${r.method} ${r.path}`)).toEqual([
        'POST /api/bug-inbox',
      ])
    })
    it('enrollSession takes only { code_auth } and is a code_auth route (WP-N0)', () => {
      expect(routes.enrollSession).toMatchObject({
        method: 'POST',
        path: '/api/auth/enroll/session',
        auth: 'code_auth',
      })
      expect(routes.enrollSession.req.safeParse({ code_auth: 'x' }).success).toBe(true)
      expect(routes.enrollSession.req.safeParse({}).success).toBe(false)
      expect(routes.enrollSession.res.safeParse({ ok: true }).success).toBe(true)
    })
    it('POST /bridge/post accepts exactly the four durable bridge frames', () => {
      const req = routes.bridgePost.req
      for (const t of ['reply', 'card.create', 'thread.upsert', 'inbox.update'])
        expect(req.safeParse(fixtures[t]).success, t).toBe(true)
      for (const t of ['hook.event', 'message', 'ping']) expect(req.safeParse(fixtures[t]).success, t).toBe(false)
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
  // The frame table (frame-table.ts) is the one place that says what each frame type may do. These tests hold it to the
  // schemas and to itself: a frame with no row, a signature the table does not know about, or a rule that contradicts another
  // rule is a failure here, before any relay or bridge reads it.
  const rows = Object.entries(FRAME_TABLE) as Array<[FrameType, FrameRow]>

  describe('frame table', () => {
    it('marks as signed exactly the frames whose schema carries a signature key', () => {
      expect([...SIGNED_FRAME_TYPES].sort()).toEqual([...signedTypesInSchemas()].sort())
    })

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

    it('a frame that is not live is left out of every set the relay and the Mac read', () => {
      expect([...FRAME_SETS.notLive]).toEqual(['session.spawn'])
      for (const set of [
        FRAME_SETS.consumable,
        FRAME_SETS.bridgeDurable,
        FRAME_SETS.ownerStored,
        FRAME_SETS.deviceChecked,
      ])
        expect(set.has('session.spawn')).toBe(false)
      expect(DURABLE_FRAME_TYPES).not.toContain('session.spawn')
    })
  })
})

describe('features cap', () => {
  // The bridge's hello features (features-cap.ts): never more than an older relay reads unless the relay said it reads more,
  // and the retired ones left out only for a relay that reads the marker.
  const names = (n: number) => Array.from({ length: n }, (_, i) => `f${String(i).padStart(2, '0')}/1`)
  /** Today's 20: the retired two among them, as the bridge lists them. */
  const today = [...names(18).slice(0, 3), NATIVE_ACT_FEATURE, ...names(18).slice(3), PROBLEMS_FEATURE]
  const STEP1 = [WIDE_FEATURES_FEATURE] // the relay of 5367f571
  const STEP2 = [WIDE_FEATURES_FEATURE, FEATURES_IMPLIED_FEATURE]

  /** The relay's bridge hello before the widening: features at most 20, the whole hello refused over it. */
  const OldHello = HelloBridgeFrame.extend({
    client: HelloBridgeFrame.shape.client.extend({ features: z.array(z.string().max(40)).max(20).optional() }),
  })
  const hello = (features: string[]) => ({
    v: 1,
    type: 'hello',
    id: '01JBF3V7Q8K2M4N6P8R0S2T41M',
    ts: '2026-11-12T00:00:00.000Z',
    role: 'bridge',
    key_id: '0123456789abcdef',
    sig: 'A'.repeat(86),
    client: { name: 'bridge', version: '1', features },
    agent_config_rev: 0,
  })

  describe('helloFeatures', () => {
    it('an old relay (max 20) takes the hello while the bridge sends 20 or fewer, and refuses a 21st', () => {
      expect(OldHello.safeParse(hello(helloFeatures(today, null))).success).toBe(true)
      expect(OldHello.safeParse(hello(helloFeatures(names(30), null))).success).toBe(true) // cut to 20
      expect(helloFeatures(names(30), null)).toEqual(names(20)) // the first ones: most important first
      expect(OldHello.safeParse(hello(names(21))).success).toBe(false) // why the cut exists
      expect(HelloBridgeFrame.safeParse(hello(names(21))).success).toBe(true)
    })

    it(`sends up to ${FEATURES_MAX} only to a relay that listed ${WIDE_FEATURES_FEATURE}`, () => {
      expect(helloFeatures(names(30), STEP1)).toEqual(names(30))
      expect(helloFeatures(names(70), STEP1)).toHaveLength(FEATURES_MAX)
      expect(helloFeatures(names(30), ['bridge-standby/1'])).toHaveLength(FEATURES_MAX_V1)
    })

    it('leaves the retired ones out only for a relay that reads the marker, and the marker stands for them', () => {
      expect(helloFeatures(today, STEP1)).toEqual(today) // the relay of step 1 still checks them by name
      const two = helloFeatures(today, STEP2)
      expect(two[0]).toBe(FEATURES_IMPLIED_FEATURE)
      for (const f of IMPLIED_BRIDGE_FEATURES) {
        expect(two).not.toContain(f)
        expect(bridgeHasFeature(two, f)).toBe(true)
      }
      expect(two).toHaveLength(today.length - IMPLIED_BRIDGE_FEATURES.length + 1)
      expect(bridgeHasFeature([FEATURES_IMPLIED_FEATURE], 'f00/1')).toBe(false) // it implies only the retired ones
    })

    it('a full list keeps ready-64/1, and the second marker stands for its features at a relay that reads it', () => {
      const full = [...names(60), ...IMPLIED_2_BRIDGE_FEATURES, READY_WIDE_FEATURE]
      const cut = helloFeatures(full, STEP2)
      expect(cut).toHaveLength(FEATURES_MAX)
      expect(cut).toContain(READY_WIDE_FEATURE)
      const all = helloFeatures(full, [...STEP2, FEATURES_IMPLIED_2_FEATURE])
      expect(full.filter((f) => !bridgeHasFeature(all, f))).toEqual([])
      expect(readyFeaturesFor([], all, false)).toContain(TURN_PUSH_FEATURE)
      expect(helloNeedsResend(full, all, STEP2)).toBe(true) // the relay went back to an older version
    })

    it('a hello cut for a relay that takes more, or short for one that no longer reads the marker, is sent again', () => {
      expect(helloNeedsResend(names(30), helloFeatures(names(30), null), [WIDE_FEATURES_FEATURE])).toBe(true)
      expect(helloNeedsResend(names(30), helloFeatures(names(30), null), [])).toBe(false)
      expect(helloNeedsResend(today, helloFeatures(today, STEP2), [WIDE_FEATURES_FEATURE])).toBe(true)
      expect(helloNeedsResend(today, helloFeatures(today, STEP2), STEP2)).toBe(false)
    })
  })

  const BROWSER_EXTRAS_FOR_APP = [BROWSER_VIEW_FEATURE, BROWSER_CLICK_MODS_FEATURE, THREAD_TRACE_PAGE_FEATURE]
  const V1_TWENTY = (
    'schedules/1 schedules/2 heartbeat/1 config-propose/1 custom-themes/1 needs-you/1 quiet-lines/1 bridge-standby/1 features-64/1 ' +
    'features-implied/1 health/1 problems/1 share/1 term-view/1 term-type/1 term-shell/1 agents/1 thread-sessions/1 usage-as-of/1 undo/1'
  ).split(' ')

  describe('readyFeaturesFor', () => {
    it('an older reader gets the V1 ones the relay has, in V1 order, whatever order the relay registered them in', () => {
      const relay = ['new/1', ...[...V1_TWENTY].reverse(), 'newer/1']
      expect(readyFeaturesFor(relay, [], false)).toEqual(V1_TWENTY)
      expect(readyFeaturesFor(relay, names(25), false)).toEqual(V1_TWENTY)
      expect(readyFeaturesFor(V1_TWENTY.slice(0, 19), [], false)).toEqual(V1_TWENTY.slice(0, 19))
    })
    it('an app that lists features-64/1 gets the same; one that does not gets the V1 ones only', () => {
      const relay = ['new/1', ...V1_TWENTY]
      expect(readyFeaturesFor(relay, [WIDE_FEATURES_FEATURE], true)).toEqual([
        ...V1_TWENTY,
        'new/1',
        ...BROWSER_EXTRAS_FOR_APP,
      ])
      expect(readyFeaturesFor(relay, [READY_WIDE_FEATURE], true)).toEqual(V1_TWENTY.concat(BROWSER_EXTRAS_FOR_APP))
      expect(readyFeaturesFor(relay, [], true)).toEqual(V1_TWENTY.concat(BROWSER_EXTRAS_FOR_APP))
    })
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
    it('the started reply takes an http(s) page address and nothing else', () => {
      const started = { ...env('mcp_sign_in_started'), request_id: ULID, server: 'docs', ok: true }
      expect(parseFrame({ ...started, url: 'https://a.example.com/x?y=1' }).ok).toBe(true)
      expect(parseFrame(started).ok).toBe(true)
      for (const url of ['javascript:alert(1)', 'data:text/html,x', '//a.example.com', 'ftp://a.example.com'])
        expect(parseFrame({ ...started, url }).ok).toBe(false)
    })
    it('the sign-in row is minted by the bridge only, and is not a card kind an agent could ask for', () => {
      expect(MESSAGE_ACTION_MINTERS.mcp_signin).toBe('bridge')
      expect(isAgentCardKind('mcp_signin')).toBe(false)
      expect((AGENT_CARD_KINDS as readonly string[]).includes('mcp_signin')).toBe(false)
    })
    it('a row whose action this reader does not know shows its text with no actions, never a failed message', () => {
      const m = Message.parse({ ...base, actions: [{ kind: 'from_the_future', x: 1 }] })
      expect(m.actions).toBeUndefined()
      expect(Message.parse({ ...base, actions: [{ kind: 'open_terminal', thread: 'trip' }] }).actions).toHaveLength(1)
    })
  })
})

describe('nyx memory', () => {
  // The Memory view's Nyx read, app to Mac and back: one signed request and one answer, registered where every other read is.
  // The answer is checked for the shapes Nyx is promised to return, and the request refuses anything the Mac does not read.
  const env = { v: 1, id: '01HZX0000000000000000000A0', ts: '2026-12-09T10:00:00.000Z' }
  const ULID = '01HZX0000000000000000000B1'
  const item = {
    id: '5d2c9f1e-7a33-4b0e-9a55-0d6a2b1c3e4f',
    title: 'Juniper notes',
    scope: 'team',
    team_name: 'Atlas',
    citation: 'https://nyx.example.com/page/5d2c9f1e',
  }
  const res = {
    ...env,
    type: 'nyx.read_result',
    request_id: ULID,
    state: 'ok',
    items: [{ ...item, snippet: 'a line' }],
  }

  describe('nyx.read_result', () => {
    it('lets a newer Mac add a field to an item or a page without failing the answer', () => {
      expect(NyxReadResultFrame.safeParse({ ...res, items: [{ ...item, snippet: 's', rank: 1 }] }).success).toBe(true)
      const page = { ...item, body: 'b', source: null, version: 1, editor: 'x' }
      expect(NyxReadResultFrame.safeParse({ ...res, items: undefined, page }).success).toBe(true)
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

describe('plugin add target', () => {
  // `plugin.add.request` gains an optional `target`: absent or 'main' is Main (as before), {thread: <id>} is one thread. A thread target is a new
  // feature id (plugin-add/2), so an app only sends one to a bridge that can do it: an old bridge must never install into Main when the owner asked
  // for one thread. The frame stays strict, and the old shape (no target) still parses.
  const base = {
    v: 1,
    type: 'plugin.add.request',
    id: '01JBF3V7Q8K2M4N6P8R0S2T46J',
    ts: '2026-10-28T15:32:10.120Z',
    control_id: '01JBF3V7Q8K2M4N6P8R0S2T46K',
    plugin: 'notes',
    marketplace: 'market',
    device_id: 'd_rjxnk4xufxem5xago5zd',
    osig: 'JEpuYuj1RAJsXqCN_wFKXFWjqQo21QJATh82lw_n2Ace5lFDPBqXRLougsb5n573QvQ0SkaTeMU1szquIcEb5g',
  }

  describe('the plugin.add.request target', () => {
    it('the old request, with no target, still parses (an app that predates the target)', () => {
      expect(PluginAddRequestFrame.safeParse(base).success).toBe(true)
      expect(parseFrame(base).ok).toBe(true)
    })

    it('takes "main" or one thread, and nothing else', () => {
      for (const target of ['main', { thread: 'trip' }])
        expect(PluginAddRequestFrame.safeParse({ ...base, target }).success).toBe(true)
      for (const target of [
        'trip',
        'all',
        null,
        {},
        { thread: '' },
        { thread: 'Not A Thread' },
        { thread: 'trip', extra: 1 },
        { thread: ['trip'] },
      ])
        expect(PluginAddRequestFrame.safeParse({ ...base, target }).success).toBe(false)
    })
  })

  describe('a plugin key (name@marketplace)', () => {
    it('is two plain names joined by one @', () => {
      for (const k of ['notes@market', 'a@b', 'n.o-t_es1@my-market.2'])
        expect(PluginKey.safeParse(k).success).toBe(true)
      for (const k of [
        'notes',
        '@market',
        'notes@',
        'a@b@c',
        'a b@c',
        '../x@y',
        '-rf@y',
        'x@-y',
        `${'x'.repeat(65)}@m`,
        '',
      ])
        expect(PluginKey.safeParse(k).success).toBe(false)
    })
  })
})

describe('usage spend', () => {
  // The company spend meter's data (usage-readings.ts, usage-spend.ts): the get_usage answer of Claude Code read strictly on its figures,
  // the gateway's spend_limit window from a status line, dollars that travel only to a relay that lists usage-spend/1, and dollars kept
  // across a newer reading that has only a percent.
  const NOW = Date.parse('2026-12-01T12:00:00.000Z')
  const AT = new Date(NOW).toISOString()
  const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()
  const LATER = '2026-12-31T00:00:00.000Z'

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

  const state = (rows: RateLimitT[]) => ({
    session_id: 'main-1',
    source: 'mod',
    capabilities: ['stop'],
    rate_limits: rows,
    surfaces: [],
    at: AT,
  })

  describe('the new fields on the wire, old and new peers', () => {
    const OldRow = z.strictObject({
      kind: z.string().max(24),
      percent: z.number().min(0).max(100).optional(),
      resets_at: IsoTs.optional(),
      as_of: IsoTs.optional(),
    })
    const OldState = SessionState.extend({ rate_limits: z.array(OldRow).max(6).default([]) })
    const rows: RateLimitT[] = [
      { kind: 'spend_limit', percent: 41, used_usd: 412, limit_usd: 1000, period: 'monthly', as_of: ago(2) },
      { kind: 'seven_day', percent: 10, resets_at: LATER, as_of: ago(2) },
    ]
    it('this build reads the fields; an older app refuses them, so they go only to a relay that lists usage-spend/1', () => {
      expect(SessionState.safeParse(state(rows)).success).toBe(true)
      expect(OldState.safeParse(state(rows)).success).toBe(false)
      expect(OldState.safeParse(state(withoutSpend(rows))).success).toBe(true)
    })
  })
})

describe('bug report', () => {
  // The bug report wire shapes (src/bug-report.ts and `bug.context` in frames.ts): strict, capped, and the read is a signed owner frame.
  const body = {
    what_went_wrong: 'It broke',
    versions: { app: '1', bridge: '1', relay: '1', claude_code: '2' },
    recent_errors: [],
    logs: '',
  }
  const ulid = '01HZX0000000000000000000AA'

  describe('BugReportBody client and routes', () => {
    it('still takes a body without either (an older app)', () => {
      expect(BugReportBody.safeParse(body).success).toBe(true)
    })
    it('the inbox keeps them, and drops a bad value instead of the report', () => {
      const d = (report: Record<string, unknown>) => ({
        type: 'bug.reported',
        timestamp: '2026-11-10T00:00:00.000Z',
        data: { id: ulid, device_id: 'd_abcdefghijklmnopqrst', report: { ...body, ...report } },
      })
      const ok = BugInboxDelivery.parse(d({ client: 'mac_app', routes: ['home'] }))
      expect(ok.data.report.client).toBe('mac_app')
      expect(ok.data.report.routes).toEqual(['home'])
      const bad = BugInboxDelivery.parse(d({ client: 'phone', routes: 'thread' }))
      expect(bad.data.report.client).toBeUndefined()
      expect(bad.data.report.routes).toBeUndefined()
    })
  })

  describe('bug.context', () => {
    it('is a signed owner read answered by bug.context_result, with 1..200 lines', () => {
      expect(V2_READ_OWNER_FRAME_TYPES).toContain('bug.context')
      expect(OWNER_FRAME_TYPES).toContain('bug.context')
      expect(V2_READ_RESPONSE_FOR['bug.context']).toBe('bug.context_result')
      const env = { v: 1, id: ulid, ts: '2026-11-10T00:00:00.000Z', type: 'bug.context', request_id: ulid }
      const owner = { device_id: 'd_abcdefghijklmnopqrst', osig: 'A'.repeat(86) }
      const s = frameSchemas['bug.context']
      expect(s.safeParse({ ...env, lines: 200, ...owner }).success).toBe(true)
      expect(s.safeParse({ ...env, lines: 201, ...owner }).success).toBe(false)
      expect(s.safeParse({ ...env, lines: 0, ...owner }).success).toBe(false)
      expect(s.safeParse({ ...env, lines: 5 }).success).toBe(false) // unsigned
    })
  })
})

describe('fleet messages', () => {
  // Fleet messages (peer.ts, channel-meta.ts, settings-table.ts): the wire shape, the note's trust, and the two owner-only marks.
  const _base = () => ({
    v: 1,
    id: newPeerMessageId(),
    from: 'linked',
    label: 'TASK',
    text: 'do it',
    chain: 0,
    from_peer_task: false,
    sent_at: new Date().toISOString(),
  })

  describe('a fleet message on the wire', () => {
    test('a peer link is fleet only when the owner wrote true', () => {
      const url = 'https://x.example.com/hook/peer/cn_x'
      expect(PeerConfig.parse({ name: 'beta', url, fleet: true }).fleet).toBe(true)
      expect(PeerConfig.parse({ name: 'beta', url }).fleet).toBeUndefined()
      expect(PeerConfig.parse({ name: 'beta', url, fleet: 'yes' }).fleet).toBeUndefined()
    })
  })

  describe('the fleet note for the agent', () => {
    const meta = (over: Record<string, string | undefined>) => ({
      chat_id: 'trip',
      thread_id: 'trip',
      thread_name: 'Trip',
      message_id: newPeerMessageId(),
      ts: new Date().toISOString(),
      kind: 'fleet',
      trust: 'agent',
      fleet_from: 'beta',
      fleet_job: newFleetJobId(),
      fleet_type: 'TASK',
      ...over,
    })
    test('is never the owner, outside text or the system, and needs its keys', () => {
      for (const trust of ['owner', 'external', 'system'])
        expect(ChannelMeta.safeParse(meta({ trust })).success).toBe(false)
      expect(ChannelMeta.safeParse(meta({ fleet_job: undefined })).success).toBe(false)
    })
  })

  describe('fleet_lead is the owner’s alone', () => {
    test('its row is Mac-only, in the registry view, and no agent or phone path reaches it', () => {
      expect(THREAD_SESSION_OPT_ROWS.fleet_lead).toMatchObject({ phone: false, agent: false, risk: 'mac' })
      expect(HIGH_RISK_SETTING_PATHS).toContain('threads.session_opts.fleet_lead')
      expect(AGENT_SETTING_PATHS.some((p) => p.includes('fleet_lead'))).toBe(false)
      expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('threads.session_opts.fleet_lead')
      expect(PHONE_PATCH_ENTRIES.some((p) => p.includes('fleet_lead'))).toBe(false)
    })
  })

  describe('the caller’s mode limit on a fleet TASK', () => {
    const base = {
      v: 1,
      id: newPeerMessageId(),
      from: 'linked',
      text: 'Do it.',
      chain: 0,
      from_peer_task: false,
      sent_at: '2026-12-04T10:00:00.000Z',
      kind: 'fleet',
      job: newFleetJobId(),
      label: 'TASK',
    }
    test('an unknown, mis-cased or non-string mode is refused', () => {
      for (const m of ['root', 'Default', 'manual', '', 3, null, ['plan']])
        expect(parsePeerMessage({ ...base, mode_limit: m }).success, JSON.stringify(m)).toBe(false)
    })
  })
})

describe('channel meta', () => {
  const ok = {
    chat_id: 'general',
    thread_id: 'general',
    thread_name: 'General',
    message_id: 'm_x',
    ts: '2026-10-28T15:00:00.000Z',
    kind: 'text',
    trust: 'owner',
  }

  describe('ChannelMeta', () => {
    it('every kind and trust in the spec is accepted, nothing else', () => {
      for (const kind of CHANNEL_KINDS) {
        const more =
          kind === 'peer_message'
            ? { trust: 'external', peer: 'work', peer_msg_id: 'msg_01HZX3K9M2Q4R5T6V7W8Y9ABCD', chain: '0' }
            : kind === 'fleet'
              ? { trust: 'agent', fleet_from: 'beta', fleet_job: 'fj_01HZX3K9M2Q4R5T6V7W8Y9ABCD', fleet_type: 'TASK' }
              : kind === 'onboarding'
                ? { trust: 'system' } // the setup hello is only ever the bridge's own text
                : {} // peer_message needs these (peer.test.ts)
        expect(ChannelMeta.safeParse({ ...ok, kind, ...more }).success, kind).toBe(true)
      }
      for (const trust of CHANNEL_TRUSTS) expect(ChannelMeta.safeParse({ ...ok, trust }).success, trust).toBe(true)
      expect(ChannelMeta.safeParse({ ...ok, kind: 'telepathy' }).success).toBe(false)
      expect(ChannelMeta.safeParse({ ...ok, trust: 'admin' }).success).toBe(false)
      // 7 of spec 4.3 (voice notes and live calls are archived) + schedule_run, schedule_held, spawn_request, share, handoff, wake (wake_me), peer_message, fleet, onboarding
      expect(CHANNEL_KINDS).toHaveLength(16)
    })
    it('the setup hello is trust system and nothing else', () => {
      expect(ChannelMeta.safeParse({ ...ok, kind: 'onboarding', trust: 'system' }).success).toBe(true)
      for (const trust of ['owner', 'owner_voice', 'external', 'agent'])
        expect(ChannelMeta.safeParse({ ...ok, kind: 'onboarding', trust }).success, trust).toBe(false)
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
  const hookEvent = (event: object) => ({
    v: 1,
    id: '01JBF3WA0H1J2K3M4N5P6Q7R8S',
    ts: '2030-01-01T00:00:00.000Z',
    type: 'hook.event',
    event,
    delivery: 'live',
  })

  describe('reply_to on a hook.event', () => {
    it('an old bridge parse (a schema without the field) takes the frame and strips it', () => {
      const OldEvent = NormalizedEvent.omit({ reply_to: true })
      const OldHookEvent = HookEventFrame.extend({ event: OldEvent })
      const OldDigest = HookDigestFrame.extend({
        events: HookDigestFrame.shape.events.element.omit({ reply_to: true }).array(),
      })
      const old = OldHookEvent.parse(hookEvent({ ...EVENT, reply_to: REPLY }))
      expect(old.event).not.toHaveProperty('reply_to')
      expect(old.event.id).toBe(EVENT.id)
      const digest = OldDigest.parse({
        v: 1,
        id: '01JBF3WA0H1J2K3M4N5P6Q7R8S',
        ts: '2030-01-01T00:00:00.000Z',
        type: 'hook.digest',
        window: { start: '2030-01-01T00:00:00.000Z', end: '2030-01-01T07:00:00.000Z' },
        threads: [],
        events: [{ ...EVENT, reply_to: REPLY }],
      })
      expect(digest.events[0]).not.toHaveProperty('reply_to')
    })
    it('never reaches the browser: an inbox item has no reply_to', () => {
      const item = InboxItem.parse({ ...EVENT, reply_to: REPLY, state: 'new' })
      expect(item).not.toHaveProperty('reply_to')
    })
  })
})

it('a frame of the removed Undo, from an older app or still held by a relay, is no "update Talos" sign', () => {
  for (const type of ['undo.request', 'undo.request.result'])
    expect(classifyUnparsed({ type }, 'relay_to_app')).toEqual({ kind: 'broken' })
})
