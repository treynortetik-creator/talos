// #1986: an N answers one pairing request, not the device, and a sign-in under way must not outlive the passkey it uses.
import {
  bindingMac,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  loginProofCodeId,
  newEnrollCode,
  newUlid,
  signDeviceProof,
} from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { afterEachReset, type Harness, makeHarness, newDevice, registerPasskey } from './helpers.ts'
import { softAuthenticator } from './soft-passkey.ts'

afterEach(afterEachReset)

type Dev = Awaited<ReturnType<typeof newDevice>>
type Passkey = ReturnType<typeof softAuthenticator>
let ip = 0
const xff = () => {
  ip = (ip % 250) + 1
  return { 'X-Forwarded-For': `198.51.100.${ip}`, 'X-Real-IP': `198.51.100.${ip}` }
}
const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] as string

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

const answer = (h: Harness, d: Dev, ok: boolean) =>
  h.fake.bus.injectBridgeFrame({
    v: 1,
    type: 'device.pinned',
    id: newUlid(),
    ts: new Date(h.fake.clock.now()).toISOString(),
    device_id: d.id,
    ok,
    ...(ok ? {} : { reason: 'declined' }),
  })

/** Asks to pair with a new code, proving the device key when the relay knows the device already. */
async function pair(h: Harness, d: Dev, cookie: string) {
  const c = await newCode(h)
  const body = {
    device: { id: d.id, name: 'Device', pubkey_jwk: d.jwk },
    binding: bindingMac(deriveEnrollBind(c.code), d.id, d.jwk),
    code_auth: c.codeAuth,
  }
  let res = await h.post('/api/auth/device/verify', body, cookie, xff())
  if (res.status === 409) {
    const { challenge: nonce } = (await res.json()) as { challenge: string }
    const sig = await signDeviceProof(d.key.privateKey, { nonce, codeId: c.codeId, deviceId: d.id })
    res = await h.post('/api/auth/device/verify', { ...body, proof: { nonce, sig } }, cookie, xff())
  }
  expect(res.status).toBe(202)
}

async function login(h: Harness, pk: Passkey, d?: Dev) {
  const o = await h.post('/api/auth/login/options', {}, undefined, xff())
  const { challenge } = (await o.json()) as { challenge: string }
  const proof = d && {
    device_id: d.id,
    device_proof: {
      nonce: challenge,
      sig: await signDeviceProof(d.key.privateKey, {
        nonce: challenge,
        codeId: loginProofCodeId(pk.credId),
        deviceId: d.id,
      }),
    },
  }
  return h.post('/api/auth/login/verify', { response: pk.assert(challenge), ...proof }, undefined, xff())
}

const me = async (h: Harness, cookie: string) => {
  const res = await h.app.request('/api/me', { headers: { Cookie: cookie } })
  return res.status === 200 ? ((await res.json()) as { device_pinned: boolean }) : null
}

/** A laptop pinned under a synced passkey, and a phone signed in with the same passkey but not paired. */
async function shared() {
  const h = await makeHarness()
  const pk = softAuthenticator()
  await registerPasskey(h, pk)
  const laptop = await newDevice()
  const phone = await newDevice()
  const laptopCookie = cookieOf(await login(h, pk))
  await pair(h, laptop, laptopCookie)
  await answer(h, laptop, true)
  const phoneCookie = cookieOf(await login(h, pk))
  return { h, pk, laptop, phone, laptopCookie, phoneCookie }
}

/** The laptop pairs again under a passkey of its own. */
async function repairLaptop({ h, laptop }: Awaited<ReturnType<typeof shared>>) {
  const own = softAuthenticator()
  const c = await newCode(h)
  const o = await h.post('/api/auth/enroll/options', { code_auth: c.codeAuth }, undefined, xff())
  const { challenge } = (await o.json()) as { challenge: string }
  const reg = await h.post(
    '/api/auth/enroll/verify',
    { code_auth: c.codeAuth, response: own.register(challenge) },
    undefined,
    xff(),
  )
  expect(reg.status).toBe(200)
  await pair(h, laptop, cookieOf(reg))
}

describe('an N answers one request, not the device', () => {
  it('a phone declined on one code and accepted on the next signs in as a pinned device', async () => {
    const { h, pk, phone, phoneCookie } = await shared()
    await pair(h, phone, phoneCookie)
    await pair(h, phone, phoneCookie)
    await answer(h, phone, false)
    await answer(h, phone, true)
    const res = await login(h, pk, phone)
    expect(res.status).toBe(200)
    expect((await me(h, cookieOf(res)))?.device_pinned).toBe(true)
  })

  it('revoking the laptop then keeps the passkey and the session of that phone', async () => {
    const { h, pk, laptop, phone, phoneCookie } = await shared()
    await pair(h, phone, phoneCookie)
    await pair(h, phone, phoneCookie)
    await answer(h, phone, false)
    await answer(h, phone, true)
    const res = await h.bridgePost(`/bridge/devices/${laptop.id}/revoke`, {})
    expect(await res.json()).toEqual({ ok: true, shared_passkey: true })
    expect(h.state.core.credential(pk.credId)).not.toBeNull()
    expect((await me(h, phoneCookie))?.device_pinned).toBe(true)
  })

  it.each([
    ['declined', [false], false],
    ['declined twice', [false, false], false],
    ['not answered yet', [], true],
    ['accepted', [true], true],
    ['declined, then accepted', [false, true], true],
    ['accepted, then declined (once paired)', [true, false], true],
    ['declined between two acceptances', [true, false, true], true],
  ])('a phone %s: the laptop re-pairs under its own passkey', async (_name, answers, keeps) => {
    const s = await shared()
    await pair(s.h, s.phone, s.phoneCookie)
    for (const ok of answers) await answer(s.h, s.phone, ok)
    await repairLaptop(s)
    expect(s.h.state.core.credential(s.pk.credId) !== null).toBe(keeps)
    expect((await me(s.h, s.phoneCookie)) !== null).toBe(keeps)
    expect((await login(s.h, s.pk, s.phone)).status).toBe(keeps ? 200 : 401)
  })

  it('a declined phone that asks again counts as waiting again', async () => {
    const s = await shared()
    await pair(s.h, s.phone, s.phoneCookie)
    await answer(s.h, s.phone, false)
    await pair(s.h, s.phone, s.phoneCookie)
    await repairLaptop(s)
    expect(s.h.state.core.credential(s.pk.credId)).not.toBeNull()
    expect(await me(s.h, s.phoneCookie)).not.toBeNull()
    // the last N then takes the passkey, which nothing else uses any more
    await answer(s.h, s.phone, false)
    expect(s.h.state.core.credential(s.pk.credId)).toBeNull()
    expect(await me(s.h, s.phoneCookie)).toBeNull()
  })
})

describe('a sign-in under way while the passkey or the device changes', () => {
  type Ctx = Awaited<ReturnType<typeof shared>>
  const moveLaptop = ({ h, laptop }: Ctx) => {
    h.state.core.addCredential({
      credentialId: 'cred-new',
      publicKey: new Uint8Array([1]),
      counter: 0,
      deviceName: 'n',
    })
    h.state.core.upsertDevice({
      id: laptop.id,
      name: 'Laptop',
      pubkeyJwk: laptop.jwk,
      credentialId: 'cred-new',
      binding: 'b',
      codeId: 'c-new',
    })
  }
  const revokeLaptop = ({ h, laptop }: Ctx) => {
    h.state.core.revokeDevice(laptop.id)
  }
  /** Runs `change` while the passkey's own signature is being checked. */
  const duringPasskey = ({ h }: Ctx, change: () => void) => {
    const core = h.state.core
    const original = core.consumeChallenge.bind(core)
    core.consumeChallenge = (...args: Parameters<typeof original>) => {
      const ok = original(...args)
      if (args[0] === 'login') change()
      return ok
    }
  }
  /** Runs `change` while the device proof is being checked: the first read of the device comes right before that await. */
  const duringProof = ({ h, laptop }: Ctx, change: () => void) => {
    const core = h.state.core
    const original = core.device.bind(core)
    let done = false
    core.device = (id: string) => {
      const d = original(id)
      if (!done && id === laptop.id) {
        done = true
        queueMicrotask(change)
      }
      return d
    }
  }
  const sessions = (h: Harness) => h.state.core.db.prepare('select count(*) from auth_sessions').pluck().get() as number

  it.each([
    ['re-pair, while the passkey is checked, no device named', duringPasskey, moveLaptop, false],
    ['re-pair, while the passkey is checked', duringPasskey, moveLaptop, true],
    ['re-pair, while the device proof is checked', duringProof, moveLaptop, true],
    ['revoke, while the passkey is checked', duringPasskey, revokeLaptop, true],
    ['revoke, while the device proof is checked', duringProof, revokeLaptop, true],
  ])('%s: the deleted passkey gets no session', async (_name, during, change, named) => {
    const s = await shared()
    during(s, () => change(s))
    const res = await login(s.h, s.pk, named ? s.laptop : undefined)
    expect(s.h.state.core.credential(s.pk.credId)).toBeNull()
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(sessions(s.h)).toBe(0)
  })

  it.each([
    ['re-paired', moveLaptop],
    ['revoked', revokeLaptop],
  ])(
    'a device %s while its proof is checked is not attached, even when the passkey lives on',
    async (_name, change) => {
      const s = await shared()
      await pair(s.h, s.phone, s.phoneCookie)
      await answer(s.h, s.phone, true)
      duringProof(s, () => change(s))
      const res = await login(s.h, s.pk, s.laptop)
      expect(s.h.state.core.credential(s.pk.credId)).not.toBeNull()
      expect(res.status).toBe(401)
      expect(res.headers.get('set-cookie')).toBeNull()
    },
  )
})

describe('a device revoked while it pairs again (#2213)', () => {
  type Ctx = Awaited<ReturnType<typeof shared>>
  const enrolled = (h: Harness, d: Dev) =>
    h.fake.bus.toBridgeLog.filter(
      (s) => s.frame.type === 'device.enrolled' && (s.frame as { device?: { id: string } }).device?.id === d.id,
    ).length

  /** Pairs `d` again on `cookie`; the owner revokes it while the relay is checking the signature of its proof. */
  async function revokedWhilePairing(h: Harness, d: Dev, cookie: string, c: Awaited<ReturnType<typeof newCode>>) {
    const send = async (dev: Dev) => {
      const body = {
        device: { id: dev.id, name: 'Device', pubkey_jwk: dev.jwk },
        binding: bindingMac(deriveEnrollBind(c.code), dev.id, dev.jwk),
        code_auth: c.codeAuth,
      }
      return { body, res: await h.post('/api/auth/device/verify', body, cookie, xff()) }
    }
    const ask = await send(d)
    expect(ask.res.status).toBe(409)
    const { challenge: nonce } = (await ask.res.json()) as { challenge: string }
    const sig = await signDeviceProof(d.key.privateKey, { nonce, codeId: c.codeId, deviceId: d.id })
    const core = h.state.core
    const original = core.consumeChallenge.bind(core)
    let revoked = false
    core.consumeChallenge = (...args: Parameters<typeof original>) => {
      const ok = original(...args)
      if (args[0] === 'device' && ok) revoked = core.revokeDevice(d.id)
      return ok
    }
    const res = await h.post('/api/auth/device/verify', { ...ask.body, proof: { nonce, sig } }, cookie, xff())
    core.consumeChallenge = original
    expect(revoked).toBe(true)
    return { res, retry: async (dev: Dev) => (await send(dev)).res }
  }

  /** A fresh passkey registered with a new code, as the enroll screen does before it pairs the device. */
  async function ownPasskey({ h }: Ctx) {
    const pk = softAuthenticator()
    const c = await newCode(h)
    const o = await h.post('/api/auth/enroll/options', { code_auth: c.codeAuth }, undefined, xff())
    const { challenge } = (await o.json()) as { challenge: string }
    const reg = await h.post(
      '/api/auth/enroll/verify',
      { code_auth: c.codeAuth, response: pk.register(challenge) },
      undefined,
      xff(),
    )
    expect(reg.status).toBe(200)
    return { pk, c, cookie: cookieOf(reg) }
  }

  it('is refused, the Mac is not asked, and the new passkey and its session go', async () => {
    const s = await shared()
    const own = await ownPasskey(s)
    const before = enrolled(s.h, s.laptop)
    const { res, retry } = await revokedWhilePairing(s.h, s.laptop, own.cookie, own.c)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'device_revoked' })
    expect(enrolled(s.h, s.laptop)).toBe(before)
    expect(s.h.state.core.device(s.laptop.id)).toMatchObject({
      revoked: true,
      pinned: false,
      credentialId: s.pk.credId,
    })
    expect(s.h.state.core.credential(own.pk.credId)).toBeNull()
    expect(await me(s.h, own.cookie)).toBeNull()
    expect((await login(s.h, own.pk)).status).toBe(401)
    // the app's own retry with a new key gets nothing either: this link is spent
    expect((await retry(await newDevice())).status).toBe(401)
  })

  it('closes the live socket of the session that ended', async () => {
    const s = await shared()
    const own = await ownPasskey(s)
    const before = s.h.fake.bus.revalidations
    await revokedWhilePairing(s.h, s.laptop, own.cookie, own.c)
    expect(s.h.fake.bus.revalidations).toBeGreaterThan(before)
  })

  it('keeps a passkey that another paired device uses, with its sessions', async () => {
    const s = await shared()
    await pair(s.h, s.phone, s.phoneCookie)
    await answer(s.h, s.phone, true)
    // a session of the shared passkey that is not attached to the laptop, so the revoke itself does not end it
    const cookie = cookieOf(await login(s.h, s.pk))
    const before = enrolled(s.h, s.laptop)
    const { res } = await revokedWhilePairing(s.h, s.laptop, cookie, await newCode(s.h))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'device_revoked' })
    expect(enrolled(s.h, s.laptop)).toBe(before)
    expect(s.h.state.core.credential(s.pk.credId)).not.toBeNull()
    expect((await me(s.h, s.phoneCookie))?.device_pinned).toBe(true)
  })

  it('a setup-code session (no passkey) is refused too', async () => {
    const s = await shared()
    const c = await newCode(s.h)
    const minted = await s.h.post('/api/auth/enroll/session', { code_auth: c.codeAuth }, undefined, xff())
    expect(minted.status).toBeLessThan(300)
    const before = enrolled(s.h, s.laptop)
    const { res } = await revokedWhilePairing(s.h, s.laptop, cookieOf(minted), c)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'device_revoked' })
    expect(enrolled(s.h, s.laptop)).toBe(before)
    expect(s.h.state.core.device(s.laptop.id)?.revoked).toBe(true)
  })
})
