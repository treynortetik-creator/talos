import { describe, expect, it } from 'vitest'
import { ROUTE_LIST, routes } from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()

describe('http route table', () => {
  it('every /bridge route uses bridge-sig; every /api route (except auth bootstrap) needs a session', () => {
    for (const r of ROUTE_LIST) {
      if (r.path === '/bridge/join') expect(r.auth, r.path).toBe('join-code')
      else if (r.path.startsWith('/bridge/')) expect(r.auth, r.path).toBe('bridge-sig')
    }
    const open = new Set([
      '/api/auth/enroll/options',
      '/api/auth/enroll/verify',
      '/api/auth/enroll/session',
      '/api/auth/login/options',
      '/api/auth/login/verify',
      '/api/bridge/attest', // public: a phone asks before it has any session (BYOR phase 4)
    ])
    // The v2 share bearer has its own auth mode, for exactly one route (docs/V2-FEATURES.md V1.4)
    const bearer: Record<string, string> = {
      '/api/share': 'share-token',
      '/api/native/act': 'native-act',
      '/api/bug-inbox': 'bug-inbox',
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
    expect(routes.enrollSession).toMatchObject({ method: 'POST', path: '/api/auth/enroll/session', auth: 'code_auth' })
    expect(routes.enrollSession.req.safeParse({ code_auth: 'x' }).success).toBe(true)
    expect(routes.enrollSession.req.safeParse({}).success).toBe(false)
    expect(routes.enrollSession.res.safeParse({ ok: true }).success).toBe(true)
  })
  it("no step-up routes (2026-11-14); device revoke takes an old app's stepup_token and ignores it", () => {
    expect('stepupOptions' in routes).toBe(false)
    expect('stepupVerify' in routes).toBe(false)
    expect(routes.deviceRevoke.req.safeParse({}).success).toBe(true)
    expect(routes.deviceRevoke.req.safeParse({ stepup_token: 'old' }).success).toBe(true)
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
