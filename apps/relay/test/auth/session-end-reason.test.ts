import { t as scaled } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { afterEachReset, type Harness, makeHarness } from './helpers.ts'

// The tests already had a longer budget; the setup hook (a relay and a passkey per test) needs one too: under a full gate's
// parallel load it took over the 10 s default (8 of 8 under load here). Scaled by the machine's time factor.
vi.setConfig({ testTimeout: 60_000, hookTimeout: scaled(30_000) })

const DAY = 24 * 3600_000

describe('the 401 says why the session ended', () => {
  let h: Harness
  afterEach(afterEachReset)
  beforeEach(async () => {
    // these test the idle and end-record mechanics with the old limits named; the defaults are 90 and 90
    h = await makeHarness({ env: { SESSION_TTL_DAYS: '30', SESSION_IDLE_DAYS: '14' } })
  })
  const me = async (cookie: string) => {
    const res = await h.app.request('/api/me', { headers: { Cookie: cookie } })
    return { status: res.status, body: (await res.json()) as { error?: string; reason?: string } }
  }

  it('a session that expired and was tidied away is "logged_out_everywhere" after sign-out everywhere', async () => {
    const old = await h.loginPinned()
    h.fake.clock.jump(15 * DAY)
    h.state.core.purge()
    expect(await me(old)).toMatchObject({ status: 401, body: { reason: 'expired' } })
    const now = await h.loginPinned()
    expect((await h.post('/api/auth/logout-all', {}, now)).status).toBe(204)
    expect(await me(old)).toMatchObject({ status: 401, body: { reason: 'logged_out_everywhere' } })
  })

  it('sign-out everywhere is all or nothing: a failure while relabelling expired rows ends no session', async () => {
    const cookie = await h.loginPinned()
    const db = h.state.core.db
    const realPrepare = db.prepare.bind(db)
    db.prepare = ((sql: string) => {
      if (/update auth_session_ends set reason/.test(sql)) throw new Error('disk full')
      return realPrepare(sql)
    }) as typeof db.prepare
    expect(() => h.state.core.deleteAllSessions()).toThrow('disk full')
    db.prepare = realPrepare as typeof db.prepare
    expect((await me(cookie)).status).toBe(200)
    expect(db.prepare('select count(*) from auth_session_ends').pluck().get()).toBe(0)
  })

  it('a session that was signed in again, then its device is revoked, is "revoked": the phone must wipe', async () => {
    const cookie = await h.loginPinned()
    const token = cookie.split('=')[1] ?? ''
    const id = h.state.core.lookupSession(token)?.deviceId as string
    h.state.core.deleteSession(h.state.core.lookupSession(token)?.id as string, 'signed_in_again')
    expect(await me(cookie)).toMatchObject({ status: 401, body: { reason: 'signed_in_again' } })
    h.state.core.revokeDevice(id)
    expect(await me(cookie)).toMatchObject({ status: 401, body: { reason: 'revoked' } })
  })
})
