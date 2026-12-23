// Browser and Home Screen push subscriptions: one unreadable row degrades only itself, and a subscription belongs to the
// device that made it, so revoking or signing out that device ends its pushes. Real relay, real auth, real routes.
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
import { softAuthenticator } from '../auth/soft-passkey.ts'
import { type Owner, type RealRelay, startRealRelay } from '../review/real-relay.ts'

let r: RealRelay | null = null
afterEach(async () => {
  await r?.stop()
  r = null
})

const sub = (endpoint: string) => ({ endpoint, keys: { p256dh: 'a', auth: 'b' } })
const EP_A = 'https://fcm.googleapis.com/send/phone-a'
const EP_B = 'https://fcm.googleapis.com/send/phone-b'

async function subscribe(rel: RealRelay, o: Owner, endpoint: string) {
  const res = await rel.post('/api/push/subscribe', sub(endpoint), o)
  expect(res.status).toBe(204)
}
const endpoints = (rel: RealRelay) => rel.runtime.store.listSubs().map((s) => s.endpoint)
const stepupRevoke = async (rel: RealRelay, by: Owner, target: Owner) =>
  rel.post(
    `/api/devices/${target.device.deviceId}/revoke`,
    {}, // no passkey step-up since 2026-11-14
    by,
  )

describe('an unreadable web push row', () => {
  it('is skipped and reported while the good subscriptions still get the push', async () => {
    r = await startRealRelay()
    r.runtime.store.putSub(sub(EP_A))
    r.runtime.store.putSub(sub(EP_B))
    r.relay.services.db.prepare("update core_push_subs set sub = x'00' where endpoint = ?").run(EP_A)
    const bad: string[] = []
    expect(r.runtime.store.listSubs((e) => bad.push(e)).map((s) => s.endpoint)).toEqual([EP_B])
    expect(bad).toEqual([EP_A])
    const counts = await r.runtime.push.notifyCounted({ template: 'reply', thread_id: 'general' })
    expect(r.transport.sent.map((s) => s.endpoint)).toEqual([EP_B])
    // The unreadable row is a failed send, never "nobody to notify".
    expect(counts?.sent).toBe(2)
    expect(counts?.ok).toBe(1)
  })
})

describe('a web push subscription belongs to the device that made it', () => {
  it('revoking the device in the app ends its browser push and leaves the other phone alone', async () => {
    r = await startRealRelay()
    const a = await r.owner()
    const b = await r.owner()
    await subscribe(r, a, EP_A)
    await subscribe(r, b, EP_B)
    expect((await stepupRevoke(r, b, a)).status).toBe(204)
    expect(endpoints(r)).toEqual([EP_B])
    await r.runtime.push.notify({ template: 'reply', thread_id: 'general' })
    expect(r.transport.sent.map((s) => s.endpoint)).toEqual([EP_B])
  })

  it('revoking from the Mac CLI ends it too', async () => {
    r = await startRealRelay()
    const a = await r.owner()
    const b = await r.owner()
    await subscribe(r, a, EP_A)
    await subscribe(r, b, EP_B)
    expect((await r.bridgePost(`/bridge/devices/${a.device.deviceId}/revoke`, {})).status).toBe(200)
    expect(endpoints(r)).toEqual([EP_B])
  })

  it('a revoked device cannot get its subscription back by subscribing again', async () => {
    r = await startRealRelay()
    const a = await r.owner()
    const b = await r.owner()
    await subscribe(r, a, EP_A)
    expect((await stepupRevoke(r, b, a)).status).toBe(204)
    expect((await r.post('/api/push/subscribe', sub(EP_A), a)).status).toBe(401)
    expect(endpoints(r)).toEqual([])
  })

  it('signing out one device drops only its subscription', async () => {
    r = await startRealRelay()
    const a = await r.owner()
    const b = await r.owner()
    await subscribe(r, a, EP_A)
    await subscribe(r, b, EP_B)
    expect((await r.post('/api/auth/logout', {}, a)).status).toBe(204)
    expect(endpoints(r)).toEqual([EP_B])
  })

  it("subscribing the same endpoint from another device moves it, so the old device's revoke no longer ends it", async () => {
    r = await startRealRelay()
    const a = await r.owner()
    const b = await r.owner()
    const c = await r.owner()
    await subscribe(r, a, EP_A)
    await subscribe(r, b, EP_A)
    expect((await stepupRevoke(r, c, a)).status).toBe(204)
    expect(endpoints(r)).toEqual([EP_A])
    expect((await stepupRevoke(r, c, b)).status).toBe(204)
    expect(endpoints(r)).toEqual([])
  })

  it('a subscribe whose body is still arriving when its device is revoked stores nothing', async () => {
    r = await startRealRelay()
    const a = await r.owner()
    const b = await r.owner()
    const body = JSON.stringify(sub(EP_A))
    let finish: () => void = () => {}
    const held = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(body.slice(0, 10)))
        finish = () => {
          ctrl.enqueue(new TextEncoder().encode(body.slice(10)))
          ctrl.close()
        }
      },
    })
    const pending = fetch(`${r.httpBase}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        Origin: 'https://relay.example.com',
        'X-Talos-CSRF': '1',
        'content-type': 'application/json',
        Cookie: a.cookie,
      },
      body: held,
      duplex: 'half',
    } as RequestInit)
    // A round trip on another connection: by the time it answers, the server has seen the held request's headers and
    // run its session check, and is waiting on the body.
    expect((await fetch(`${r.httpBase}/api/push/apns`, { headers: { Cookie: a.cookie } })).status).toBe(200)
    expect((await stepupRevoke(r, b, a)).status).toBe(204)
    finish()
    expect((await pending).status).toBe(401)
    expect(endpoints(r)).toEqual([])
  })

  it('a subscription from before devices were recorded is not lost, and logout-all still clears it', async () => {
    r = await startRealRelay()
    const a = await r.owner()
    r.runtime.store.putSub(sub(EP_A)) // no device: what an older relay stored
    expect(endpoints(r)).toEqual([EP_A])
    expect((await r.post('/api/auth/logout-all', {}, a)).status).toBe(204)
    expect(endpoints(r)).toEqual([])
  })
})

describe('a web push subscription of a device that is not pinned', () => {
  it('gets no push after the Mac declined the device, and gets it again once pinned', async () => {
    r = await startRealRelay()
    const a = await r.owner()
    const b = await r.owner()
    await subscribe(r, a, EP_A)
    await subscribe(r, b, EP_B)
    r.auth.core.declineDevice(a.device.deviceId)
    expect(endpoints(r)).toEqual([EP_B])
    await r.runtime.push.notify({ template: 'reply', thread_id: 'general' })
    expect(r.transport.sent.map((s) => s.endpoint)).toEqual([EP_B])
    r.auth.core.setPinned(a.device.deviceId, true)
    expect(endpoints(r).sort()).toEqual([EP_A, EP_B])
  })
})

describe('a device that pairs again', () => {
  const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] as string

  async function newCode(rel: RealRelay) {
    const code = newEnrollCode()
    const codeAuth = deriveEnrollAuth(code)
    const hash = enrollAuthHash(codeAuth)
    const codeId = enrollCodeId(hash)
    const res = await rel.bridgePost('/bridge/enroll', {
      code_id: codeId,
      code_auth_hash: hash,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    })
    expect(res.status).toBe(200)
    return { code, codeAuth, codeId }
  }

  /** device/verify with the proof the relay asks for. Returns the owner on the session that paired. */
  async function verify(rel: RealRelay, o: Owner, c: Awaited<ReturnType<typeof newCode>>, cookie: string) {
    const as = { ...o, cookie }
    const { deviceId: id, publicJwk: jwk, privateKey } = o.device
    const body = {
      device: { id, name: 'Test phone', pubkey_jwk: jwk },
      binding: bindingMac(deriveEnrollBind(c.code), id, jwk),
      code_auth: c.codeAuth,
    }
    const ask = await rel.post('/api/auth/device/verify', body, as)
    expect(ask.status).toBe(409)
    const { challenge: nonce } = (await ask.json()) as { challenge: string }
    const sig = await signDeviceProof(privateKey, { nonce, codeId: c.codeId, deviceId: id })
    const done = await rel.post('/api/auth/device/verify', { ...body, proof: { nonce, sig } }, as)
    expect(done.status).toBe(202)
    return as
  }

  /** The whole re-pair under a new passkey, over the real routes. */
  async function repair(rel: RealRelay, o: Owner) {
    const c = await newCode(rel)
    const opt = await rel.post('/api/auth/enroll/options', { code_auth: c.codeAuth }, null)
    const { challenge } = (await opt.json()) as { challenge: string }
    const response = softAuthenticator().register(challenge)
    const reg = await rel.post('/api/auth/enroll/verify', { code_auth: c.codeAuth, response }, null)
    expect(reg.status).toBe(200)
    return verify(rel, o, c, cookieOf(reg))
  }

  it('under a new passkey loses every push address it had, and no push goes to them', async () => {
    r = await startRealRelay()
    const a = await r.owner({ credentialId: 'cred-a' })
    const b = await r.owner({ credentialId: 'cred-b' })
    await subscribe(r, a, EP_A)
    await subscribe(r, a, 'https://fcm.googleapis.com/send/thief') // someone holding a stolen session of the same device
    await subscribe(r, b, EP_B)
    await repair(r, a)
    const rows = r.relay.services.db.prepare('select endpoint from core_push_subs').pluck().all()
    expect(rows).toEqual([EP_B])
    await r.runtime.push.notify({ template: 'reply', thread_id: 'general' })
    expect(r.transport.sent.map((s) => s.endpoint)).toEqual([EP_B])
  })

  it('does so when another device shares the old passkey, and leaves that device its address', async () => {
    r = await startRealRelay()
    const a = await r.owner()
    const b = await r.owner()
    await subscribe(r, a, EP_A)
    await subscribe(r, b, EP_B)
    await repair(r, a)
    expect(endpoints(r)).toEqual([EP_B])
  })

  it('can subscribe again from the new session, and an old session cannot', async () => {
    r = await startRealRelay()
    const a = await r.owner()
    await subscribe(r, a, EP_A)
    const again = await repair(r, a)
    expect((await r.post('/api/push/subscribe', sub(EP_B), a)).status).toBe(401)
    expect(endpoints(r)).toEqual([])
    await subscribe(r, again, EP_A) // what the app does on its next open
    await r.runtime.push.notify({ template: 'reply', thread_id: 'general' })
    expect(r.transport.sent.map((s) => s.endpoint)).toEqual([EP_A])
  })

  it('under the same passkey keeps its push address', async () => {
    r = await startRealRelay()
    const a = await r.owner()
    await subscribe(r, a, EP_A)
    await verify(r, a, await newCode(r), a.cookie)
    expect(endpoints(r)).toEqual([EP_A])
  })

  it.each([
    ['a passkey', 'none (a setup code)', 'cred-1', null],
    ['none (a setup code)', 'a passkey', null, 'cred-1'],
  ])('from %s to %s also counts as a change', async (_from, _to, before, after) => {
    r = await startRealRelay()
    const a = await r.owner()
    const pairAs = (credentialId: string | null) =>
      r?.auth.core.upsertDevice({
        id: a.device.deviceId as never,
        name: 'Test phone',
        pubkeyJwk: a.device.publicJwk,
        credentialId,
        binding: 'b',
        codeId: 'c',
      })
    pairAs(before)
    r.runtime.store.putSub(sub(EP_A), a.device.deviceId)
    expect(endpoints(r)).toEqual([EP_A])
    pairAs(after)
    expect(endpoints(r)).toEqual([])
  })
})
