// R1-3: a setup code that is burned or expires while the passkey verification is awaited must not be accepted.
import {
  bindingMac,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  newEnrollCode,
  signDeviceProof,
} from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { afterEachReset, type Harness, makeHarness, newDevice } from './helpers.ts'
import { softAuthenticator } from './soft-passkey.ts'

afterEach(afterEachReset)

const XFF = { 'X-Forwarded-For': '203.0.113.7' }

async function freshCode(h: Harness) {
  const codeAuth = deriveEnrollAuth(newEnrollCode())
  const hash = enrollAuthHash(codeAuth)
  const r = await h.bridgePost('/bridge/enroll', {
    code_id: enrollCodeId(hash),
    code_auth_hash: hash,
    expires_at: new Date(h.fake.clock.now() + 600_000).toISOString(),
  })
  expect(r.status).toBe(200)
  return { codeAuth, codeId: enrollCodeId(hash) }
}

/** Runs `during` inside the verify await (the challenge check is called from inside verifyRegistrationResponse). */
async function verifyWith(h: Harness, during: (codeId: string) => void) {
  const { codeAuth, codeId } = await freshCode(h)
  const passkey = softAuthenticator()
  const opts = await h.post('/api/auth/enroll/options', { code_auth: codeAuth }, undefined, XFF)
  const { challenge } = (await opts.json()) as { challenge: string }
  const core = h.state.core
  const original = core.consumeChallenge.bind(core)
  core.consumeChallenge = (...args: Parameters<typeof original>) => {
    const ok = original(...args)
    during(codeId)
    return ok
  }
  try {
    return await h.post(
      '/api/auth/enroll/verify',
      { code_auth: codeAuth, response: passkey.register(challenge) },
      undefined,
      XFF,
    )
  } finally {
    core.consumeChallenge = original
  }
}

const credentialCount = (h: Harness) =>
  (h.fake.db.prepare('select count(*) as n from auth_credentials').get() as { n: number }).n

describe('passkey claim re-checks the code after the verify await (R1-3)', () => {
  it('refuses a code burned during verification and stores no credential', async () => {
    const h = await makeHarness()
    const res = await verifyWith(h, (codeId) => {
      h.fake.db.prepare('update auth_enroll_codes set burned_at = ? where code_id = ?').run(h.fake.clock.now(), codeId)
    })
    expect(res.status).toBe(410)
    expect(await res.json()).toEqual({ error: 'code_invalid' })
    expect(credentialCount(h)).toBe(0)
  })

  it('refuses a code that expires during verification and stores no credential', async () => {
    const h = await makeHarness()
    const res = await verifyWith(h, () => {
      h.fake.clock.set(h.fake.clock.now() + 601_000)
    })
    expect(res.status).toBe(410)
    expect(await res.json()).toEqual({ error: 'code_invalid' })
    expect(credentialCount(h)).toBe(0)
  })

  it('refuses a code a device pairing took (used) during verification and stores no credential', async () => {
    const h = await makeHarness()
    const res = await verifyWith(h, (codeId) => {
      expect(h.state.core.claimCode(codeId)).toBe(true)
    })
    expect(res.status).toBe(410)
    expect(await res.json()).toEqual({ error: 'code_invalid' })
    expect(credentialCount(h)).toBe(0)
  })

  it('still accepts a code that stays valid', async () => {
    const h = await makeHarness()
    const res = await verifyWith(h, () => {})
    expect(res.status).toBe(200)
    expect(credentialCount(h)).toBe(1)
  })
})

describe('device/verify re-checks its claimed code after the awaits (the R1-3 race on the device route)', () => {
  async function pinnedDeviceAsk(h: Harness) {
    const code = newEnrollCode()
    const codeAuth = deriveEnrollAuth(code)
    const hash = enrollAuthHash(codeAuth)
    const r = await h.bridgePost('/bridge/enroll', {
      code_id: enrollCodeId(hash),
      code_auth_hash: hash,
      expires_at: new Date(h.fake.clock.now() + 600_000).toISOString(),
    })
    expect(r.status).toBe(200)
    const d = await newDevice()
    h.state.core.upsertDevice({
      id: d.id as never,
      name: 'Owner phone',
      pubkeyJwk: d.jwk,
      credentialId: 'cred-owner',
      binding: 'old',
      codeId: 'c0',
    })
    h.state.core.setPinned(d.id, true)
    const owner = h.login('cred-owner')
    const body = {
      device: { id: d.id, name: 'Owner phone', pubkey_jwk: d.jwk },
      binding: bindingMac(deriveEnrollBind(code), d.id, d.jwk),
      code_auth: codeAuth,
    }
    const ask = await h.post('/api/auth/device/verify', body, owner)
    expect(ask.status).toBe(409)
    const { challenge } = (await ask.json()) as { challenge: string }
    const sig = await signDeviceProof(d.key.privateKey, {
      nonce: challenge,
      codeId: enrollCodeId(hash),
      deviceId: d.id,
    })
    return { owner, d, codeId: enrollCodeId(hash), body: { ...body, proof: { nonce: challenge, sig } } }
  }

  /** Runs `during` inside the proof check (the device challenge is taken right before verifyDeviceProof is awaited). */
  async function proveWith(h: Harness, during: (codeId: string) => void) {
    const a = await pinnedDeviceAsk(h)
    const core = h.state.core
    const original = core.consumeChallenge.bind(core)
    core.consumeChallenge = (...args: Parameters<typeof original>) => {
      const ok = original(...args)
      if (args[0] === 'device') during(a.codeId)
      return ok
    }
    try {
      return { ...a, res: await h.post('/api/auth/device/verify', a.body, a.owner) }
    } finally {
      core.consumeChallenge = original
    }
  }
  const enrolledFrames = (h: Harness) => h.fake.bus.toBridgeLog.filter((s) => s.frame.type === 'device.enrolled')

  it('refuses a code burned during the proof check: 410 code_invalid, the device is not rewritten', async () => {
    const h = await makeHarness()
    const { res, d } = await proveWith(h, (codeId) => {
      h.fake.db.prepare('update auth_enroll_codes set burned_at = ? where code_id = ?').run(h.fake.clock.now(), codeId)
    })
    expect(res.status).toBe(410)
    expect(await res.json()).toEqual({ error: 'code_invalid' })
    expect(h.state.core.device(d.id)).toMatchObject({ binding: 'old', codeId: 'c0' })
    expect(enrolledFrames(h)).toHaveLength(0)
  })

  it('refuses a code that expires during the proof check', async () => {
    const h = await makeHarness()
    const { res, d } = await proveWith(h, () => {
      h.fake.clock.set(h.fake.clock.now() + 601_000)
    })
    expect(res.status).toBe(410)
    expect(await res.json()).toEqual({ error: 'code_invalid' })
    expect(h.state.core.device(d.id)).toMatchObject({ binding: 'old', codeId: 'c0' })
    expect(enrolledFrames(h)).toHaveLength(0)
  })

  it('still accepts the proof when the code stays valid', async () => {
    const h = await makeHarness()
    const { res } = await proveWith(h, () => {})
    expect(res.status).toBe(202)
    expect(enrolledFrames(h)).toHaveLength(1)
  })
})
