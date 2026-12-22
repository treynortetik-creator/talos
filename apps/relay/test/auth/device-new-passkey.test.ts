import { createHash } from 'node:crypto'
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
const sha = (t: string) => createHash('sha256').update(t).digest('hex')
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
  h.state.core.addCredential({
    credentialId: 'cred-old',
    publicKey: new Uint8Array([1, 2, 3]),
    counter: 0,
    deviceName: 'old',
  })
  const oldSession = h.state.core.createSession('cred-old', null)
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
  return { h, d, c, cookie: cookieOf(reg), body, oldSession }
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
  const { h, d, c, cookie, body } = await setup()
  const ask = await h.post('/api/auth/device/verify', body, cookie, xff('198.51.100.2'))
  const j = (await ask.json()) as { challenge: string }
  const other = await newDevice()
  // The other key signs over the victim's device id: it reaches the signature check, not just the id check.
  const sig = await signDeviceProof(other.key.privateKey, { nonce: j.challenge, codeId: c.codeId, deviceId: d.id })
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

it('a re-pair under a new passkey drops the old passkey and its sessions', async () => {
  const { h, d, c, cookie, body, oldSession } = await setup()
  expect(h.state.core.credential('cred-old')).not.toBeNull()
  const ask = await h.post('/api/auth/device/verify', body, cookie, xff('198.51.100.2'))
  const j = (await ask.json()) as { challenge: string }
  const sig = await signDeviceProof(d.key.privateKey, { nonce: j.challenge, codeId: c.codeId, deviceId: d.id })
  const done = await h.post(
    '/api/auth/device/verify',
    { ...body, proof: { nonce: j.challenge, sig } },
    cookie,
    xff('198.51.100.3'),
  )
  expect(done.status).toBe(202)
  expect(h.state.core.credential('cred-old')).toBeNull()
  expect(h.state.core.sessionExists(sha(oldSession))).toBe(false)
  // the new passkey and the session that re-paired stay live
  expect(h.state.core.device(d.id)?.credentialId).not.toBe('cred-old')
  const again = await h.post('/api/auth/device/verify', body, cookie, xff('198.51.100.4'))
  expect(again.status).not.toBe(401)
})

it('a replayed proof is refused', async () => {
  const { h, d, c, cookie, body } = await setup()
  const ask = await h.post('/api/auth/device/verify', body, cookie, xff('198.51.100.2'))
  const j = (await ask.json()) as { challenge: string }
  const sig = await signDeviceProof(d.key.privateKey, { nonce: j.challenge, codeId: c.codeId, deviceId: d.id })
  const proof = { nonce: j.challenge, sig }
  expect((await h.post('/api/auth/device/verify', { ...body, proof }, cookie, xff('198.51.100.3'))).status).toBe(202)
  const replay = await h.post('/api/auth/device/verify', { ...body, proof }, cookie, xff('198.51.100.5'))
  expect([409, 410]).toContain(replay.status)
})

it('the old passkey stays when another once-pinned device uses it', async () => {
  const { h, d, c, cookie, body } = await setup()
  const mate = await newDevice()
  h.state.core.upsertDevice({
    id: mate.id as never,
    name: 'Mate',
    pubkeyJwk: mate.jwk,
    credentialId: 'cred-old',
    binding: 'b',
    codeId: 'c1',
  })
  h.state.core.setPinned(mate.id, true)
  h.state.core.setPinned(mate.id, false) // ever_pinned stays 1
  const ask = await h.post('/api/auth/device/verify', body, cookie, xff('198.51.100.2'))
  const j = (await ask.json()) as { challenge: string }
  const sig = await signDeviceProof(d.key.privateKey, { nonce: j.challenge, codeId: c.codeId, deviceId: d.id })
  const done = await h.post(
    '/api/auth/device/verify',
    { ...body, proof: { nonce: j.challenge, sig } },
    cookie,
    xff('198.51.100.3'),
  )
  expect(done.status).toBe(202)
  expect(h.state.core.credential('cred-old')).not.toBeNull()
})

it('revoking a pinned device keeps a passkey a once-paired device still uses', async () => {
  const { h, d } = await setup()
  const mate = await newDevice()
  h.state.core.upsertDevice({
    id: mate.id as never,
    name: 'Mate',
    pubkeyJwk: mate.jwk,
    credentialId: 'cred-old',
    binding: 'b',
    codeId: 'c1',
  })
  h.state.core.setPinned(mate.id, true)
  h.state.core.setPinned(mate.id, false) // ever_pinned stays 1
  h.state.core.revokeDevice(d.id)
  expect(h.state.core.credential('cred-old')).not.toBeNull()
})

type Setup = Awaited<ReturnType<typeof setup>>

/** The whole re-pair: ask, sign the proof with the device key, send it. */
async function repair({ h, d, c, cookie, body }: Setup) {
  const ask = await h.post('/api/auth/device/verify', body, cookie, xff('198.51.100.2'))
  const { challenge } = (await ask.json()) as { challenge: string }
  const sig = await signDeviceProof(d.key.privateKey, { nonce: challenge, codeId: c.codeId, deviceId: d.id })
  const done = await h.post(
    '/api/auth/device/verify',
    { ...body, proof: { nonce: challenge, sig } },
    cookie,
    xff('198.51.100.3'),
  )
  expect(done.status).toBe(202)
}

/** Another device that signs in with the old passkey, not yet answered at the Mac. */
async function addMate({ h }: Setup) {
  const mate = await newDevice()
  h.state.core.upsertDevice({
    id: mate.id as never,
    name: 'Mate',
    pubkeyJwk: mate.jwk,
    credentialId: 'cred-old',
    binding: 'b',
    codeId: 'c1',
  })
  return mate
}

it('closes the live sockets of the sessions a re-pair ends', async () => {
  const s = await setup()
  const before = s.h.fake.bus.revalidations
  await repair(s)
  expect(s.h.state.core.sessionExists(sha(s.oldSession))).toBe(false)
  expect(s.h.fake.bus.revalidations).toBeGreaterThan(before)
})

it("ends this device's old-passkey sessions even when the passkey is shared", async () => {
  const s = await setup()
  const mate = await addMate(s)
  s.h.state.core.setPinned(mate.id, true)
  s.h.state.core.markLoginProven(s.d.id) // proved before, so the first-proof rule ends nothing here
  const mine = s.h.state.core.createSession('cred-old', s.d.id)
  const mates = s.h.state.core.createSession('cred-old', mate.id)
  const before = s.h.fake.bus.revalidations
  await repair(s)
  expect(s.h.state.core.sessionExists(sha(mine))).toBe(false)
  expect(s.h.state.core.sessionExists(sha(mates))).toBe(true)
  expect(s.h.state.core.credential('cred-old')).not.toBeNull()
  expect(s.h.fake.bus.revalidations).toBeGreaterThan(before)
})

it('revoking a device says the passkey is shared while a once-paired device uses it', async () => {
  const s = await setup()
  const mate = await addMate(s)
  s.h.state.core.setPinned(mate.id, true)
  s.h.state.core.setPinned(mate.id, false) // the Mac said N to a re-pair: ever_pinned stays 1
  const res = await s.h.bridgePost(`/bridge/devices/${s.d.id}/revoke`, {})
  expect(await res.json()).toEqual({ ok: true, shared_passkey: true })
  expect(s.h.state.core.credential('cred-old')).not.toBeNull()
})

it('a device still waiting for the Mac keeps the passkey and its session through a re-pair', async () => {
  const s = await setup()
  const waiting = await addMate(s)
  const its = s.h.state.core.createSession('cred-old', waiting.id)
  await repair(s)
  expect(s.h.state.core.credential('cred-old')).not.toBeNull()
  expect(s.h.state.core.sessionExists(sha(its))).toBe(true)
})

it('a declined device does not keep the old passkey alive through a later re-pair', async () => {
  const s = await setup()
  const stranger = await addMate(s)
  const its = s.h.state.core.createSession('cred-old', stranger.id)
  s.h.state.core.declineDevice(stranger.id) // the passkey stays: the pinned device still uses it
  expect(s.h.state.core.credential('cred-old')).not.toBeNull()
  await repair(s)
  expect(s.h.state.core.credential('cred-old')).toBeNull()
  expect(s.h.state.core.sessionExists(sha(its))).toBe(false)
})
