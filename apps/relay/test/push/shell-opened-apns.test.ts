// shell_opened on the native (APNs) path: the phone that opened the shell gets no push, another phone does, in the fixed words and
// with no device id or name in what Apple is sent.
import { createDeviceKey } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay } from '../core/harness.ts'
import { startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: t(30_000) })
const key = testKey()
const ENV = {
  APNS_KEY_ID: 'KEYID12345',
  APNS_TEAM_ID: 'TEAMID1234',
  APNS_KEY_P8: key.p8,
  APNS_BUNDLE_ID: 'com.example.talos',
}
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

describe('shell_opened to phones', () => {
  it('the opener is skipped, the other phone is pushed, and Apple sees fixed words only', async () => {
    const fake = await startFakeApns(key.publicKey)
    cleanups.push(() => fake.close())
    const r = await startTestRelay({
      clock: fakeClock(new Date().toISOString()),
      env: ENV,
      apnsAuthority: () => fake.url,
    })
    cleanups.push(() => r.stop())
    const phones = [await createDeviceKey(), await createDeviceKey()]
    const tokens = ['a'.repeat(64), 'b'.repeat(64)]
    for (const [i, dev] of phones.entries()) {
      r.relay.services.db
        .prepare(
          'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
        )
        .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
      r.runtime.store.putPushDevice({ deviceId: dev.deviceId, token: tokens[i] as string, env: 'sandbox' })
    }
    const opener = (phones[0] as { deviceId: string }).deviceId
    await r.runtime.push.notify({ template: 'shell_opened', thread_id: 'general', except_device: opener })
    expect(fake.requests).toHaveLength(1)
    expect(fake.requests[0]?.token).toBe(tokens[1])
    expect(fake.requests[0]?.rawBody).toContain('A shell on your Mac was opened')
    expect(fake.requests[0]?.rawBody).not.toContain(opener)
  })
})
