import { bindingMac, deriveEnrollBind, enrollAuthHash, enrollCodeId, signDeviceProof } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { afterEachReset, makeHarness, newCode, newDevice } from './helpers.ts'

afterEach(afterEachReset)

describe('POST /bridge/enroll', () => {
  it('refuses a code_id that does not match the hash, a past expiry and a TTL above 10 minutes', async () => {
    const h = await makeHarness()
    const hash = 'a'.repeat(64)
    const exp = (ms: number) => new Date(h.fake.clock.now() + ms).toISOString()
    expect(
      (await h.bridgePost('/bridge/enroll', { code_id: 'b'.repeat(16), code_auth_hash: hash, expires_at: exp(60_000) }))
        .status,
    ).toBe(409)
    expect(
      (
        await h.bridgePost('/bridge/enroll', {
          code_id: enrollCodeId(hash),
          code_auth_hash: hash,
          expires_at: exp(-1000),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await h.bridgePost('/bridge/enroll', {
          code_id: enrollCodeId(hash),
          code_auth_hash: hash,
          expires_at: exp(3600_000),
        })
      ).status,
    ).toBe(400)
    expect((await h.bridgePost('/bridge/enroll', { nope: true })).status).toBe(400)
  })

  it('needs a valid bridge signature', async () => {
    const h = await makeHarness()
    const res = await h.app.request('/bridge/enroll', { method: 'POST', body: '{}' })
    expect(res.status).toBe(401)
  })
})

describe('POST /api/auth/device/verify (half 2)', () => {
  async function setup() {
    const h = await makeHarness()
    const c = await newCode(h)
    const cookie = h.login()
    const d = await newDevice()
    const binding = bindingMac(deriveEnrollBind(c.code), d.id, d.jwk)
    const body = {
      device: { id: d.id, name: 'iPhone (Home Screen)', pubkey_jwk: d.jwk },
      binding,
      code_auth: c.codeAuth,
    }
    return { h, c, cookie, d, body }
  }

  it('refuses a device id already pinned under another credential, and never unpins a pinned one', async () => {
    const { h, body, d } = await setup()
    h.state.core.upsertDevice({
      id: d.id as never,
      name: 'Owner phone',
      pubkeyJwk: d.jwk,
      credentialId: 'cred-owner',
      binding: 'b',
      codeId: 'c0',
    })
    h.state.core.setPinned(d.id, true)
    // another credential's session, holding a live code
    const res = await h.post('/api/auth/device/verify', body, h.login('cred-other'))
    expect(res.status).toBe(409)
    expect(h.state.core.device(d.id)).toMatchObject({ pinned: true, credentialId: 'cred-owner' })
    // the same credential re-verifying keeps the pin too
    const c2 = await newCode(h)
    const again = { ...body, code_auth: c2.codeAuth, binding: bindingMac(deriveEnrollBind(c2.code), d.id, d.jwk) }
    // ...but only with proof that it holds the device's private key (WP-N0 review F1): 409 + a nonce, sign it, send again
    const owner = h.login('cred-owner')
    const ask = await h.post('/api/auth/device/verify', again, owner)
    expect(ask.status).toBe(409)
    const { error, challenge } = (await ask.json()) as { error: string; challenge: string }
    expect(error).toBe('device_proof_required')
    expect(h.state.core.findCode(again.code_auth)).not.toBeNull() // asking for proof does not burn the code
    const sig = await signDeviceProof(d.key.privateKey, {
      nonce: challenge,
      codeId: enrollCodeId(enrollAuthHash(c2.codeAuth)),
      deviceId: d.id,
    })
    expect(
      (await h.post('/api/auth/device/verify', { ...again, proof: { nonce: challenge, sig } }, owner)).status,
    ).toBe(202)
    expect(h.state.core.device(d.id)?.pinned).toBe(true)
    // the nonce is single use
    const c3 = await newCode(h)
    const third = { ...body, code_auth: c3.codeAuth, binding: bindingMac(deriveEnrollBind(c3.code), d.id, d.jwk) }
    expect(
      (await h.post('/api/auth/device/verify', { ...third, proof: { nonce: challenge, sig } }, owner)).status,
    ).toBe(409)
  })

  it('a device id that is not the hash of its key is 400', async () => {
    const { h, cookie, body } = await setup()
    const other = await newDevice()
    const bad = { ...body, device: { ...body.device, id: other.id } }
    expect((await h.post('/api/auth/device/verify', bad, cookie)).status).toBe(400)
  })

  it('a revoked device cannot be re-enrolled with the same key', async () => {
    const { h, cookie, body, d } = await setup()
    await h.post('/api/auth/device/verify', body, cookie)
    h.state.core.revokeDevice(d.id)
    const c2 = await newCode(h)
    // revoking the only device dropped the passkey and its sessions; sign in again
    expect((await h.post('/api/auth/device/verify', { ...body, code_auth: c2.codeAuth }, cookie)).status).toBe(401)
    expect((await h.post('/api/auth/device/verify', { ...body, code_auth: c2.codeAuth }, h.login())).status).toBe(409)
  })
})
