// R1-8: native push (APNs) is a way to alert the owner. A relay whose only path is an iPhone with APNs must not report
// `no_alert_path` on the Health screen, and its "Send test alert" must try that iPhone instead of answering 409.
import { createDeviceKey } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: t(30_000) })

const key = testKey()
const APNS_ENV = {
  APNS_KEY_ID: 'KEYID12345',
  APNS_TEAM_ID: 'TEAMID1234',
  APNS_KEY_P8: key.p8,
  APNS_BUNDLE_ID: 'com.example.talos',
}

let relay: TestRelay | null = null
let fake: FakeApns | null = null
afterEach(async () => {
  await relay?.stop()
  await fake?.close()
  relay = null
  fake = null
})

async function world(o: { apns: boolean; device: boolean }) {
  fake = await startFakeApns(key.publicKey)
  const u = fake.url
  relay = await startTestRelay({ env: o.apns ? APNS_ENV : {}, apnsAuthority: () => u })
  if (o.device) {
    const dev = await createDeviceKey()
    relay.relay.services.db
      .prepare(
        'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
      )
      .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
    relay.runtime.store.putPushDevice({ deviceId: dev.deviceId, token: 'a'.repeat(64), env: 'sandbox' })
  }
  return relay
}

const problems = async (r: TestRelay) => {
  const res = await fetch(`${r.httpBase}/api/status`, { headers: r.appHeaders })
  expect(res.status).toBe(200)
  return ((await res.json()) as { relay_problems: string[] }).relay_problems
}
const press = (r: TestRelay) =>
  fetch(`${r.httpBase}/api/health/test`, { method: 'POST', headers: { ...r.appHeaders, 'X-Talos-CSRF': '1' } })

describe('APNs counts as an alert path (R1-8)', () => {
  it('APNs on with one iPhone and nothing else: no no_alert_path, and the test alert reaches the iPhone', async () => {
    const r = await world({ apns: true, device: true })
    expect(await problems(r)).not.toContain('no_alert_path')
    const res = await press(r)
    expect(res.status).toBe(200)
    expect(fake?.requests).toHaveLength(1)
  })

  it('APNs on but the device list cannot be read at all: nobody to alert, not a claimed path', async () => {
    const r = await world({ apns: true, device: true })
    r.runtime.store.listPushDevices = () => {
      throw new Error('database is locked')
    }
    expect(await problems(r)).toContain('no_alert_path')
  })

  it('APNs on with no iPhone registered is still nobody to alert', async () => {
    const r = await world({ apns: true, device: false })
    expect(await problems(r)).toContain('no_alert_path')
    expect((await press(r)).status).toBe(409)
  })

  it('a registered iPhone with APNs off is nobody to alert', async () => {
    const r = await world({ apns: false, device: true })
    expect(await problems(r)).toContain('no_alert_path')
    expect((await press(r)).status).toBe(409)
  })
})
