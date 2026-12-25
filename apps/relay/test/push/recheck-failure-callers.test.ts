// A push whose recheck could not be answered (the store threw) is an attempted, failed send. The two callers that retry
// on "sent but none accepted" must therefore try again, and must not record the reminder or wipe the held summary.
// Real relay, real store, real HTTP/2 fake APNs; the only fault is pushDeviceLive throwing.
import { createDeviceKey, newUlid, signOwnerFrame } from '@talos-app/protocol'
import { type FakeBridge, type FakeClock, fakeClock, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: 60_000 })
const TOKEN = 'c'.repeat(64)
const key = testKey()
const ENV = {
  APNS_KEY_ID: 'KEYID12345',
  APNS_TEAM_ID: 'TEAMID1234',
  APNS_KEY_P8: key.p8,
  APNS_BUNDLE_ID: 'com.example.talos',
}
const utc5 = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number]
  return new Date(Date.UTC(2026, 9, 30, h + 5, m)).toISOString()
}

let relay: TestRelay | null = null
let fake: FakeApns | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await relay?.stop()
  await fake?.close()
  relay = null
  fake = null
})

async function world(startAt: string) {
  fake = await startFakeApns(key.publicKey)
  const url = fake.url
  const errors: string[] = []
  /** The template of each push whose recheck failed, so a test knows which push its fault hit. */
  const recheckFailed: string[] = []
  const log = {
    debug() {},
    info() {},
    warn() {},
    error(o: unknown, msg?: string) {
      if (msg) errors.push(msg)
      if (msg === 'push recheck failed; not sending') recheckFailed.push(String((o as { template?: unknown }).template))
    },
    child() {
      return this
    },
  }
  const clock: FakeClock = fakeClock(startAt)
  const r = await startTestRelay({ clock, log: log as never, env: ENV, apnsAuthority: () => url })
  relay = r
  const dev = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
  const body = await signOwnerFrame(
    {
      v: 1,
      type: 'push.apns',
      op: 'register',
      device_id: dev.deviceId,
      token: TOKEN,
      env: 'sandbox',
      ts: new Date(clock.now()).toISOString(),
      nonce: `n${newUlid().toLowerCase()}`,
    },
    dev.privateKey,
  )
  const res = await fetch(`${r.httpBase}/api/push/apns`, {
    method: 'POST',
    headers: {
      'X-Test-Session': dev.deviceId,
      Origin: ORIGIN,
      'X-Talos-CSRF': '1',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  expect(res.status).toBe(204)
  const bridge: FakeBridge = await kit(r)
    .bridge({ autoReply: false, pinnedDevices: { [dev.deviceId]: dev.publicJwk } })
    .connect()
  const cfg = { ...DEFAULT_AGENT_CONFIG, timezone: 'Etc/GMT+5', quiet_window: { start: '22:00', end: '06:00' } }
  bridge.send({ type: 'config.sync', config: { ...cfg, rev: 9 }, rev: 9 })
  await waitFor(() => r.runtime.hub.agentConfig()?.rev === 9, 3000, 'config applied')
  const store = r.runtime.store
  const realLive = store.pushDeviceLive.bind(store)
  const realList = store.listPushDevices.bind(store)
  return {
    dev,
    /** Every listing of devices throws ("database is locked") until `fixList()`. */
    breakList() {
      store.listPushDevices = () => {
        throw new Error('database is locked')
      }
    },
    fixList() {
      store.listPushDevices = realList
    },
    /** The next listing throws once; every later one answers. */
    breakListOnce() {
      let thrown = false
      store.listPushDevices = (...a: Parameters<typeof realList>) => {
        if (!thrown) {
          thrown = true
          throw new Error('database is locked')
        }
        return realList(...a)
      }
    },
    /** The owner's "test push to my iPhone" button. */
    testPush: () =>
      fetch(`${r.httpBase}/api/push/test?via=apns`, {
        method: 'POST',
        headers: { 'X-Test-Session': dev.deviceId, Origin: ORIGIN, 'X-Talos-CSRF': '1' },
      }),
    r,
    clock,
    bridge,
    store,
    errors,
    recheckFailed,
    /** The next recheck throws once; every later one answers. */
    breakRecheckOnce() {
      let thrown = false
      store.pushDeviceLive = (id: string) => {
        if (!thrown) {
          thrown = true
          throw new Error('database is locked')
        }
        return realLive(id)
      }
    },
    requests: () => fake?.requests ?? [],
    alerts: () => (fake?.requests ?? []).map((q) => (q.body.aps as { alert?: { body?: string } }).alert?.body ?? ''),
  }
}

describe('an unreadable device list is a failed send, not "nobody to notify"', () => {
  it('one row that no longer decrypts does not hide the good device, and still counts as a failed send', async () => {
    const w = await world(utc5('08:00'))
    const db = w.r.relay.services.db
    const other = await createDeviceKey()
    db.prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    ).run(other.deviceId, 'old phone', JSON.stringify(other.publicJwk), 'b', Date.now())
    db.prepare(
      'insert into core_push_devices (token_hash, device_id, env, sealed, created_at) values (?, ?, ?, ?, ?)',
    ).run('z'.repeat(16), other.deviceId, 'sandbox', Buffer.from('not a sealed value at all'), Date.now() + 1000)
    // the good phone gets the push ...
    const res = await w.testPush()
    expect(res.status).toBe(204)
    expect(w.requests()).toHaveLength(1)
    // ... and the unreadable row is reported, not silently dropped
    expect(w.errors).toContain('push devices unreadable')
    const counted = await w.r.runtime.push.notifyCounted({ template: 'reply' }, { force: true })
    expect(counted?.native).toEqual({ sent: 2, ok: 1 })
  })
})
