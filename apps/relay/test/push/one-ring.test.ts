// One event rings a device once: when only the phone refused a push, trying again leaves the browser that took it alone. Real CorePush, real
// store, real HTTP/2 sender against a local stand-in for Apple; only the browser's transport records instead of sending.
import { createDeviceKey, type WorkersStatusT } from '@talos-app/protocol'
import { buildCard, fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CardReminder } from '../../src/core/card-reminder.ts'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { CorePush, NoopTransport } from '../../src/core/push.ts'
import { apnsCollapseId, createApnsSender } from '../../src/core/push-apns.ts'
import { BAD_TOKEN_SENDS } from '../../src/core/push-took.ts'
import { holdForSummary, QuietSummary, readQuietHeld } from '../../src/core/quiet-summary.ts'
import { SessionWait } from '../../src/core/session-wait.ts'
import type { Logger } from '../../src/services.ts'
import { startTestRelay } from '../core/harness.ts'
import { startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: t(30_000) })
const key = testKey()
const MIN = 60_000
const log = { debug() {}, info() {}, warn() {}, error() {}, child: () => log } as unknown as Logger
const BUSY = { status: 503, reason: 'ServiceUnavailable' }
const BAD = { status: 400, reason: 'BadDeviceToken' }

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function rig(o: { ntfy?: () => boolean } = {}) {
  const fake = await startFakeApns(key.publicKey)
  cleanups.push(() => fake.close())
  const clock = fakeClock('2026-10-31T15:00:00.000Z')
  const r = await startTestRelay({ clock })
  cleanups.push(() => r.stop())
  const store = r.runtime.store
  const phone = async (letter: string) => {
    const dev = await createDeviceKey()
    r.relay.services.db
      .prepare(
        'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
      )
      .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', clock.now())
    store.putPushDevice({ deviceId: dev.deviceId, token: letter.repeat(64), env: 'sandbox' })
  }
  await phone('a')
  store.putSub({ endpoint: 'https://push.example/one', keys: { p256dh: 'a', auth: 'b' } })
  const web = new NoopTransport()
  const push = new CorePush({
    store,
    clock,
    log,
    transport: web,
    config: () => DEFAULT_AGENT_CONFIG,
    ...(o.ntfy ? { ntfy: { send: async () => o.ntfy?.() ?? false } as never } : {}),
    apns: createApnsSender({
      collapseKey: 'relay-one',
      config: { keyId: 'KEYID12345', teamId: 'TEAMID1234', keyP8: key.p8, bundleId: 'com.example.talos' },
      clock,
      log,
      authority: () => fake.url,
    }),
  })
  const minutes = async (n: number, look: () => Promise<void>) => {
    for (let i = 0; i < n; i++) {
      clock.advance(MIN)
      await look()
    }
  }
  return { fake, clock, store, web, push, phone, minutes }
}
type Rig = Awaited<ReturnType<typeof rig>>

function waits(x: Rig) {
  const w = new SessionWait({ store: x.store, clock: x.clock, log, push: x.push, config: () => DEFAULT_AGENT_CONFIG })
  w.start()
  cleanups.push(() => w.stop())
  const began = (minAgo: number) => new Date(x.clock.now() - minAgo * MIN).toISOString()
  const show = async (since: Record<string, string>) => {
    w.update({
      supported: true,
      supervisor_online: true,
      threads: Object.entries(since).map(([thread_id, s]) => ({
        thread_id,
        state: 'live',
        needs_you: { kind: 'trust this folder', since: s },
      })),
      governor: { state: 'ok' },
      at: new Date(x.clock.now()).toISOString(),
    } as WorkersStatusT)
    await w.tick()
  }
  return { began, show, look: () => w.tick() }
}
const left = (x: Rig) => x.store.stateKeys('push_took:')

describe('one event rings a device once', () => {
  it('a waiting session: Apple refuses twice, the phone gets the third try, the browser rang once', async () => {
    const x = await rig()
    x.fake.replyAll(BUSY)
    const s = waits(x)
    await s.show({ trip: s.began(11) })
    await x.minutes(1, s.look)
    expect(x.fake.requests).toHaveLength(2)
    x.fake.replyAll({ status: 200 })
    await x.minutes(30, s.look)
    expect(x.fake.requests).toHaveLength(3)
    expect(x.web.sent).toHaveLength(1)
    expect(left(x)).toEqual([])
  })

  it('of two phones the one that took it is not rung again', async () => {
    const x = await rig()
    await x.phone('c')
    x.fake.reply('a'.repeat(64), BUSY)
    const events = ['e']
    await x.push.notifyCounted({ template: 'session_waiting', thread_id: 'general' }, { events })
    const again = await x.push.notifyCounted({ template: 'session_waiting', thread_id: 'general' }, { events })
    expect(x.fake.requests.map((r) => r.token[0]).sort()).toEqual(['a', 'a', 'c'])
    expect(again).toMatchObject({ sent: 3, ok: 2, native: { sent: 2, ok: 1 } })
  })

  it('the summary after the quiet window: the same, and the next one rings everyone', async () => {
    const x = await rig()
    x.fake.replyAll(BUSY)
    const q = new QuietSummary({
      store: x.store,
      clock: x.clock,
      log,
      push: x.push,
      config: () => DEFAULT_AGENT_CONFIG,
    })
    cleanups.push(() => q.stop())
    holdForSummary(x.store, { template: 'reply' }, DEFAULT_AGENT_CONFIG)
    q.start()
    await q.tick()
    await x.minutes(2, () => q.tick())
    x.fake.replyAll({ status: 200 })
    await x.minutes(10, () => q.tick())
    expect(x.web.sent).toHaveLength(1)
    expect(left(x)).toEqual([])
    holdForSummary(x.store, { template: 'reply' }, DEFAULT_AGENT_CONFIG)
    await x.minutes(1, () => q.tick())
    expect(x.web.sent).toHaveLength(2)
  })
})

describe('a phone that Apple cannot reach for longer than a few tries', () => {
  it('still gets the summary, and the reminder that a card expires soon, once each', async () => {
    const x = await rig()
    x.fake.replyAll(BUSY)
    // a clock of their own, moved by hand: the test relay's own summary and reminder (on `x.clock`) stay still
    let now = x.clock.now()
    const clock = { now: () => now, setTimeout: () => 0, clearTimeout: () => {} }
    const d = { store: x.store, clock, log, push: x.push, config: () => DEFAULT_AGENT_CONFIG }
    const q = new QuietSummary(d)
    const c = new CardReminder(d)
    cleanups.push(
      () => q.stop(),
      () => c.stop(),
    )
    const minutes = async (n: number) => {
      for (let i = 0; i < n; i++) {
        now += MIN
        await q.tick()
        await c.tick()
      }
    }
    holdForSummary(x.store, { template: 'reply' }, DEFAULT_AGENT_CONFIG)
    const card = buildCard({
      thread_id: 'general',
      title: 'Send it',
      created_at: new Date(now - 180 * MIN).toISOString(),
      expires_at: new Date(now + 60 * MIN).toISOString(),
    })
    x.store.putCard(card)
    q.start()
    c.start()
    await waitFor(
      () => readQuietHeld(x.store).tries === 1 && x.store.getState(`card_reminded:${card.id}`) !== null,
      3000,
      'the first refused sends',
    )
    await minutes(40)
    const refused = x.fake.requests.length
    expect(refused).toBeLessThan(15)
    x.fake.replyAll({ status: 200 })
    const taken = () => x.fake.requests.slice(refused).map((r) => r.collapseId)
    await minutes(15)
    const id = (tag: string) => apnsCollapseId('relay-one', tag)
    expect(taken()).toEqual([id(`card:${card.id}`)])
    await minutes(60)
    expect(taken()).toEqual([id(`card:${card.id}`), id('quiet-summary')])
    expect(x.web.sent).toHaveLength(2)
    expect(x.store.stateKeys('push_took:')).toEqual([])
  })
})

describe('a phone whose token Apple keeps calling bad', () => {
  it('stops being waited for after a few waits, is still tried, and counts again once it gets through', async () => {
    const x = await rig()
    x.fake.replyAll(BAD)
    const ring = () => x.push.notifyCounted({ template: 'session_waiting', thread_id: 'general' })
    for (let i = 1; i < BAD_TOKEN_SENDS; i++) expect((await ring())?.native).toEqual({ sent: 1, ok: 0 })
    expect(await ring()).toMatchObject({ sent: 2, ok: 1, native: { sent: 0, ok: 0 } })
    const s = waits(x)
    const before = x.fake.requests.length
    await s.show({ trip: s.began(11) })
    await x.minutes(40, s.look)
    expect(x.fake.requests).toHaveLength(before + 1) // tried once for the new wait, not five times
    x.fake.replyAll({ status: 200 })
    expect((await ring())?.native).toEqual({ sent: 1, ok: 1 })
    x.fake.replyAll(BAD)
    expect((await ring())?.native).toEqual({ sent: 1, ok: 0 })
  })
})
