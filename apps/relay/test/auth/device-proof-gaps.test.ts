import { loginProofCodeId, SESSION_PROOF_CODE_ID, signDeviceProof } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { afterEachReset, type Harness, makeHarness, newDevice, registerPasskey } from './helpers.ts'
import { softAuthenticator } from './soft-passkey.ts'

afterEach(afterEachReset)

type Auth = ReturnType<typeof softAuthenticator>
type Dev = Awaited<ReturnType<typeof newDevice>>
const cookieFrom = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] as string
async function signInWithoutProof(h: Harness, passkey: Auth, d: Dev) {
  const o = await h.post('/api/auth/login/options', {})
  const { challenge } = (await o.json()) as { challenge: string }
  return h.post('/api/auth/login/verify', { response: passkey.assert(challenge), device_id: d.id })
}

const probe = async (h: Harness, cookie: string) =>
  (await h.app.request('/probe/session', { headers: { Cookie: cookie } })).status

describe('an open browser proves its key in place', () => {
  async function liveWorld() {
    const h = await makeHarness()
    const passkey = softAuthenticator()
    await registerPasskey(h, passkey)
    const desktop = await newDevice()
    h.state.core.upsertDevice({
      id: desktop.id as never,
      name: 'Desktop browser',
      pubkeyJwk: desktop.jwk,
      credentialId: passkey.credId,
      binding: 'b',
      codeId: 'c',
    })
    h.state.core.setPinned(desktop.id, true)
    const owner = cookieFrom(await signInWithoutProof(h, passkey, desktop)) // an old tab, never proved
    const thief = cookieFrom(await signInWithoutProof(h, passkey, desktop))
    return { h, passkey, desktop, owner, thief }
  }
  const options = async (h: Harness, cookie: string) =>
    ((await (await h.post('/api/auth/device/prove/options', {}, cookie)).json()) as { challenge: string }).challenge
  const sigFor = (d: Dev, nonce: string, codeId = SESSION_PROOF_CODE_ID) =>
    signDeviceProof(d.key.privateKey, { nonce, codeId, deviceId: d.id })

  it('the owner tab proves, the device becomes proven, the thief session ends and the owner keeps theirs', async () => {
    const { h, passkey, desktop, owner, thief } = await liveWorld()
    expect(h.state.core.device(desktop.id)?.loginProvenAt).toBeNull()
    const nonce = await options(h, owner)
    const res = await h.post('/api/auth/device/prove', { nonce, sig: await sigFor(desktop, nonce) }, owner)
    expect(res.status).toBe(200)
    expect(h.state.core.device(desktop.id)?.loginProvenAt).not.toBeNull()
    expect(await probe(h, owner)).toBe(200)
    expect(await probe(h, thief)).toBe(401)
    expect((await signInWithoutProof(h, passkey, desktop)).status).toBe(403)
  })

  it('ATTACK: the thief session cannot prove without the private key (own key, and garbage)', async () => {
    const { h, desktop, thief } = await liveWorld()
    const nonce = await options(h, thief)
    const own = await newDevice()
    const forged = await signDeviceProof(own.key.privateKey, {
      nonce,
      codeId: SESSION_PROOF_CODE_ID,
      deviceId: desktop.id,
    })
    expect((await h.post('/api/auth/device/prove', { nonce, sig: forged }, thief)).status).toBe(401)
    expect((await h.post('/api/auth/device/prove', { nonce, sig: 'x'.repeat(86) }, thief)).status).toBe(401)
    expect(h.state.core.device(desktop.id)?.loginProvenAt).toBeNull()
    expect(await probe(h, thief)).toBe(200) // refused, not signed out: nothing was proven
  })

  it('a challenge is single use, and belongs to the session that asked for it', async () => {
    const { h, desktop, owner, thief } = await liveWorld()
    const nonce = await options(h, owner)
    const sig = await sigFor(desktop, nonce)
    // another session replays the owner's challenge and signature
    expect((await h.post('/api/auth/device/prove', { nonce, sig }, thief)).status).toBe(401)
    expect((await h.post('/api/auth/device/prove', { nonce, sig }, owner)).status).toBe(200)
    // used once
    expect((await h.post('/api/auth/device/prove', { nonce, sig }, owner)).status).toBe(401)
  })

  it('a sign-in proof or an enrollment-style proof cannot stand in for a session proof', async () => {
    const { h, passkey, desktop, owner } = await liveWorld()
    const nonce = await options(h, owner)
    for (const codeId of [loginProofCodeId(passkey.credId), 'some-enroll-code-id']) {
      const sig = await sigFor(desktop, nonce, codeId)
      expect((await h.post('/api/auth/device/prove', { nonce, sig }, owner)).status).toBe(401)
    }
    expect(h.state.core.device(desktop.id)?.loginProvenAt).toBeNull()
  })

  it('ATTACK: a stranger hammering the prove routes is limited, and signs nobody out of login', async () => {
    const { h, passkey, desktop, owner } = await liveWorld()
    let limited = 0
    for (let i = 0; i < 400; i++)
      if ((await h.post('/api/auth/device/prove/options', {}, owner)).status === 429) limited++
    expect(limited).toBeGreaterThan(0) // the prove routes are still bounded
    expect((await signInWithoutProof(h, passkey, desktop)).status).toBe(200) // this device never proved, so the compat path answers; the point is it is not 429
  })

  it('ATTACK: an oversized body on each proof route is refused 413 and proves nothing (the 64 KiB cap covers them)', async () => {
    const { h, desktop, owner, thief } = await liveWorld()
    const nonce = await options(h, owner)
    const sig = await sigFor(desktop, nonce)
    const pad = 'x'.repeat(70 * 1024)
    // A valid proof with junk padded past the cap must not be acted on: the cap fires while the handler reads it.
    const res = await h.post('/api/auth/device/prove', { nonce, sig, pad }, owner)
    expect(res.status).toBe(413)
    // The options route never reads its body, so a streamed overrun costs nothing; a declared length over the cap is
    // still refused up front, before anything is read.
    const declared = await h.post('/api/auth/device/prove/options', {}, owner, {
      'Content-Length': String(1024 * 1024),
    })
    expect(declared.status).toBe(413)
    expect(await probe(h, thief)).toBe(200) // the oversized proof was not accepted, so the thief session is not ended
    // the same challenge still works with a normal body (it was not burned by the refused one)
    expect((await h.post('/api/auth/device/prove', { nonce, sig }, owner)).status).toBe(200)
    expect(await probe(h, thief)).toBe(401)
  })
})
