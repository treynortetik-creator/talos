import { createDeviceKey, type DeviceKey, signOwnerFrame } from '@talos-app/protocol'
import { type FakeClock, fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: 30_000 })

const TOKEN = 'a'.repeat(64)
const TOKEN2 = 'b'.repeat(64)
const key = testKey()
const BASE_ENV = {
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

type World = { r: TestRelay; fake: FakeApns; clock: FakeClock; dev: DeviceKey; lines: string[] }
const lines: string[] = []

async function addDevice(r: TestRelay, o: { pinned?: number; revoked?: number } = {}) {
  const dev = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', o.pinned ?? 1, o.revoked ?? 0, Date.now())
  return dev
}

async function world(): Promise<World> {
  fake = await startFakeApns(key.publicKey)
  const clock = fakeClock(new Date().toISOString())
  lines.length = 0
  const rec = (...a: unknown[]) => void lines.push(JSON.stringify(a))
  const log: Logger = { debug: rec, info: rec, warn: rec, error: rec, child: () => log }
  const u = fake.url
  relay = await startTestRelay({
    clock,
    log,
    env: BASE_ENV,
    apnsAuthority: () => u,
  })
  return { r: relay, fake, clock, dev: await addDevice(relay), lines }
}

const headers = (dev: string) => ({
  'X-Test-Session': dev,
  Origin: ORIGIN,
  'X-Talos-CSRF': '1',
  'content-type': 'application/json',
})

let n = 0
const nonce = () => `n${String(++n).padStart(20, '0')}`

async function signed(w: World, over: Record<string, unknown> = {}, k: DeviceKey = w.dev) {
  const frame = {
    v: 1,
    type: 'push.apns',
    op: 'register',
    device_id: k.deviceId,
    token: TOKEN,
    env: 'sandbox',
    ts: new Date(w.clock.now()).toISOString(),
    nonce: nonce(),
    ...over,
  }
  return signOwnerFrame(frame, k.privateKey)
}
const post = (w: World, body: unknown, session = w.dev.deviceId) =>
  fetch(`${w.r.httpBase}/api/push/apns`, { method: 'POST', headers: headers(session), body: JSON.stringify(body) })
const register = async (w: World, over: Record<string, unknown> = {}) => post(w, await signed(w, over))
const tokens = (w: World) => w.r.runtime.store.listPushDevices().map((d) => d.token)

describe('signed registration', () => {
  it('stores the token sealed: the database file never holds it in the clear', async () => {
    const w = await world()
    expect((await register(w)).status).toBe(204)
    expect(tokens(w)).toEqual([TOKEN])
    const row = w.r.relay.services.db.prepare('select * from core_push_devices').get() as { sealed: Buffer }
    expect(Buffer.from(JSON.stringify(row)).includes(TOKEN)).toBe(false)
    expect(row.sealed.includes(TOKEN)).toBe(false)
  })

  it('refuses unsigned, wrongly signed, tampered and cross-device registrations', async () => {
    const w = await world()
    const ok = await signed(w)
    const { osig: _o, ...unsigned } = ok
    expect((await post(w, unsigned)).status).toBe(400)
    const stranger = await createDeviceKey()
    const forged = await signed(w, {}, { ...stranger, deviceId: w.dev.deviceId } as DeviceKey)
    expect((await post(w, forged)).status).toBe(401)
    expect((await post(w, { ...ok, env: 'production' })).status).toBe(401)
    expect((await post(w, { ...ok, mark: 'a'.repeat(22) })).status).toBe(401)
    const other = await addDevice(w.r)
    expect((await post(w, await signed(w, {}, other), w.dev.deviceId)).status).toBe(403) // another device's frame, my session
    expect(tokens(w)).toEqual([])
  })

  it('a revoked or un-pinned device cannot register, even with a signed token', async () => {
    const w = await world()
    const gone = await addDevice(w.r, { revoked: 1 })
    expect((await post(w, await signed(w, {}, gone), gone.deviceId)).status).toBe(401)
    const unpinned = await addDevice(w.r, { pinned: 0 })
    expect((await post(w, await signed(w, {}, unpinned), unpinned.deviceId)).status).toBe(401)
  })
  it('a new token for the same phone replaces the old one; a token moved to another phone leaves the first', async () => {
    const w = await world()
    await register(w, { token: TOKEN })
    await register(w, { token: TOKEN2 })
    expect(tokens(w)).toEqual([TOKEN2])
    const other = await addDevice(w.r)
    expect((await post(w, await signed(w, { token: TOKEN2 }, other), other.deviceId)).status).toBe(204)
    expect(w.r.runtime.store.listPushDevices().map((d) => d.deviceId)).toEqual([other.deviceId])
  })
})

it('an unreadable phone row still lets the other phone receive the push', async () => {
  const w = await world()
  await register(w)
  const other = await addDevice(w.r)
  w.r.relay.services.db
    .prepare('insert into core_push_devices (token_hash,device_id,env,sealed,created_at) values (?, ?, ?, ?, ?)')
    .run('z'.repeat(16), other.deviceId, 'sandbox', Buffer.from('invalid'), Date.now())
  const result = await w.r.runtime.push.notifyCounted({ template: 'reply' }, { force: true })
  expect(result?.native).toEqual({ sent: 2, ok: 1 })
  expect(w.fake.requests.map((r) => r.token)).toEqual([TOKEN])
})
it('a retry reaches only the phone that missed the first push, and a dead token is dropped', async () => {
  const w = await world()
  const mark = 'a'.repeat(22)
  await register(w, { token: TOKEN, mark })
  const other = await addDevice(w.r)
  await post(w, await signed(w, { token: TOKEN2 }, other), other.deviceId)
  w.fake.reply(TOKEN, [
    { status: 503, reason: 'ServiceUnavailable' },
    { status: 410, reason: 'Unregistered' },
  ])
  const ring = () =>
    w.r.runtime.push.notifyCounted({ template: 'session_waiting', thread_id: 'general' }, { events: ['e'] })
  await ring()
  expect(tokens(w).sort()).toEqual([TOKEN, TOKEN2])
  for (const r of w.fake.requests) expect(r.body.talos_route).toBe(r.token === TOKEN ? mark : undefined)
  await ring()
  expect(w.fake.requests.map((r) => r.token).sort()).toEqual([TOKEN, TOKEN, TOKEN2])
  expect(tokens(w)).toEqual([TOKEN2])
})
it('logs hold no device token, signature, provider token or key from registration through delivery', async () => {
  const w = await world()
  const body = await signed(w)
  await post(w, body)
  w.fake.reply(TOKEN, { status: 410, reason: 'Unregistered' })
  await w.r.runtime.push.notify({ template: 'reply', thread_id: 'general' })
  const all = lines.join('\n')
  expect(all.length).toBeGreaterThan(0)
  for (const s of [
    TOKEN,
    body.osig,
    w.fake.requests[0]?.bearer.slice(7) ?? 'x',
    'PRIVATE KEY',
    key.p8.split('\n')[1] ?? 'x',
  ])
    expect(all).not.toContain(s)
})
describe('turning notifications off', () => {
  it('unregister removes only this phone', async () => {
    const w = await world()
    const other = await addDevice(w.r)
    await register(w, { token: TOKEN })
    await post(w, await signed(w, { token: TOKEN2 }, other), other.deviceId)
    expect((await post(w, await signed(w, { op: 'unregister', token: undefined, env: undefined }))).status).toBe(204)
    expect(tokens(w)).toEqual([TOKEN2])
  })
})
const CARD = 'c_01JABCDEFGHJKMNPQRSTVWXYZ0'
it('approval notifications expire with their card on both transports', async () => {
  const x = await world()
  await register(x)
  x.r.runtime.store.putSub({ endpoint: 'https://push.example/one', keys: { p256dh: 'a', auth: 'b' } })
  const t0 = Math.floor(x.clock.now() / 1000)
  const soon = new Date(x.clock.now() + 1800_000).toISOString()
  await x.r.runtime.push.notify(
    { template: 'needs_you', thread_id: 'general', card_id: CARD, expires_at: soon },
    { force: true },
  )
  expect(Number(x.fake.requests[0]?.expiration)).toBe(t0 + 1800)
  expect(x.r.transport.opts[0]?.secondsLeft).toBe(1800)
})
