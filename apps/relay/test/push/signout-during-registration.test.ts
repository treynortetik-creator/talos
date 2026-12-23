// Hunt: a sign-out that lands while a push registration body is still arriving.
import { createPhoneKeys, newUlid, signActDeviceCert, signNativeGrant, signOwnerFrame } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { actDevice } from '../../src/core/act-device-store.ts'
import { testKey } from '../helpers/fake-apns.ts'
import { type Owner, type RealRelay, startRealRelay } from '../review/real-relay.ts'

vi.setConfig({ testTimeout: t(30_000) })
const key = testKey()
const APNS_ENV = {
  APNS_KEY_ID: 'KEYID12345',
  APNS_TEAM_ID: 'TEAMID1234',
  APNS_KEY_P8: key.p8,
  APNS_BUNDLE_ID: 'com.example.talos',
}
let r: RealRelay | null = null
afterEach(async () => {
  await r?.stop()
  r = null
})

async function heldPost(rel: RealRelay, o: Owner, path: string, bodyObj: unknown) {
  const body = JSON.stringify(bodyObj)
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
  const pending = fetch(`${rel.httpBase}${path}`, {
    method: 'POST',
    headers: {
      Origin: 'https://relay.example.com',
      'X-Talos-CSRF': '1',
      'content-type': 'application/json',
      Cookie: o.cookie,
    },
    body: held,
    duplex: 'half',
  } as RequestInit)
  expect((await fetch(`${rel.httpBase}/api/push/apns`, { headers: { Cookie: o.cookie } })).status).toBe(200)
  return { pending, finish }
}

describe('sign-out while a push registration is still arriving', () => {
  it('APNs token registration: a signed-out phone must not keep getting pushes', async () => {
    r = await startRealRelay({ env: APNS_ENV })
    const a = await r.owner()
    const frame = await signOwnerFrame(
      {
        v: 1,
        type: 'push.apns',
        op: 'register',
        device_id: a.device.deviceId,
        token: 'a'.repeat(64),
        env: 'sandbox',
        ts: new Date().toISOString(),
        nonce: `n${newUlid().toLowerCase()}`,
      },
      a.device.privateKey,
    )
    const { pending, finish } = await heldPost(r, a, '/api/push/apns', frame)
    expect((await r.post('/api/auth/logout', {}, a)).status).toBe(204)
    finish()
    await pending
    // After logout the phone must have no push token on the relay.
    expect(r.runtime.store.listPushDevices().map((d) => d.deviceId)).toEqual([])
  })

  it('notification grant: a signed-out phone must not keep a live grant (buttons keep working)', async () => {
    r = await startRealRelay({ env: APNS_ENV })
    const a = await r.owner()
    const phone = await createPhoneKeys()
    const grant = await signNativeGrant({
      deviceId: a.device.deviceId,
      devicePrivateKey: a.device.privateKey,
      encPub: phone.encPub,
      actPub: phone.actPub,
      nowMs: Date.now(),
    })
    const { pending, finish } = await heldPost(r, a, '/api/push/grant', grant)
    expect((await r.post('/api/auth/logout', {}, a)).status).toBe(204)
    finish()
    await pending
    expect(r.runtime.store.nativeGrant(a.device.deviceId)).toBeNull()
  })

  it('act-device certificate: a phone that signed out meanwhile is refused with 401 and nothing is kept', async () => {
    r = await startRealRelay({ env: APNS_ENV })
    const a = await r.owner()
    const enclave = await createPhoneKeys()
    const cert = await signActDeviceCert({
      deviceId: a.device.deviceId,
      devicePrivateKey: a.device.privateKey,
      actPub: enclave.actPub,
      nowMs: Date.now(),
    })
    const { pending, finish } = await heldPost(r, a, '/api/push/act-device', cert)
    expect((await r.post('/api/auth/logout', {}, a)).status).toBe(204)
    finish()
    const res = await pending
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'unauthorized' }) // not `bad_signature`: the certificate itself was fine
    expect(actDevice(r.runtime.store, a.device.deviceId)).toBeNull()
  })
})
