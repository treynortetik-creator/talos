import { createPhoneKeys, newUlid, signActDeviceCert, signNativeGrant, signOwnerFrame } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { actDevice } from '../../src/core/act-device-store.ts'
import { buildApp } from '../../src/routes.ts'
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

async function signOutDuringPost(rel: RealRelay, o: Owner, path: string, value: unknown) {
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        expect((await rel.post('/api/auth/logout', {}, o)).status).toBe(204)
        controller.enqueue(new TextEncoder().encode(JSON.stringify(value)))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  const res = await buildApp(rel.relay.services).request(
    new Request(`${rel.httpBase}${path}`, {
      method: 'POST',
      headers: {
        Origin: 'https://relay.example.com',
        'X-Talos-CSRF': '1',
        'content-type': 'application/json',
        Cookie: o.cookie,
      },
      body,
      duplex: 'half',
    } as RequestInit),
  )
  expect(res.status).toBe(401)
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
    await signOutDuringPost(r, a, '/api/push/apns', frame)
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
    await signOutDuringPost(r, a, '/api/push/grant', grant)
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
    await signOutDuringPost(r, a, '/api/push/act-device', cert)
    expect(actDevice(r.runtime.store, a.device.deviceId)).toBeNull()
  })
})
