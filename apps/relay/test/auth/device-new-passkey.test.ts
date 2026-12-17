import {
  bindingMac,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  newEnrollCode,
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

async function setup() {
  const h = await makeHarness()
  const d = await newDevice()
  h.state.core.upsertDevice({
    id: d.id as never,
    name: 'Laptop',
    pubkeyJwk: d.jwk,
    credentialId: 'cred-old',
    binding: 'b',
    codeId: 'c0',
  })
  h.state.core.setPinned(d.id, true)
  const c = await newCode(h)
  const passkey = softAuthenticator()
  const o = await h.post('/api/auth/enroll/options', { code_auth: c.codeAuth }, undefined, xff('198.51.100.1'))
  const { challenge } = (await o.json()) as { challenge: string }
  const reg = await h.post(
    '/api/auth/enroll/verify',
    { code_auth: c.codeAuth, response: passkey.register(challenge) },
    undefined,
    xff('198.51.100.1'),
  )
  expect(reg.status).toBe(200)
  const body = {
    device: { id: d.id, name: 'Laptop', pubkey_jwk: d.jwk },
    binding: bindingMac(deriveEnrollBind(c.code), d.id, d.jwk),
    code_auth: c.codeAuth,
  }
  return { h, d, c, cookie: cookieOf(reg), body }
}

it('a pinned browser whose old passkey is gone re-pairs with a new passkey by proving its device key', async () => {
  const { h, d, c, cookie, body } = await setup()
  const ask = await h.post('/api/auth/device/verify', body, cookie, xff('198.51.100.2'))
  const j = (await ask.json()) as { error?: string; challenge?: string }
  expect(j.error).toBe('device_proof_required')
  const sig = await signDeviceProof(d.key.privateKey, {
    nonce: j.challenge as string,
    codeId: c.codeId,
    deviceId: d.id,
  })
  const done = await h.post(
    '/api/auth/device/verify',
    { ...body, proof: { nonce: j.challenge, sig } },
    cookie,
    xff('198.51.100.3'),
  )
  expect(done.status).toBe(202)
})

it('a caller without the device private key cannot take over a pinned device under a new passkey', async () => {
  const { h, c, cookie, body } = await setup()
  const ask = await h.post('/api/auth/device/verify', body, cookie, xff('198.51.100.2'))
  const j = (await ask.json()) as { challenge: string }
  const other = await newDevice()
  const sig = await signDeviceProof(other.key.privateKey, { nonce: j.challenge, codeId: c.codeId, deviceId: other.id })
  const bad = await h.post(
    '/api/auth/device/verify',
    { ...body, proof: { nonce: j.challenge, sig } },
    cookie,
    xff('198.51.100.3'),
  )
  expect(bad.status).toBe(409)
  expect(((await bad.json()) as { error: string }).error).toBe('device_proof_required')
  expect(h.state.core.device(body.device.id as string)?.credentialId).toBe('cred-old')
})
