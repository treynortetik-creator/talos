// The passkey flow at the API level: the cases of the old Chromium passkey spec that no other auth test pinned (the browser
// added only the WebAuthn prompt, which the soft authenticator stands in for). The real auth module over the fake services,
// driven through Hono's request(). Already pinned elsewhere, and so not repeated here: an expired or used code is 410
// (enrollment.test.ts), five misses lock the IP and burn no code (enrollment.test.ts), the device key binds and the Mac pins
// (enrollment.test.ts), a sign-in naming a device needs its proof (device-proof-login.test.ts, device-proof-gaps.test.ts).
import {
  bindingMac,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  newEnrollCode,
} from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { COOKIE_NAME } from '../../src/auth/util.ts'
import { afterEachReset, type Harness, makeHarness, newDevice } from './helpers.ts'
import { softAuthenticator } from './soft-passkey.ts'

afterEach(afterEachReset)

const DAY = 86_400_000
const xff = (ip: string) => ({ 'X-Forwarded-For': ip, 'X-Real-IP': ip })

async function newCode(h: Harness) {
  const code = newEnrollCode()
  const codeAuth = deriveEnrollAuth(code)
  const hash = enrollAuthHash(codeAuth)
  const res = await h.bridgePost('/bridge/enroll', {
    code_id: enrollCodeId(hash),
    code_auth_hash: hash,
    expires_at: new Date(h.fake.clock.now() + 600_000).toISOString(),
  })
  expect(res.status).toBe(200)
  return { code, codeAuth }
}

/** enroll/options then enroll/verify with the soft passkey: the response of the verify, whose Set-Cookie is the session. */
async function register(h: Harness, passkey: ReturnType<typeof softAuthenticator>, codeAuth: string, ip: string) {
  const opts = await h.post('/api/auth/enroll/options', { code_auth: codeAuth }, undefined, xff(ip))
  expect(opts.status).toBe(200)
  const { challenge } = (await opts.json()) as { challenge: string }
  return h.post(
    '/api/auth/enroll/verify',
    { code_auth: codeAuth, response: passkey.register(challenge), device_name: 'Harness passkey' },
    undefined,
    xff(ip),
  )
}

async function signIn(h: Harness, passkey: ReturnType<typeof softAuthenticator>, ip: string, cookie?: string) {
  const o = await h.post('/api/auth/login/options', {}, undefined, xff(ip))
  const { challenge } = (await o.json()) as { challenge: string }
  return h.post('/api/auth/login/verify', { response: passkey.assert(challenge) }, cookie, xff(ip))
}

const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] as string
const me = (h: Harness, cookie: string) => h.app.request('/api/me', { headers: { Cookie: cookie } })

async function deviceBody(code: string, codeAuth: string, name: string) {
  const d = await newDevice()
  return {
    d,
    body: {
      device: { id: d.id, name, pubkey_jwk: d.jwk },
      binding: bindingMac(deriveEnrollBind(code), d.id, d.jwk),
      code_auth: codeAuth,
    },
  }
}

describe('passkey enrollment sets the session cookie', () => {
  it('the exact cookie: a 43-character value, 90 days, path /, Secure, HttpOnly, SameSite=Strict; the code then cannot be used again', async () => {
    const h = await makeHarness()
    const c = await newCode(h)
    const res = await register(h, softAuthenticator(), c.codeAuth, '198.51.100.1')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    const raw = res.headers.get('set-cookie') ?? ''
    expect(raw).toMatch(
      new RegExp(`^${COOKIE_NAME}=[A-Za-z0-9_-]{43}; Max-Age=7776000; Path=/; Secure; HttpOnly; SameSite=Strict$`),
    )
    // the name carries the __Host- prefix, which a browser accepts only with Secure, Path=/ and no Domain
    expect(COOKIE_NAME.startsWith('__Host-')).toBe(true)
    expect(raw).not.toMatch(/Domain=/i)
    // half 2 with the same session: the device key binds with no second registration
    const { d, body } = await deviceBody(c.code, c.codeAuth, 'Phone')
    expect((await h.post('/api/auth/device/verify', body, cookieOf(res))).status).toBe(202)
    expect(await (await me(h, cookieOf(res))).json()).toMatchObject({
      device_id: d.id,
      device_pinned: false,
      has_passkey: true,
    })
    // the same code from another address: used, so 410, and no cookie is set
    const again = await h.post('/api/auth/enroll/options', { code_auth: c.codeAuth }, undefined, xff('198.51.100.2'))
    expect(again.status).toBe(410)
    expect(again.headers.get('set-cookie')).toBeNull()
  })
})

describe('a second storage jar (a fresh browser profile) with the same passkey', () => {
  it('signs in without registering, binds its own device key, and sees both devices once the Mac pins it', async () => {
    const h = await makeHarness()
    const passkey = softAuthenticator()
    // jar 1: enroll the passkey, bind device 1, the Mac pins it
    const c1 = await newCode(h)
    const reg = await register(h, passkey, c1.codeAuth, '198.51.100.5')
    expect(reg.status).toBe(200)
    const jar1 = cookieOf(reg)
    const one = await deviceBody(c1.code, c1.codeAuth, 'First jar')
    expect((await h.post('/api/auth/device/verify', one.body, jar1)).status).toBe(202)
    h.state.core.setPinned(one.d.id, true)

    // jar 2: no cookie; the passkey alone signs in, and no enroll route is called
    const login = await signIn(h, passkey, '198.51.100.6')
    expect(login.status).toBe(200)
    expect(await login.json()).toEqual({ ok: true })
    const jar2 = cookieOf(login)
    expect(jar2).not.toBe(jar1)
    expect(await (await me(h, jar2)).json()).toMatchObject({ has_passkey: true, device_pinned: false })

    // a fresh code binds this jar's own device key
    const c2 = await newCode(h)
    const two = await deviceBody(c2.code, c2.codeAuth, 'Second jar')
    expect((await h.post('/api/auth/device/verify', two.body, jar2)).status).toBe(202)
    expect(await (await me(h, jar2)).json()).toMatchObject({ device_id: two.d.id, device_pinned: false })

    // the device list is owner data: refused until the Mac pins this jar's device, then it lists both
    expect((await h.app.request('/api/devices', { headers: { Cookie: jar2 } })).status).toBe(403)
    h.state.core.setPinned(two.d.id, true)
    const list = (await (await h.app.request('/api/devices', { headers: { Cookie: jar2 } })).json()) as Array<{
      id: string
    }>
    expect(list.map((x) => x.id).sort()).toEqual([one.d.id, two.d.id].sort())
  })
})

describe('sign-in rotates the session, and a session idle for more than 90 days is refused', () => {
  it('the old cookie dies when the passkey signs in again; the new one lives to day 89 and is 401 after 90 unused days', async () => {
    const h = await makeHarness()
    const passkey = softAuthenticator()
    const c = await newCode(h)
    const first = cookieOf(await register(h, passkey, c.codeAuth, '198.51.100.7'))
    const second = cookieOf(await signIn(h, passkey, '198.51.100.7', first))
    expect(second).not.toBe(first)
    expect((await me(h, first)).status).toBe(401)
    expect((await me(h, second)).status).toBe(200)

    // a request at day 89 keeps it (and slides the window); the full 90 days and a second unused, it is gone
    h.fake.clock.advance(89 * DAY)
    expect((await me(h, second)).status).toBe(200)
    h.fake.clock.advance(90 * DAY + 1000)
    expect((await me(h, second)).status).toBe(401)
  })

  it('a session unused for 89 days is still in; one unused for 90 days and a second is out (the default idle window)', async () => {
    const h = await makeHarness()
    const passkey = softAuthenticator()
    const c = await newCode(h)
    const a = cookieOf(await register(h, passkey, c.codeAuth, '198.51.100.8'))
    const b = cookieOf(await signIn(h, passkey, '198.51.100.9')) // a second session, not touched until the end
    h.fake.clock.advance(89 * DAY)
    expect((await me(h, a)).status).toBe(200)
    h.fake.clock.advance(1 * DAY + 1000)
    expect((await me(h, b)).status).toBe(401)
  })
})

describe('no step-up since 2026-11-14', () => {
  it('the step-up routes are gone, revoking a device takes no token (an old app token is never read), and the last device takes its session with it', async () => {
    const h = await makeHarness()
    const cookie = await h.loginPinned()
    const deviceId = ((await (await me(h, cookie)).json()) as { device_id: string }).device_id
    for (const path of ['/api/auth/stepup/options', '/api/auth/stepup/verify'])
      expect((await h.post(path, { purpose: 'device:revoke' }, cookie)).status).toBe(404)
    expect(
      (await h.post(`/api/devices/${deviceId}/revoke`, { stepup_token: 'st_from_an_old_app' }, cookie)).status,
    ).toBe(204)
    // the only device is gone, so the session went with it
    expect((await h.post(`/api/devices/${deviceId}/revoke`, {}, cookie)).status).toBe(401)
    expect((await me(h, cookie)).status).toBe(401)
  })
})

describe('a refused stranger (the Mac answers N)', () => {
  it('cannot sign in again with the passkey the relay kept, and its old session cannot sign the owner out', async () => {
    const h = await makeHarness()
    // the owner: a pinned device with a live session
    const ownerCookie = await h.loginPinned('cred-owner')
    expect((await me(h, ownerCookie)).status).toBe(200)
    // a stranger who saw the next enrollment link registers a passkey and binds a device; the Mac declines the pin
    const stranger = softAuthenticator()
    const c = await newCode(h)
    const reg = await register(h, stranger, c.codeAuth, '198.51.100.20')
    expect(reg.status).toBe(200)
    const strangerCookie = cookieOf(reg)
    const { d, body } = await deviceBody(c.code, c.codeAuth, 'not mine')
    expect((await h.post('/api/auth/device/verify', body, strangerCookie)).status).toBe(202)
    await h.fake.bus.injectBridgeFrame({
      v: 1,
      type: 'device.pinned',
      id: '01JBF3V7Q8K2M4N6P8R0S2T41N',
      ts: new Date().toISOString(),
      device_id: d.id,
      ok: false,
      reason: 'declined',
    })
    expect(h.state.core.device(d.id)?.pinned).toBe(false)
    // days later: the passkey signs in again, and an unpinned session may only finish pairing, never reach logout-all
    h.fake.clock.advance(3 * DAY)
    const again = await signIn(h, stranger, '198.51.100.20')
    const strangerSignedIn = again.status === 200
    let ownerKickedOut = false
    if (strangerSignedIn) {
      const r = await h.post('/api/auth/logout-all', {}, cookieOf(again))
      ownerKickedOut = r.status === 204 && (await me(h, ownerCookie)).status === 401
    }
    expect({ strangerSignedIn, ownerKickedOut }).toEqual({ strangerSignedIn: false, ownerKickedOut: false })
    // and the cookie the stranger already held cannot sign the owner out either
    expect((await h.post('/api/auth/logout-all', {}, strangerCookie)).status).not.toBe(204)
    expect((await me(h, ownerCookie)).status).toBe(200)
  })
})
