import { bindingMac, deriveEnrollBind } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { COOKIE_NAME } from '../../src/auth/util.ts'
import { afterEachReset, type Harness, makeHarness, newCode, newDevice } from './helpers.ts'
import { softAuthenticator } from './soft-passkey.ts'

afterEach(afterEachReset)

const DAY = 86_400_000
const xff = (ip: string) => ({ 'X-Forwarded-For': ip, 'X-Real-IP': ip })

/** enroll/options then enroll/verify with the soft passkey: the response of the verify, whose Set-Cookie is the session. */
async function register(
  h: Harness,
  passkey: ReturnType<typeof softAuthenticator>,
  codeAuth: string,
  ip = '203.0.113.7',
) {
  const opts = await h.post('/api/auth/enroll/options', { code_auth: codeAuth }, undefined, xff(ip))
  if (opts.status !== 200) return opts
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
})

describe('passkey registration', () => {
  it('one enrollment code registers ONE passkey (a link seen by someone else cannot add a silent second)', async () => {
    const h = await makeHarness()
    const c = await newCode(h)
    const owner = softAuthenticator()
    expect((await register(h, owner, c.codeAuth)).status).toBe(200)
    // The attacker who saw the link registers their own passkey with the same code. The Mac never hears about it:
    // device.enrolled only fires on /device/verify, which the attacker skips.
    const attacker = softAuthenticator()
    const res = await register(h, attacker, c.codeAuth, '198.51.100.66')
    expect(res.status).toBe(410)
  })

  it('registration cannot replace an existing credential (credential ids are public via excludeCredentials)', async () => {
    const h = await makeHarness()
    const owner = softAuthenticator()
    const c1 = await newCode(h)
    expect((await register(h, owner, c1.codeAuth)).status).toBe(200)
    const before = h.state.core.credential(owner.credId)?.publicKey
    // Second code (the owner is enrolling another keychain). The attacker reuses the OWNER's credential id with
    // their own key; the id is printed in enroll/options.excludeCredentials.
    const c2 = await newCode(h)
    const attacker = softAuthenticator(new Uint8Array(Buffer.from(owner.credId, 'base64url')))
    const res = await register(h, attacker, c2.codeAuth, '198.51.100.66')
    expect(res.status).not.toBe(200)
    expect(h.state.core.credential(owner.credId)?.publicKey).toEqual(before)
    // And the owner can still sign in.
    expect((await signIn(h, owner, '198.51.100.7')).status).toBe(200)
  })
})
