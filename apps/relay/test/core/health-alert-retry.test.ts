// The alerts about the Mac reach a phone that was offline or refused at first: they live long enough and are tried again (#2408).
// Real relay, real watchdog, fake clock.
import { createDeviceKey, pushTtlSeconds } from '@talos-app/protocol'
import { buildCard, fakeClock, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit, silentBridge } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
const HOUR = 3_600_000
/** Until when the stub push service refuses. */
let refuse = 0
const SUB = { endpoint: 'https://push.example.com/send/week', keys: { p256dh: 'a', auth: 'b' } }
let relay: TestRelay | null = null
let apns: FakeApns | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
  await apns?.close()
  apns = null
})

async function world(refuseUntil: number, over: Partial<Parameters<typeof startTestRelay>[0]> = {}) {
  refuse = refuseUntil
  const clock = fakeClock('2026-10-29T12:00:00.000Z')
  relay = await startTestRelay({ clock, ...over })
  const r = relay
  r.runtime.store.putSub(SUB)
  const bridge = await kit(r).bridge({ autoReply: false }).connect()
  const tried: Array<{ body: string; at: number; ok: boolean; ttl: number; tag?: string | undefined }> = []
  r.transport.send = async (_s, payload, o) => {
    const ok = clock.now() >= refuse
    tried.push({
      body: payload.notification.body,
      at: clock.now(),
      ok,
      ttl: pushTtlSeconds(payload, o?.secondsLeft),
      tag: payload.notification.tag,
    })
    return { ok, gone: false }
  }
  return { r, clock, bridge, tried }
}

/** An iPhone beside the browser, whose push server (a local stand-in) refuses everything. */
async function refusingPhone() {
  const key = testKey()
  const fake = await startFakeApns(key.publicKey)
  apns = fake
  fake.replyAll({ status: 503, reason: 'ServiceUnavailable' })
  const clock = fakeClock('2026-10-29T12:00:00.000Z')
  const env = {
    APNS_KEY_ID: 'KEYID12345',
    APNS_TEAM_ID: 'TEAMID1234',
    APNS_KEY_P8: key.p8,
    APNS_BUNDLE_ID: 'com.example.talos',
  }
  relay = await startTestRelay({ clock, env, apnsAuthority: () => fake.url })
  const r = relay
  const dev = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', clock.now())
  r.runtime.store.putPushDevice({ deviceId: dev.deviceId, token: 'a'.repeat(64), env: 'sandbox' })
  r.runtime.store.putSub(SUB)
  // The clock moves on only when every send has its answer: a jump past the send deadline would turn an accepted push into a refused one.
  const push = r.runtime.push as unknown as { run(...a: unknown[]): Promise<unknown> }
  const run = push.run.bind(push)
  let busy = 0
  push.run = async (...a) => {
    busy++
    try {
      return await run(...a)
    } finally {
      busy--
    }
  }
  const settled = async () => {
    await sleep(5) // timing-ok: lets a send that a timer just started begin
    await waitFor(() => busy === 0, 10_000, 'the answers to every send')
    await sleep(1) // timing-ok: lets the caller write down what it heard
  }
  const minutes = async (n: number, step = 1) => {
    for (let m = 0; m < n; m += step) {
      clock.jump(step * 60_000)
      await settled()
    }
  }
  return { r, clock, fake, minutes, settled }
}

describe('the alerts about the Mac', () => {
  it('a browser takes "stopped" and the iPhone does not: the phone is tried until it does, and the browser rings once', async () => {
    const { r, clock, fake, minutes } = await refusingPhone()
    const bridge = await kit(r).bridge({ autoReply: false }).connect()
    await bridge.close()
    await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
    clock.jump(6 * 60_000)
    await waitFor(() => fake.requests.length === 1, 3000, 'first try')
    await minutes(20)
    expect(fake.requests).toHaveLength(5) // after 1, 2, 4 and 8 minutes
    await minutes(5 * 60, 10)
    expect(fake.requests).toHaveLength(10) // then once an hour
    fake.replyAll({ status: 200 })
    await minutes(3 * 24 * 60, 30)
    expect(fake.requests).toHaveLength(11) // taken: told once, then quiet
    expect(r.transport.sent).toHaveLength(1)
  })

  it('a card that needs you: only the iPhone that refused it is tried again, and nothing is left once it has it', async () => {
    const { r, clock, fake, minutes, settled } = await refusingPhone()
    const b = await silentBridge(r, r.bridgeKey)
    const at = (ms: number) => new Date(clock.now() + ms).toISOString()
    const card = buildCard({ thread_id: 'general', created_at: at(0), expires_at: at(HOUR) })
    const took = () => r.runtime.store.stateKeys('push_took:card:')
    const rang = () => r.transport.sent.filter((x) => x.payload.talos.card_id === card.id).length
    b.send(mkFrame('card.create', { card }))
    await waitFor(() => r.runtime.store.getState(`needs_you_owed:${card.id}`) !== null, 3000, 'the refused push')
    expect([rang(), took().length]).toEqual([1, 1])
    await b.close()
    await settled()
    await minutes(2)
    expect(fake.requests).toHaveLength(2)
    fake.replyAll({ status: 200 })
    await minutes(2)
    expect([rang(), fake.requests.length, took()]).toEqual([1, 3, []])
  })

  it('a card answered while its push is still owed leaves nothing behind', async () => {
    const { r, clock, minutes, settled } = await refusingPhone()
    const b = await silentBridge(r, r.bridgeKey)
    const at = (ms: number) => new Date(clock.now() + ms).toISOString()
    const card = buildCard({ thread_id: 'general', created_at: at(0), expires_at: at(HOUR) })
    b.send(mkFrame('card.create', { card }))
    await waitFor(() => r.runtime.store.getState(`needs_you_owed:${card.id}`) !== null, 3000, 'the refused push')
    await b.close()
    await settled()
    r.relay.services.db.prepare('delete from core_cards where card_id = ?').run(card.id)
    await minutes(1)
    expect(r.runtime.store.stateKeys('push_took:card:')).toEqual([])
  })

  it('a bridge that only comes up for seconds is not "back", and is not "stopped" once more', async () => {
    const { r, clock, bridge, tried } = await world(0)
    await bridge.close()
    await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
    clock.jump(6 * 60_000)
    await waitFor(() => tried.length === 1, 3000, 'stopped')
    for (let i = 0; i < 12; i++) {
      const b = await kit(r).bridge({ autoReply: false }).connect()
      await advance(clock, 40_000)
      await b.close()
      await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'gone again')
      await advance(clock, 14 * 60_000, 60_000)
    }
    expect(tried.map((x) => x.body.replace(/^.*Mac /, ''))).toEqual(['session stopped'])
  })

  it('nobody takes it: tried after 1, 2, 4 and 8 minutes, then once an hour; the next outage starts afresh', async () => {
    const { r, clock, bridge, tried } = await world(Number.POSITIVE_INFINITY)
    const minutes = async (n: number) => {
      for (let m = 0; m < n; m++) {
        clock.jump(60_000)
        await sleep(5) // timing-ok: lets the push promise settle between minutes
      }
    }
    /** Minutes from the first try of this outage to each one. */
    const at = () => tried.map((x) => Math.round((x.at - (tried[0]?.at ?? 0)) / 60_000))
    await bridge.close()
    await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
    await minutes(150)
    const [first, ...later] = at()
    expect([first, ...later.slice(0, 4)]).toEqual([0, 1, 3, 7, 15])
    expect(later.slice(4)).toEqual([75, 135])

    const again = await kit(r).bridge({ autoReply: false }).connect()
    await advance(clock, 160_000)
    await again.close()
    await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'gone again')
    tried.length = 0
    await minutes(10)
    expect(at().slice(0, 3)).toEqual([0, 1, 3])
  })

  it('a phone without signal for a flight still gets it: kept longer than an hour, or sent again', async () => {
    const { r, clock, bridge, tried } = await world(0)
    await bridge.close()
    await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
    clock.jump(6 * 60_000)
    await waitFor(() => tried.length === 1, 3000, 'the push')
    for (let h = 0; h < 6 * 24; h++) {
      clock.jump(HOUR)
      await sleep(5) // timing-ok: as above
    }
    const flightEnd = (tried[0]?.at ?? 0) + 10 * HOUR
    const reach = tried.filter((x) => x.at + x.ttl * 1000 >= flightEnd)
    expect(reach.length, `sent: ${JSON.stringify(tried)}`).toBeGreaterThan(0)
  })
})
