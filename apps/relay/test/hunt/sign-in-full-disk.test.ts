// A full volume (#2328): two small bookkeeping writes of the sign-in module had nothing around them. The session check moves
// "last seen" once a minute, so a paired phone got 500 for every read and its socket was refused; and the 10-minute clean-up
// threw out of a timer, which ends the real relay (installFatalHandlers). Only the bookkeeping is forgiven: every session,
// one-time number and code that has ended or run out is still refused, whether or not the relay could write that down.
import { deriveEnrollAuth, enrollAuthHash, enrollCodeId, newEnrollCode, signBridgeHttp } from '@talos-app/protocol'
import { type FakeClock, fakeClock, t } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import { type Owner, type RealRelay, startRealRelay } from '../review/real-relay.ts'

vi.setConfig({ testTimeout: t(30_000) })

const MIN = 60_000
const DAY = 24 * 3600_000
const SWEEP_FAILED = 'sign-in clean-up step failed; it runs again in 10 minutes'

let r: RealRelay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await r?.stop()
  r = null
})

const logged: { msg: string; line: string }[] = []
const log = (() => {
  const keep = (o: unknown, msg?: string) => void logged.push({ msg: msg ?? '', line: JSON.stringify(o) })
  const l = { info() {}, debug() {}, trace() {}, warn: keep, error: keep, fatal: keep, child: () => l }
  return l as unknown as Logger
})()
const count = (msg: string) => logged.filter((l) => l.msg === msg).length

async function start(env: Record<string, string> = {}): Promise<{ relay: RealRelay; clock: FakeClock; o: Owner }> {
  logged.length = 0
  const clock = fakeClock(new Date().toISOString())
  const relay = await startRealRelay({ clock, log, env })
  r = relay
  return { relay, clock, o: await relay.owner() }
}

/** Every write to these tables fails from now on, as on a full disk; reads go on. Returns the undo. */
function fullDisk(relay: RealRelay, tables?: string[]): () => void {
  const { db } = relay.relay.services
  const all = db.prepare("select name from main.sqlite_master where type = 'table' and name like 'auth%'").pluck().all()
  const names: string[] = []
  for (const table of tables ?? (all as string[]))
    for (const op of ['insert', 'update', 'delete']) {
      const name = `full_${op}_${table}`
      names.push(name)
      db.exec(
        `create temp trigger ${name} before ${op} on main.${table} begin select raise(abort, 'database or disk is full'); end`,
      )
    }
  return () => {
    for (const n of names) db.exec(`drop trigger temp.${n}`)
  }
}

const get = (relay: RealRelay, o: Owner, path = '/api/status') =>
  fetch(`${relay.httpBase}${path}`, { headers: { Cookie: o.cookie } })
const dial = (relay: RealRelay, o: Owner) =>
  relay
    .app(o)
    .connect()
    .then(
      () => 'connected',
      (e) => String(e),
    )

it('a signed-in phone can still read and connect two minutes later', async () => {
  const { relay, clock, o } = await start()
  expect((await get(relay, o)).status).toBe(200)
  fullDisk(relay)
  clock.set(clock.now() + 2 * MIN)
  const res = await get(relay, o)
  expect({ status: res.status, socket: await dial(relay, o) }).toEqual({ status: 200, socket: 'connected' })
  // the expiry did not move, so the browser is not told that it did
  expect(res.headers.get('set-cookie')).toBeNull()
})

for (const [name, env, days] of [
  ['idle', { SESSION_TTL_DAYS: '30', SESSION_IDLE_DAYS: '14' }, 15],
  // exactly at the expiry: not yet past the idle limit, so only the expiry can refuse it
  ['expired', { SESSION_TTL_DAYS: '10', SESSION_IDLE_DAYS: '10' }, 10],
] as const) {
  it(`an ${name} session is refused when its end cannot be written, every time`, async () => {
    const { relay, clock, o } = await start(env)
    expect((await get(relay, o)).status).toBe(200)
    fullDisk(relay)
    clock.set(clock.now() + days * DAY)
    for (let i = 0; i < 2; i++) {
      const res = await get(relay, o)
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'unauthorized', reason: 'expired' })
      expect(await dial(relay, o)).toContain('401')
    }
    expect(count('could not record that a session expired')).toBe(1)
  })
}

it('a session that was ended stays refused, and a sign-out that cannot be written does not claim to have worked', async () => {
  const { relay, clock, o } = await start()
  const other = await relay.owner({ credentialId: 'cred-2' })
  relay.auth.core.deleteSession(o.sessionId, 'revoked')
  fullDisk(relay)
  clock.set(clock.now() + 2 * MIN)
  const res = await get(relay, o)
  expect(res.status).toBe(401)
  expect(await res.json()).toEqual({ error: 'unauthorized', reason: 'revoked' })
  expect(await dial(relay, o)).toContain('401')
  expect((await relay.post('/api/auth/logout', {}, other)).status).toBe(500)
})

it('one-time numbers and codes that ran out stay refused when the clean-up could not delete them', async () => {
  const { relay, clock } = await start()
  const { core } = relay.auth
  const { db } = relay.relay.services
  const codeAuth = deriveEnrollAuth(newEnrollCode())
  const hash = enrollAuthHash(codeAuth)
  core.addCode({ codeId: enrollCodeId(hash), hash, expiresAt: clock.now() + 10 * MIN })
  core.putChallenge('login', 'login-challenge')
  expect(core.useNonce('seen-once')).toBe(true)
  const path = '/bridge/enroll'
  const other = enrollAuthHash(deriveEnrollAuth(newEnrollCode()))
  const body = JSON.stringify({
    code_id: enrollCodeId(other),
    code_auth_hash: other,
    expires_at: new Date(clock.now() + 10 * MIN).toISOString(),
  })
  const { keyId, privateKey } = relay.bridgeKey
  const ts = Math.floor(clock.now() / 1000)
  const authorization = await signBridgeHttp({ privateKey, keyId, method: 'POST', pathWithQuery: path, body, ts })
  const send = () =>
    fetch(`${relay.httpBase}${path}`, { method: 'POST', headers: { Authorization: authorization }, body })
  expect((await send()).status).toBe(200)

  // the clean-up fails, one table at a time, so that no failure hides another; a miss can still be counted
  const undo = fullDisk(relay, ['auth_bridge_nonces', 'auth_challenges', 'auth_enroll_codes'])
  clock.set(clock.now() + 2 * DAY)
  expect(() => clock.advance(0)).not.toThrow()
  expect(count(SWEEP_FAILED)).toBe(1)
  for (const table of ['auth_bridge_nonces', 'auth_challenges', 'auth_enroll_codes'])
    expect(db.prepare(`select count(*) from ${table}`).pluck().get()).toBeGreaterThan(0)

  expect(core.findCode(codeAuth)).toBeNull()
  for (const route of ['/api/auth/enroll/options', '/api/auth/enroll/session']) {
    const res = await relay.post(route, { code_auth: codeAuth }, null)
    expect(res.status).toBe(410)
    expect(res.headers.get('set-cookie')).toBeNull()
  }
  expect((await send()).status).toBe(401)
  // a number that cannot be written down as used does not count as fresh
  expect(() => core.useNonce('never-seen')).toThrow('disk is full')
  undo()
  expect(core.useNonce('seen-once')).toBe(false)
  expect(core.consumeChallenge('login', 'login-challenge')).toBe(false)
})
