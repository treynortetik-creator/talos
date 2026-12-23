// "A session is waiting on you" beside an open card in the same thread, through the real relay (hub, store, CorePush, SessionWait):
// a card covers the wait only when it was made for it and the owner was really told of it.
import { type AgentConfigT, createDeviceKey } from '@talos-app/protocol'
import { t as budget, fakeClock, sleep, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { advanceHeard, kit } from '../core/helpers.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'

const T0 = Date.parse('2026-11-13T17:00:00.000Z')
const MIN = 60_000
const WAITING = 'A session in General is waiting on you'
const CARD = 'Needs you in General'
const TOKEN = 'a'.repeat(64)
let r: TestRelay
let apns: FakeApns | undefined
afterEach(async () => {
  await r.stop()
  await apns?.close()
  apns = undefined
})

/** `phone`: an iPhone beside the browser, with a local stand-in for Apple's push server. */
async function start(quiet = { start: '03:00', end: '04:00' }, phone = false) {
  const clock = fakeClock(new Date(T0).toISOString())
  if (phone) {
    const key = testKey()
    const fake = await startFakeApns(key.publicKey)
    apns = fake
    const env = {
      APNS_KEY_ID: 'KEYID12345',
      APNS_TEAM_ID: 'TEAMID1234',
      APNS_KEY_P8: key.p8,
      APNS_BUNDLE_ID: 'com.example.talos',
    }
    r = await startTestRelay({ clock, env, apnsAuthority: () => fake.url })
    const dev = await createDeviceKey()
    r.relay.services.db
      .prepare(
        'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
      )
      .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', clock.now())
    r.runtime.store.putPushDevice({ deviceId: dev.deviceId, token: TOKEN, env: 'sandbox' })
  } else r = await startTestRelay({ clock })
  r.runtime.store.putSub({ endpoint: 'https://push.example.com/send/wait-cards', keys: { p256dh: 'a', auth: 'b' } })
  const b = await kit(r).bridge({ autoReply: false }).connect()
  const config = { ...DEFAULT_AGENT_CONFIG, timezone: 'Etc/UTC', quiet_window: quiet, rev: 2 } as AgentConfigT
  b.send({ type: 'config.sync', config, rev: 2 })
  await waitFor(() => r.runtime.hub.agentConfig()?.rev === 2, 3000, 'config')
  const bodies = () => r.transport.sent.map((s) => s.payload.notification.body)
  /** Main has waited since `since`; the Mac says so now and the clock then runs on for `min` minutes. */
  const waits = async (since: number, min: number) => {
    b.send({
      type: 'workers.status',
      status: {
        supported: true,
        supervisor_online: true,
        threads: [],
        main_needs_you: { kind: 'not answering', since: new Date(since).toISOString() },
        governor: { state: 'ok' },
        at: new Date(clock.now()).toISOString(),
      },
    } as never)
    await advanceHeard(clock, min * MIN, [r])
    await sleep(budget(50)) // a push still on its way would have gone by now
  }
  const card = async () => {
    const made = b.createCard({
      thread_id: 'general',
      title: 'Weekly newsletter draft',
      created_at: new Date(clock.now()).toISOString(),
      expires_at: new Date(clock.now() + 24 * 60 * MIN).toISOString(),
    })
    await waitFor(() => r.runtime.store.getCard(made.id) !== null, 3000, 'the card')
    await sleep(budget(50))
    return made
  }
  /** What was sent to the iPhone, taken or not. */
  const toPhone = () => (apns?.requests ?? []).map((q) => JSON.stringify(q.body))
  return { clock, b, bodies, waits, card, toPhone }
}

describe('a waiting session and an open card in its thread', () => {
  it('a card from hours before the wait does not silence it', async () => {
    const { clock, bodies, waits, card } = await start()
    await card()
    await advanceHeard(clock, 60 * MIN, [r])
    expect(bodies()).toEqual([CARD])
    await waits(clock.now(), 12)
    expect(bodies()).toEqual([CARD, WAITING])
  })

  it('a card made for this wait is its push: no second one, also when the Mac notices the wait 20 seconds after the card', async () => {
    const { clock, bodies, waits, card } = await start()
    await card()
    await advanceHeard(clock, 20_000, [r])
    await waits(clock.now(), 14)
    expect(bodies()).toEqual([CARD])
  })

  it('a card the browser took and the iPhone refused does not count: the wait is told', async () => {
    const { clock, waits, card, toPhone } = await start(undefined, true)
    apns?.replyAll({ status: 503, reason: 'ServiceUnavailable' })
    const since = clock.now()
    await waits(since, 1)
    await card()
    await waits(since, 12)
    expect(toPhone().filter((s) => s.includes(WAITING)).length).toBeGreaterThan(0)
  })
})
