// A phone that is offline for hours, or that Apple refuses for longer than the quick tries: a wait, a card and the summary after quiet hours
// still reach it, each once. Real CorePush, real store, real HTTP/2 sender against a local stand-in for Apple.
import { type AgentConfigT, createDeviceKey, type StatusNeedsYouT, type WorkersStatusT } from '@talos-app/protocol'
import { buildCard, fakeClock, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { CorePush, NoopTransport } from '../../src/core/push.ts'
import { createApnsSender } from '../../src/core/push-apns.ts'
import { SessionWait } from '../../src/core/session-wait.ts'
import type { Logger } from '../../src/services.ts'
import { startTestRelay } from '../core/harness.ts'
import { silentBridge } from '../core/helpers.ts'
import { startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: t(60_000) })
const key = testKey()
const MIN = 60_000
const HOUR = 60 * MIN
const log = { debug() {}, info() {}, warn() {}, error() {}, child: () => log } as unknown as Logger
const BUSY = { status: 503, reason: 'ServiceUnavailable' }

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function rig(cfg: Partial<AgentConfigT> = {}) {
  const config = () => ({ ...DEFAULT_AGENT_CONFIG, timezone: 'Etc/UTC', ...cfg })
  const fake = await startFakeApns(key.publicKey)
  cleanups.push(() => fake.close())
  const clock = fakeClock('2026-10-31T09:00:00.000Z')
  const env = {
    APNS_KEY_ID: 'KEYID12345',
    APNS_TEAM_ID: 'TEAMID1234',
    APNS_KEY_P8: key.p8,
    APNS_BUNDLE_ID: 'com.example.talos',
  }
  const r = await startTestRelay({ clock, env, apnsAuthority: () => fake.url })
  cleanups.push(() => r.stop())
  const store = r.runtime.store
  const dev = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', clock.now())
  store.putPushDevice({ deviceId: dev.deviceId, token: 'a'.repeat(64), env: 'sandbox' })
  store.putSub({ endpoint: 'https://push.example/one', keys: { p256dh: 'a', auth: 'b' } })
  const web = new NoopTransport()
  const push = new CorePush({
    store,
    clock,
    log,
    transport: web,
    config,
    apns: createApnsSender({
      config: { keyId: 'KEYID12345', teamId: 'TEAMID1234', keyP8: key.p8, bundleId: 'com.example.talos' },
      clock,
      log,
      authority: () => fake.url,
    }),
  })
  const deps = { store, clock, log, push, config }
  /** Minutes pass, with one look after each. */
  const minutes = async (n: number, look: () => Promise<void>) => {
    for (let i = 0; i < n; i++) {
      clock.advance(MIN)
      await look()
    }
  }
  /** For how many hours Apple keeps the push it was sent. */
  const lives = (i: number) => (Number(fake.requests[i]?.expiration) * 1000 - clock.now()) / HOUR
  return { r, fake, clock, store, web, deps, minutes, lives }
}
type Rig = Awaited<ReturnType<typeof rig>>

function waits(x: Rig) {
  const w = new SessionWait(x.deps)
  w.start()
  cleanups.push(() => w.stop())
  const show = async (needs: Record<string, StatusNeedsYouT>) => {
    w.update({
      supported: true,
      supervisor_online: true,
      threads: Object.entries(needs).map(([thread_id, needs_you]) => ({ thread_id, state: 'live', needs_you })),
      governor: { state: 'ok' },
      at: new Date(x.clock.now()).toISOString(),
    } as WorkersStatusT)
    await w.tick()
  }
  const ago = (min: number) => new Date(x.clock.now() - min * MIN).toISOString()
  return { show, ago, look: () => w.tick() }
}
const left = (x: Rig) => ['push_took:', 'session_waited:'].flatMap((p) => x.store.stateKeys(p))

describe('a session that waits on an owner whose phone is out of reach', () => {
  it('a phone offline for a flight: Apple keeps the push for 12 hours, and a newer one from the thread replaces it', async () => {
    const x = await rig()
    const s = waits(x)
    await s.show({ general: { kind: 'trust this folder', since: s.ago(11) } })
    expect(x.fake.requests).toHaveLength(1)
    expect(Math.round(x.lives(0))).toBe(12)
    expect(x.fake.requests[0]?.collapseId).toBe('thread:general')
  })

  it('two waits in one push: it lives as long as the longer one, and a later one about other sessions does not replace it', async () => {
    const x = await rig()
    const s = waits(x)
    const limit = { kind: 'usage limit', since: s.ago(11), resets_at: s.ago(-30) } as StatusNeedsYouT
    const trust = { kind: 'trust this folder', since: s.ago(11) } as StatusNeedsYouT
    await s.show({ trip: limit, garden: trust })
    expect(x.fake.requests).toHaveLength(1)
    expect(Math.round(x.lives(0))).toBe(12)
    await s.show({ trip: limit, garden: trust, music: { ...limit }, home: { ...limit } })
    expect(x.fake.requests).toHaveLength(2)
    expect(x.lives(1)).toBeLessThan(1)
    expect(x.fake.requests.map((q) => q.collapseId)).toEqual([undefined, undefined])
  })

  it('Apple refuses for five hours: tried every hour, the phone gets it once, the browser rang once', async () => {
    const x = await rig()
    x.fake.replyAll(BUSY)
    const s = waits(x)
    await s.show({ trip: { kind: 'trust this folder', since: s.ago(11) } })
    await x.minutes(16, s.look)
    expect(x.fake.requests).toHaveLength(5) // at once, then after 1, 2, 4 and 8 minutes
    await x.minutes(4 * 60, s.look)
    expect(x.fake.requests).toHaveLength(9)
    x.fake.replyAll({ status: 200 })
    await x.minutes(5 * 60, s.look)
    expect(x.fake.requests).toHaveLength(10)
    expect(x.web.sent).toHaveLength(1)
  })

  it('answered while Apple still refuses: no more tries, nothing left behind', async () => {
    const x = await rig()
    x.fake.replyAll(BUSY)
    const s = waits(x)
    await s.show({ trip: { kind: 'trust this folder', since: s.ago(11) } })
    await x.minutes(30, s.look)
    const tried = x.fake.requests.length
    x.fake.replyAll({ status: 200 })
    await s.show({})
    await x.minutes(3 * 60, s.look)
    expect(x.fake.requests).toHaveLength(tried)
    expect(left(x)).toEqual([])
  })

  it('an hourly try that falls inside quiet hours waits for their end, and goes out then only if the wait is still on', async () => {
    for (const still of [true, false]) {
      const x = await rig({ quiet_window: { start: '10:00', end: '14:00' } })
      x.fake.replyAll(BUSY)
      const s = waits(x)
      const wait = { trip: { kind: 'trust this folder', since: s.ago(11) } as StatusNeedsYouT }
      await s.show(wait)
      await x.minutes(61, s.look) // 10:01
      const tried = x.fake.requests.length
      x.fake.replyAll({ status: 200 })
      await x.minutes(3 * 60, s.look) // 13:01
      expect(x.fake.requests).toHaveLength(tried)
      if (!still) await s.show({})
      await x.minutes(60, s.look) // 14:01
      expect(x.fake.requests).toHaveLength(tried + (still ? 1 : 0))
      expect(x.web.sent).toHaveLength(1)
    }
  })
})

describe('a card Apple refuses for longer than the quick tries', () => {
  it('a phone that took the reminder before the next hourly try is not rung again for the first push', async () => {
    const x = await rig()
    x.fake.replyAll(BUSY)
    const b = await silentBridge(x.r, x.r.bridgeKey)
    const at = (ms: number) => new Date(x.clock.now() + ms).toISOString()
    const card = buildCard({ thread_id: 'general', created_at: at(0), expires_at: at(2 * HOUR) })
    b.send(mkFrame('card.create', { card }))
    const sends = () => x.fake.requests.filter((q) => JSON.stringify(q.body).includes(card.id))
    await waitFor(() => sends().length === 1, t(5000), 'the refused first push')
    for (let m = 1; m < 119; m++) {
      if (m === 40) x.fake.replyAll({ status: 200 })
      const n = sends().length
      x.clock.advance(MIN)
      await new Promise((res) => setImmediate(res))
      if ([1, 3, 7, 15, 60].includes(m)) await waitFor(() => sends().length > n, t(5000), `the push of minute ${m}`)
    }
    expect(sends()).toHaveLength(6) // at once and four tries, all refused; then the reminder an hour before the end
    expect(JSON.stringify(sends()[5]?.body)).toContain('expires soon')
    expect(x.store.getState(`needs_you_owed:${card.id}`)).toBeNull()
  })

  it('is tried every hour while it is open, reaches the phone once, and never after it was answered', async () => {
    for (const answered of [false, true]) {
      const x = await rig()
      x.fake.replyAll(BUSY)
      // it answers no ping, so the relay drops it within minutes: the retries need no Mac
      const b = await silentBridge(x.r, x.r.bridgeKey)
      const at = (ms: number) => new Date(x.clock.now() + ms).toISOString()
      const card = buildCard({ thread_id: 'general', created_at: at(0), expires_at: at(24 * HOUR) })
      b.send(mkFrame('card.create', { card }))
      const sends = () => x.fake.requests.filter((q) => JSON.stringify(q.body).includes(card.id)).length
      const owed = () => x.store.getState(`needs_you_owed:${card.id}`)
      await waitFor(() => owed() !== null, t(5000), 'the refused first push')
      const hours = async (n: number) => {
        for (let i = 0; i < n * 60; i++) {
          const before = owed()
          const due = before !== null && Number(before.split(':')[1]) <= x.clock.now() + MIN
          x.clock.advance(MIN)
          await new Promise((res) => setImmediate(res)) // the look that began ends before the next minute
          if (due) await waitFor(() => owed() !== before, t(5000), 'the next try')
        }
      }
      await hours(4)
      expect(sends()).toBe(5 + 3) // at once, after 1, 2, 4 and 8 minutes, then every hour
      x.fake.replyAll({ status: 200 })
      if (answered) x.store.setCardState(card.id, { state: 'resolved' })
      await hours(5)
      expect(sends()).toBe(8 + (answered ? 0 : 1))
      expect(owed()).toBeNull()
      expect(x.r.transport.sent.filter((s) => s.payload.talos.card_id === card.id)).toHaveLength(1)
    }
  })
})
