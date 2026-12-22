// The alerts about the Mac reach a phone that was offline or refused at first: they live long enough and are tried again (#2408).
// Real relay, real watchdog, fake clock.
import { createDeviceKey, DISK_LOW_BYTES, type HealthBeatT, pushTtlSeconds } from '@talos-app/protocol'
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

  it('"Mac is back" that only a browser takes: the browser rings once, the phone gets it when it can', async () => {
    const { r, clock, fake, minutes } = await refusingPhone()
    fake.replyAll({ status: 200 })
    const bridge = await kit(r).bridge({ autoReply: false }).connect()
    await bridge.close()
    await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
    clock.jump(6 * 60_000)
    await waitFor(() => fake.requests.length === 1, 3000, 'stopped')
    fake.replyAll({ status: 503, reason: 'ServiceUnavailable' })
    vi.spyOn(r.relay.services.bus, 'bridgeOnline').mockReturnValue(true) // three days online without a socket to keep alive
    await minutes(24 * 60, 10)
    fake.replyAll({ status: 200 })
    const before = fake.requests.length
    await minutes(24 * 60, 10)
    const backs = r.transport.sent.filter((x) => x.payload.notification.body.includes('is back'))
    expect(backs).toHaveLength(1)
    expect(fake.requests).toHaveLength(before + 1)
  })

  it('"your messages have not reached": the phone is tried again, the browser that took it rings once an episode', async () => {
    const { r, clock, fake } = await refusingPhone()
    const app = await kit(r).connectedApp({ visible: false })
    const sent = await app.sendMessage('general', 'are you there')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    clock.set(clock.now() + 6 * 24 * HOUR)
    for (let h = 0; h < 5; h++) {
      const before = fake.requests.length
      r.runtime.hub.sweep()
      if (h === 0 || h === 1 || h === 3) await waitFor(() => fake.requests.length > before, 3000, `try at hour ${h}`)
      await sleep(30) // timing-ok: lets the answer reach the warning's own bookkeeping
      clock.set(clock.now() + HOUR)
    }
    const warned = r.transport.sent.filter((x) => x.payload.notification.body.includes('have not reached'))
    expect(warned).toHaveLength(1)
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

  it('"stopped" goes on hourly for a phone with a bad token: the browser that took it may be on the Mac that is gone', async () => {
    const { r, fake, minutes } = await refusingPhone()
    fake.replyAll({ status: 400, reason: 'BadDeviceToken' })
    const bridge = await kit(r).bridge({ autoReply: false }).connect()
    await bridge.close()
    await minutes(24 * 60, 10)
    const before = fake.requests.length
    expect(before).toBeGreaterThan(20)
    fake.replyAll({ status: 200 })
    await minutes(5 * 60, 10)
    expect([fake.requests.length, r.transport.sent.length]).toEqual([before + 1, 1])
  })

  it('a phone that refuses everything does not switch off the gap between two outages', async () => {
    const { r, clock, minutes } = await refusingPhone()
    const online = vi.spyOn(r.relay.services.bus, 'bridgeOnline')
    const stopped = () => r.transport.sent.filter((x) => x.payload.notification.body.includes('stopped')).length
    const outage = async (gone: number) => {
      r.runtime.store.setState('bridge_last_seen', String(clock.now()))
      online.mockReturnValue(false)
      await minutes(gone)
      online.mockReturnValue(true)
      await minutes(3)
    }
    online.mockReturnValue(true)
    await minutes(1)
    await outage(6)
    const first = stopped()
    expect(first).toBeGreaterThan(0)
    for (let i = 0; i < 5; i++) await outage(6)
    expect(stopped()).toBe(first)
  })

  it('"back" after a new outage does not wait out the hour an earlier refused "back" had left', async () => {
    const { r, clock, bridge, tried } = await world(0)
    const minutes = async (n: number) => {
      for (let m = 0; m < n; m++) {
        clock.jump(60_000)
        await sleep(5) // timing-ok: lets a send settle between minutes
      }
    }
    await bridge.close()
    await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
    await minutes(7)
    const online = vi.spyOn(r.relay.services.bus, 'bridgeOnline').mockReturnValue(true)
    refuse = Number.POSITIVE_INFINITY
    await minutes(145) // "back" is refused all along: the last try was minutes ago, the next is most of an hour away
    expect(tried.at(-1)?.body).toContain('is back')
    r.runtime.store.setState('bridge_last_seen', String(clock.now()))
    online.mockReturnValue(false)
    refuse = 0
    await minutes(7)
    expect(tried.at(-1)?.body).toContain('stopped')
    online.mockReturnValue(true)
    await minutes(4)
    expect(tried.at(-1)?.body).toContain('is back')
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

  it('ntfy took it: told, no more tries', async () => {
    let hits = 0
    const { r, bridge, clock, tried } = await world(Number.POSITIVE_INFINITY, {
      env: { ALERT_NTFY_URL: 'https://ntfy.example.com/topic' },
      ntfyFetch: async () => {
        hits++
        return new Response('ok')
      },
    })
    await bridge.close()
    await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
    clock.jump(6 * 60_000)
    await waitFor(() => hits === 1, 3000, 'ntfy')
    for (let m = 0; m < 90; m++) {
      clock.jump(60_000)
      await sleep(5) // timing-ok: lets a send settle between minutes
    }
    expect([hits, tried.length]).toEqual([1, 1])
  })

  it('"mod stopped reporting" refused is sent again, with the same waits', async () => {
    const start = Date.parse('2026-10-29T12:00:00.000Z')
    const { clock, bridge, tried } = await world(start + 16 * 60_000)
    for (let i = 0; i < 25; i++) {
      bridge.send({
        type: 'health.beat',
        beat: {
          bridge: { version: '0.4.1', started_at: new Date(start).toISOString() },
          mod: { state: 'quiet', last_seen: new Date(start).toISOString(), expected: true },
          tts: true,
          sqlite: { fts5: true },
        },
      })
      await advance(clock, 60_000)
    }
    expect(tried.every((x) => x.body.includes('mod stopped'))).toBe(true)
    expect(tried.map((x) => x.ok)).toEqual([false, false, false, true]) // after 1, 2 and 4 minutes, not at every look
  })

  it('"Mac is back" refused once is sent again, and replaces "stopped" on the phone', async () => {
    const { r, clock, bridge, tried } = await world(0)
    await bridge.close()
    await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
    clock.jump(6 * 60_000)
    await waitFor(() => tried.length === 1, 3000, 'stopped')
    refuse = clock.now() + 2 * 60_000
    refuse += 2 * 60_000 // it is only sent once the connection has lasted
    await kit(r).bridge({ autoReply: false }).connect()
    await advance(clock, 140_000)
    await waitFor(() => tried.length === 2, 3000, 'back, refused')
    await advance(clock, 4 * 60_000)
    expect(tried.map((x) => [x.body.replace(/^.*Mac /, ''), x.ok, x.tag])).toEqual([
      ['session stopped', true, 'mac'],
      ['is back', false, 'mac'],
      ['is back', false, 'mac'],
      ['is back', true, 'mac'],
    ])
    expect(tried.at(-1)?.ttl).toBe(tried[0]?.ttl)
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

  it('refused once by the push service, it is sent again while the Mac is still gone', async () => {
    const start = Date.parse('2026-10-29T12:00:00.000Z')
    const { r, clock, bridge, tried } = await world(start + 30 * 60_000) // the push service is down for half an hour
    await bridge.close()
    await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
    clock.jump(6 * 60_000)
    await waitFor(() => tried.length === 1, 3000, 'first try')
    expect(tried[0]?.ok).toBe(false)
    for (let h = 0; h < 6 * 24; h++) {
      clock.jump(HOUR)
      await sleep(5) // timing-ok: lets the push promises settle between hours
    }
    const stopped = tried.filter((x) => x.body.includes('Mac session stopped'))
    expect(
      stopped.some((x) => x.ok),
      `tries in 6 days: ${JSON.stringify(stopped)}`,
    ).toBe(true)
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

  it('disk_low refused once it is sent again while the disk is still low', async () => {
    const start = Date.parse('2026-10-29T12:00:00.000Z')
    const { clock, bridge, tried } = await world(start + 5 * 60_000)
    const beat = async () => {
      const b: HealthBeatT = {
        bridge: { version: '0.4.1', started_at: new Date(start).toISOString() },
        mod: { state: 'alive', last_seen: new Date(clock.now()).toISOString(), expected: true },
        tts: true,
        sqlite: { fts5: true },
        disk_free_bytes: DISK_LOW_BYTES / 2,
      }
      bridge.send({ type: 'health.beat', beat: b })
      const nonce = `n${Math.random().toString(36).slice(2, 10)}`
      bridge.send({ type: 'ping', nonce })
      await bridge.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in' })
    }
    await beat()
    await advance(clock, 20_000)
    await waitFor(() => tried.length === 1, 5000, 'first disk_low')
    for (let i = 0; i < 20; i++) {
      await beat()
      await advance(clock, 60_000)
    }
    expect(clock.now()).toBeGreaterThan(start + 15 * 60_000)
    expect(tried.map((x) => x.ok)).toEqual([false, false, false, true]) // after 1, 2 and 4 minutes, not at every look
  })
})
