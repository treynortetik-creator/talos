// "Why was that push plain?": the relay keeps, per phone, how its latest message push left (with its words or as the fixed
// phrase), why when plain, which seal it was, and when; Settings reads it from GET /api/push/apns. Real relay, real HTTP/2
// fake APNs, real store; a push is driven straight through the push service so each test knows when it is over. The sender's
// own reasons (too big, the gate's answer) are checked on the sender, where they are decided.
import {
  createDeviceKey,
  createPhoneKeys,
  type DeviceKey,
  newUlid,
  signNativeGrant,
  signOwnerFrame,
} from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type ApnsSender, createApnsSender } from '../../src/core/push-apns.ts'
import { pushLast, putPushLast } from '../../src/core/push-last.ts'
import type { Logger } from '../../src/services.ts'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'

vi.setConfig({ testTimeout: t(30_000) }) // real relays and HTTP/2 fake APNs per test; scaled for a loaded machine

// sealPush and richContentFor run for real unless a test asks for a fault or holds the seal open.
const seam = vi.hoisted(() => ({
  inSeal: null as null | (() => Promise<void> | void),
  sealThrows: false,
  contentThrows: false,
}))
vi.mock('@talos-app/protocol', async (importOriginal) => {
  const real = await importOriginal<typeof import('@talos-app/protocol')>()
  return {
    ...real,
    sealPush: async (input: Parameters<typeof real.sealPush>[0]) => {
      await seam.inSeal?.()
      if (seam.sealThrows) throw new Error('seal broke')
      return real.sealPush(input)
    },
    richContentFor: (a: Parameters<typeof real.richContentFor>[0]) => {
      if (seam.contentThrows) throw new Error('no content')
      return real.richContentFor(a)
    },
  }
})

const TOKEN = 'd'.repeat(64)
const key = testKey()
const ENV = {
  APNS_KEY_ID: 'KEYID12345',
  APNS_TEAM_ID: 'TEAMID1234',
  APNS_KEY_P8: key.p8,
  APNS_BUNDLE_ID: 'com.example.talos',
}
const silent = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this
  },
} as Logger

let relay: TestRelay | null = null
let real: RealRelay | null = null
let fake: FakeApns | null = null
afterEach(async () => {
  seam.inSeal = null
  seam.sealThrows = false
  seam.contentThrows = false
  vi.restoreAllMocks()
  await relay?.stop()
  await real?.stop()
  await fake?.close()
  relay = null
  real = null
  fake = null
})

type Last = { rich: boolean; reason?: string; id?: string; at: string }

async function world(o: { grant: boolean }) {
  fake = await startFakeApns(key.publicKey)
  const u = fake.url
  const clock = fakeClock(new Date().toISOString())
  const r = await startTestRelay({ clock, log: silent as never, env: ENV, apnsAuthority: () => u })
  relay = r
  const db = r.relay.services.db
  const dev: DeviceKey = await createDeviceKey()
  db.prepare(
    'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
  ).run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
  const headers = {
    'X-Test-Session': dev.deviceId,
    Origin: ORIGIN,
    'X-Talos-CSRF': '1',
    'content-type': 'application/json',
  }
  const register = async (token: string, op: 'register' | 'unregister' = 'register') => {
    const body = await signOwnerFrame(
      {
        v: 1,
        type: 'push.apns',
        op,
        device_id: dev.deviceId,
        ...(op === 'register' ? { token, env: 'sandbox' } : {}),
        ts: new Date(clock.now()).toISOString(),
        nonce: `n${newUlid().toLowerCase()}`,
      },
      dev.privateKey,
    )
    return (await fetch(`${r.httpBase}/api/push/apns`, { method: 'POST', headers, body: JSON.stringify(body) })).status
  }
  expect(await register(TOKEN)).toBe(204)
  if (o.grant) {
    const keys = await createPhoneKeys()
    const grant = await signNativeGrant({
      deviceId: dev.deviceId,
      devicePrivateKey: dev.privateKey,
      encPub: keys.encPub,
      actPub: keys.actPub,
      nowMs: clock.now(),
    })
    expect(
      (await fetch(`${r.httpBase}/api/push/grant`, { method: 'POST', headers, body: JSON.stringify(grant) })).status,
    ).toBe(204)
  }
  const status = async () =>
    (await (await fetch(`${r.httpBase}/api/push/apns`, { headers })).json()) as { registered: boolean; last?: Last }
  /** A reply push that carries its text, through the push service; resolves when the pass is over. */
  const push = (text = 'the quarterly plan is in the blue folder') =>
    r.runtime.push.notifyCounted({ template: 'reply', thread_id: 'general' }, { rich: { text } })
  const row = () => pushLast(db, dev.deviceId)
  const sealIdOnWire = (n = 0) => {
    const q = fake?.requests.filter((x) => x.token === TOKEN)[n]
    return ((q?.body.talos as { enc?: { id?: string } } | undefined)?.enc?.id ?? null) as string | null
  }
  return { r, clock, dev, headers, register, status, push, row, db, sealIdOnWire }
}

describe('the relay remembers how the latest message push to a phone left', () => {
  it('a reply sent with its text is rich, with the seal id and the time', async () => {
    const w = await world({ grant: true })
    await w.push()
    const last = (await w.status()).last
    expect(last?.rich).toBe(true)
    expect(last?.reason).toBeUndefined()
    expect(last?.id).toBe(w.sealIdOnWire())
    expect(last?.id).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(Date.parse(last?.at ?? '')).toBe(w.clock.now())
  })

  it('a phone with text off (no key registered) is plain: no_grant', async () => {
    const w = await world({ grant: false })
    await w.push()
    const last = (await w.status()).last
    expect(last).toMatchObject({ rich: false, reason: 'no_grant' })
    expect(last?.id).toBeUndefined()
  })

  it('a grant that has run out is grant_expired', async () => {
    const w = await world({ grant: true })
    w.db.prepare('update core_native_grants set exp = 1').run()
    await w.push()
    expect((await w.status()).last?.reason).toBe('grant_expired')
  })
})

describe('signing out and revoking delete it', () => {
  const TOKEN2 = 'f'.repeat(64)
  it.each([['/api/auth/logout'], ['/api/auth/logout-all']])('%s deletes the signed-out phone readout', async (path) => {
    real = await startRealRelay({ env: ENV })
    const o = await real.owner()
    const db = real.runtime.store.db
    real.runtime.store.putPushDevice({ deviceId: o.device.deviceId, token: TOKEN2, env: 'sandbox' })
    putPushLast(db, 1, o.device.deviceId, { rich: true, id: 'A'.repeat(22) })
    expect((await real.post(path, {}, o)).status).toBe(204)
    expect(pushLast(db, o.device.deviceId)).toBeNull()
  })

  it('revoking a device deletes its readout, and leaves the other phone alone', async () => {
    real = await startRealRelay({ env: ENV })
    const a = await real.owner()
    const b = await real.owner()
    const db = real.runtime.store.db
    putPushLast(db, 1, a.device.deviceId, { rich: false, reason: 'no_grant' })
    putPushLast(db, 1, b.device.deviceId, { rich: false, reason: 'no_grant' })
    expect((await real.post(`/api/devices/${a.device.deviceId}/revoke`, {}, b)).status).toBe(204)
    expect(pushLast(db, a.device.deviceId)).toBeNull()
    expect(pushLast(db, b.device.deviceId)).not.toBeNull()
  })
})

describe('the sender says which body it sent and why it was plain', () => {
  const reply = {
    web_push: 8030,
    notification: { title: 'Talos', body: 'New reply in a thread', navigate: '/', silent: false },
    talos: { v: 1, kind: 'reply' },
  } as const
  const dev = { token: TOKEN, env: 'sandbox' } as const
  const seal = (ct: string) => ({ v: 1, id: 'A'.repeat(22), epk: 'B'.repeat(87), iv: 'C'.repeat(16), ct }) as never

  async function sender() {
    fake = await startFakeApns(key.publicKey)
    const u = fake.url
    return createApnsSender({
      collapseKey: 'relay-one',
      config: { keyId: 'KEYID12345', teamId: 'TEAMID1234', keyP8: key.p8, bundleId: 'com.example.talos' },
      clock: fakeClock(),
      log: silent,
      authority: () => u,
    }) as ApnsSender
  }

  it('a seal that is over what Apple takes goes plain, too_big', async () => {
    const s = await sender()
    const r = await s.send(dev, reply, { seal: seal('D'.repeat(4000)) })
    s.close()
    expect(r.body).toBe('plain')
    expect(r.plainWhy).toBe('too_big')
  })
})

it('a retired token response preserves the replacement token’s last push', async () => {
  const w = await world({ grant: true })
  const apns = (w.r.runtime.push as unknown as { d: { apns: ApnsSender } }).d.apns
  const send = apns.send.bind(apns)
  fake?.reply(TOKEN, { status: 410, reason: 'Unregistered' })
  let newer: Last | undefined
  vi.spyOn(apns, 'send').mockImplementationOnce(async (...args) => {
    const oldResult = await send(...args)
    expect(oldResult.gone).toBe(true)
    expect(await w.register('e'.repeat(64))).toBe(204)
    await w.push('new registration')
    newer = (await w.status()).last
    return oldResult
  })
  await w.push('old registration')
  expect(newer?.rich).toBe(true)
  const after = await w.status()
  expect(after.registered).toBe(true)
  expect(after.last).toEqual(newer)
})
