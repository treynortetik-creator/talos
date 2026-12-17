import {
  bindingMac,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  newEnrollCode,
  newUlid,
  signDeviceProof,
} from '@talos-app/protocol'
import { afterEach, expect, it } from 'vitest'
import { afterEachReset, type Harness, makeHarness, newDevice } from './helpers.ts'
import { softAuthenticator } from './soft-passkey.ts'

afterEach(afterEachReset)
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
  return { code, codeAuth, codeId: enrollCodeId(hash) }
}
const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] as string
const pinnedFrame = (h: Harness, id: string, ok: boolean) => ({
  v: 1,
  type: 'device.pinned',
  id: newUlid(),
  ts: new Date(h.fake.clock.now()).toISOString(),
  device_id: id,
  ok,
  ...(ok ? {} : { reason: 'declined' }),
})

it('after a declined pairing the deleted passkey cannot pair a retry; a new passkey signs in', async () => {
  const h = await makeHarness()
  const d = await newDevice()
  const register = async (code: { codeAuth: string }, pk: ReturnType<typeof softAuthenticator>, ip: string) => {
    const o = await h.post('/api/auth/enroll/options', { code_auth: code.codeAuth }, undefined, xff(ip))
    const { challenge } = (await o.json()) as { challenge: string }
    const reg = await h.post(
      '/api/auth/enroll/verify',
      { code_auth: code.codeAuth, response: pk.register(challenge) },
      undefined,
      xff(ip),
    )
    expect(reg.status).toBe(200)
    return cookieOf(reg)
  }
  const body = (c: { code: string; codeAuth: string }) => ({
    device: { id: d.id, name: 'Phone', pubkey_jwk: d.jwk },
    binding: bindingMac(deriveEnrollBind(c.code), d.id, d.jwk),
    code_auth: c.codeAuth,
  })
  const pk1 = softAuthenticator()
  const c1 = await newCode(h)
  const cookie1 = await register(c1, pk1, '198.51.100.1')
  expect((await h.post('/api/auth/device/verify', body(c1), cookie1, xff('198.51.100.2'))).status).toBe(202)
  await h.fake.bus.injectBridgeFrame(pinnedFrame(h, d.id, false))

  // Stale client: the old session (carrying the deleted passkey) must not pair again.
  const c2 = await newCode(h)
  const stale = await h.post('/api/auth/device/verify', body(c2), cookie1, xff('198.51.100.3'))
  expect(stale.status).toBe(401)

  // The honest retry registers a fresh passkey and proves the device key.
  const pk2 = softAuthenticator()
  const c3 = await newCode(h)
  const cookie2 = await register(c3, pk2, '198.51.100.4')
  const ask = await h.post('/api/auth/device/verify', body(c3), cookie2, xff('198.51.100.5'))
  expect(ask.status).toBe(409)
  const { challenge: nonce } = (await ask.json()) as { challenge: string }
  const sig = await signDeviceProof(d.key.privateKey, { nonce, codeId: c3.codeId, deviceId: d.id })
  expect(
    (await h.post('/api/auth/device/verify', { ...body(c3), proof: { nonce, sig } }, cookie2, xff('198.51.100.6')))
      .status,
  ).toBe(202)
  await h.fake.bus.injectBridgeFrame(pinnedFrame(h, d.id, true))
  const credId = h.state.core.device(d.id)?.credentialId
  expect(h.state.core.credential(credId as string)).not.toBeNull()
  expect((await h.post('/api/auth/logout', {}, cookie2, xff('198.51.100.7'))).status).toBe(204)
  const lo = await h.post('/api/auth/login/options', {}, undefined, xff('198.51.100.8'))
  const { challenge: lc } = (await lo.json()) as { challenge: string }
  const login = await h.post('/api/auth/login/verify', { response: pk2.assert(lc) }, undefined, xff('198.51.100.8'))
  expect(login.status).toBe(200)
})

async function registerWith(h: Harness, pk: ReturnType<typeof softAuthenticator>, ip: string) {
  const code = await newCode(h)
  const o = await h.post('/api/auth/enroll/options', { code_auth: code.codeAuth }, undefined, xff(ip))
  const { challenge } = (await o.json()) as { challenge: string }
  const reg = await h.post(
    '/api/auth/enroll/verify',
    { code_auth: code.codeAuth, response: pk.register(challenge) },
    undefined,
    xff(ip),
  )
  expect(reg.status).toBe(200)
  return cookieOf(reg)
}
const pairBody = (c: { code: string; codeAuth: string }, d: Awaited<ReturnType<typeof newDevice>>) => ({
  device: { id: d.id, name: 'Phone', pubkey_jwk: d.jwk },
  binding: bindingMac(deriveEnrollBind(c.code), d.id, d.jwk),
  code_auth: c.codeAuth,
})
const tokenOf = (cookie: string) => cookie.slice(cookie.indexOf('=') + 1)

it('declining a browser that shares a synced passkey keeps the passkey and the session of a once-paired device', async () => {
  const h = await makeHarness()
  const a = await newDevice()
  const pk = softAuthenticator()
  const cookieA = await registerWith(h, pk, '198.51.100.11')
  const ca = await newCode(h)
  expect((await h.post('/api/auth/device/verify', pairBody(ca, a), cookieA, xff('198.51.100.12'))).status).toBe(202)
  await h.fake.bus.injectBridgeFrame(pinnedFrame(h, a.id, true))
  // A is declined on a re-enroll: unpinned, but it has been paired once and keeps its session.
  await h.fake.bus.injectBridgeFrame(pinnedFrame(h, a.id, false))
  const credId = h.state.core.device(a.id)?.credentialId as string
  expect(h.state.core.endedReasonForToken(tokenOf(cookieA))).toBeNull()

  // Browser B shares the keychain: it signs in with the same passkey and asks to pair. The Mac says no.
  const lo = await h.post('/api/auth/login/options', {}, undefined, xff('198.51.100.13'))
  const { challenge } = (await lo.json()) as { challenge: string }
  const login = await h.post(
    '/api/auth/login/verify',
    { response: pk.assert(challenge) },
    undefined,
    xff('198.51.100.13'),
  )
  expect(login.status).toBe(200)
  const cookieB = cookieOf(login)
  const b = await newDevice()
  const cb = await newCode(h)
  expect((await h.post('/api/auth/device/verify', pairBody(cb, b), cookieB, xff('198.51.100.14'))).status).toBe(202)
  await h.fake.bus.injectBridgeFrame(pinnedFrame(h, b.id, false))

  expect(h.state.core.endedReasonForToken(tokenOf(cookieA))).toBeNull()
  expect(h.state.core.credential(credId)).not.toBeNull()
})

it('device/verify refuses a session whose passkey row is gone', async () => {
  const h = await makeHarness()
  const d = await newDevice()
  const cookie = await registerWith(h, softAuthenticator(), '198.51.100.21')
  h.state.core.db.prepare('delete from auth_credentials').run()
  const c = await newCode(h)
  const res = await h.post('/api/auth/device/verify', pairBody(c, d), cookie, xff('198.51.100.22'))
  expect(res.status).toBe(401)
  expect(h.state.core.device(d.id)).toBeNull()
})
