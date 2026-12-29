import { createDeviceKey, createPhoneKeys, openPush, signNativeGrant } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: 30_000 })

// sealPush runs for real; the test can hold it open and act while it is open.
const seam = vi.hoisted(() => ({ inSeal: null as null | ((deviceId: string) => Promise<void> | void) }))
vi.mock('@talos-app/protocol', async (importOriginal) => {
  const real = await importOriginal<typeof import('@talos-app/protocol')>()
  return {
    ...real,
    sealPush: async (input: Parameters<typeof real.sealPush>[0]) => {
      await seam.inSeal?.(input.deviceId)
      return real.sealPush(input)
    },
  }
})

const GONE_TOKEN = 'a'.repeat(64)
const KEEP_TOKEN = 'b'.repeat(64)
const SECRET = 'the quarterly plan is in the blue folder'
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
  seam.inSeal = null
  vi.restoreAllMocks()
  await relay?.stop()
  await fake?.close()
  relay = null
  fake = null
})

async function world() {
  fake = await startFakeApns(key.publicKey)
  const u = fake.url
  const clock = fakeClock(new Date().toISOString())
  const r = await startTestRelay({ clock, env: APNS_ENV, apnsAuthority: () => u })
  relay = r
  const db = r.relay.services.db
  const add = async (token: string) => {
    const dev = await createDeviceKey()
    db.prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    ).run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
    r.runtime.store.putPushDevice({ deviceId: dev.deviceId, token, env: 'sandbox' })
    const keys = await createPhoneKeys()
    const grant = await signNativeGrant({
      deviceId: dev.deviceId,
      devicePrivateKey: dev.privateKey,
      encPub: keys.encPub,
      actPub: keys.actPub,
      nowMs: clock.now(),
    })
    r.runtime.store.putNativeGrant({
      deviceId: dev.deviceId,
      encPub: keys.encPub,
      actPub: keys.actPub,
      grantJson: JSON.stringify(grant),
      exp: Date.parse(grant.exp),
    })
    return { dev, keys }
  }
  return { r, db, gone: await add(GONE_TOKEN), keep: await add(KEEP_TOKEN), fake }
}

it.each(['revoked = 1', 'pinned = 0'])(
  'losing trust during encryption (%s) blocks delivery only to that phone',
  async (change) => {
    const w = await world()
    seam.inSeal = (id) => {
      if (id === w.gone.dev.deviceId) w.db.prepare(`update auth_devices set ${change} where id = ?`).run(id)
    }
    await w.r.runtime.push.notifyCounted(
      { template: 'reply', thread_id: 'general', outcome: 'failed' },
      { force: true, rich: { text: `${SECRET} ${['sk', 'ant-api03-EXAMPLEEXAMPLE'].join('-')}` } },
    )
    expect(w.fake.requests.map((q) => q.token)).toEqual([KEEP_TOKEN])
    const t = w.fake.requests[0]?.body.talos as { enc?: unknown }
    const opened = await openPush({
      envelope: t.enc,
      encPrivate: w.keep.keys.enc.privateKey,
      deviceId: w.keep.dev.deviceId,
      kind: 'reply',
    })
    expect(JSON.stringify(opened)).toContain(SECRET)
    expect(JSON.stringify(opened)).not.toContain('EXAMPLEEXAMPLE')
    expect(w.fake.requests[0]?.rawBody).not.toContain(SECRET)
  },
)
it('a recheck that throws: no request goes out, and the pass counts it as a failed send', async () => {
  const w = await world()
  const store = w.r.runtime.store
  const real = store.pushDeviceLive.bind(store)
  store.pushDeviceLive = (id: string) => {
    if (id === w.gone.dev.deviceId) throw new Error('database is locked')
    return real(id)
  }
  const counts = await w.r.runtime.push.notifyCounted({ template: 'reply' }, { force: true })
  expect(w.fake.requests.map((q) => q.token)).toEqual([KEEP_TOKEN])
  expect(counts).toMatchObject({ sent: 2, ok: 1, native: { sent: 2, ok: 1 } })
})
