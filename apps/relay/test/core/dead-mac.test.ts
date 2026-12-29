import { bindingFrom, payloadHash } from '@talos-app/protocol'
import { fakeClock, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { handled, kit, silentBridge } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) }) // a test whose waits add up higher (the relay and sockets it starts, each testkit wait at x3) says so itself
const DAY = 86_400_000
const SUB = { endpoint: 'https://push.example.com/send/dead-mac', keys: { p256dh: 'a', auth: 'b' } }

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const warnings = (r: TestRelay) =>
  r.transport.sent.map((s) => s.payload.notification.body).filter((b) => b.includes('Your messages have not reached'))

async function world(log?: Logger) {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock: c, ...(log ? { log } : {}) })
  const r = relay
  r.runtime.store.putSub(SUB)
  const k = kit(r)
  const app = await k.connectedApp({ visible: false })
  return { c, r, k, app }
}

describe('D38 a message to a dead Mac', () => {
  it(
    'a message the Mac took but never pushed into Claude warns at day 6 and ends with a not_delivered receipt',
    async () => {
      const { c, r, k, app } = await world()
      const bridge = await k
        .bridge({
          pinnedDevices: { [app.device.deviceId]: app.device.publicJwk },
          consume: 'manual',
          verifyOwner: false,
        })
        .connect()
      // the Mac has pushed an earlier message, which is how the relay learns it acks in two stages
      const earlier = await app.sendMessage('general', 'pushed through')
      await bridge.expectFrame('message', (f) => f.id === earlier.id, { direction: 'in' })
      expect(bridge.consume(String(earlier.id))).toBe(true)
      await waitFor(() => r.runtime.store.outboxRow(String(earlier.id)) === undefined, 5000, 'earlier consumed')

      const start = c.now()
      const stuck = await app.sendMessage('general', 'taken but stuck')
      await bridge.expectFrame('message', (f) => f.id === stuck.id, { direction: 'in' })
      await waitFor(() => r.runtime.store.outboxRow(String(stuck.id))?.delivered === 1, 5000, 'delivered, not consumed')
      await bridge.close() // the Mac dies holding it
      await waitFor(() => !r.runtime.hub.bridgeOnline(), 5000, 'bridge gone')

      c.set(start + 5 * DAY + 23 * 3_600_000)
      r.runtime.hub.sweep()
      expect(warnings(r)).toHaveLength(0)
      c.set(start + 6 * DAY + 3_600_000)
      r.runtime.hub.sweep()
      await waitFor(() => warnings(r).length === 1, 5000, 'the day-6 push')

      c.set(start + 8 * DAY)
      r.runtime.hub.sweep()
      expect(r.runtime.store.outboxDepth()).toBe(0)
      const got = await app.expectFrame('receipt', (f) => f.message_id === stuck.client_msg_id, { direction: 'in' })
      expect(got.state).toBe('not_delivered')
      expect(r.runtime.store.getMeta(String(stuck.client_msg_id)).receipt).toBe('not_delivered')
      expect(r.runtime.store.getMeta(String(earlier.client_msg_id)).receipt).not.toBe('not_delivered')
      r.runtime.hub.sweep() // once per frame
      expect(app.rec.of('receipt', 'in').filter((f) => f.state === 'not_delivered')).toHaveLength(1)
    },
    t(75_000),
  )

  // #1609: the Mac sends its receipts after the hand-over and its `consumed` ack after those: a socket that drops between
  // the two leaves a frame that looks taken and unconfirmed, though the agent has it
  it.each(['delivered', 'seen'] as const)(
    'a message whose receipts reached `%s` keeps its receipt, with no push, though `consumed` was lost',
    async (last) => {
      const { c, r, app } = await world()
      const mac = await silentBridge(r, r.bridgeKey)
      const earlier = await app.sendMessage('general', 'first')
      await mac.reaches('message', String(earlier.id), 1)
      mac.ack(String(earlier.id), 'consumed') // the relay learns this Mac acks in two stages
      await mac.sync()
      const start = c.now()
      const sent = await app.sendMessage('general', 'second')
      await mac.reaches('message', String(sent.id), 1)
      mac.ack(String(sent.id), 'delivered')
      // two days on, so the receipt is still inside retention when the frame runs out: the sweep drops older meta rows
      c.set(start + 2 * DAY)
      for (const state of last === 'seen' ? ['delivered', 'seen'] : ['delivered'])
        mac.send(mkFrame('receipt', { message_id: sent.client_msg_id, state }))
      await mac.sync()
      await mac.close()
      await waitFor(() => !r.runtime.hub.bridgeOnline(), 5000, 'bridge gone')

      c.set(start + 6 * DAY + 3_600_000)
      r.runtime.hub.sweep()
      c.set(start + 8 * DAY)
      r.runtime.hub.sweep()
      expect(r.runtime.store.outboxDepth()).toBe(0)
      expect(r.runtime.store.getMeta(String(sent.client_msg_id)).receipt).toBe(last)
      await handled(app)
      expect(app.rec.of('receipt', 'in').filter((f) => f.state === 'not_delivered')).toHaveLength(0)
      expect(warnings(r)).toHaveLength(0)
    },
    t(40_000),
  )

  it('one whose thread was deleted meanwhile: the default thread gets a line with the words', async () => {
    const { c, r, app } = await world()
    const store = r.runtime.store
    await app.sendMessage('general', 'first')
    const sent = await app.sendMessage('trip', 'Take the 9:40')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    c.set(c.now() + 8 * DAY)
    r.runtime.hub.sweep()
    const row = await app.expectFrame('message.stored', (f) => f.message.author === 'system', { direction: 'in' })
    expect(row.message.thread_id).toBe('general')
    expect(row.message.text).toMatch(/^A message never reached your Mac.*Take the 9:40$/s)
    expect(store.getMeta(String(sent.client_msg_id)).receipt).toBe('not_delivered')
    await handled(app)
    // the message in the thread that is still there keeps its receipt alone
    expect(
      app.rec.of('message.stored', 'in').filter((f) => (f.message as { author?: string }).author === 'system'),
    ).toHaveLength(1)
  })
})

it('an answer to a card that never reached the Mac puts back the needs_you it ended (#2415)', async () => {
  const { c, r, k, app } = await world()
  const bridge = await k
    .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, consume: 'manual', verifyOwner: false })
    .connect()
  const since = new Date(c.now()).toISOString()
  bridge.send({ type: 'status', thread_id: 'general', state: 'needs_you', label: 'Which hotel?', since })
  await app.expectFrame('status', (f) => f.state === 'needs_you')
  const card = bridge.createCard({ thread_id: 'general', title: 'Ship it?' })
  await app.expectFrame('card.create', (f) => f.card.id === card.id)
  await bridge.close()
  await waitFor(() => !r.runtime.hub.bridgeOnline(), 5000, 'bridge gone')
  const sent = await app.resolveCard(card, 'primary', payloadHash(bindingFrom(card)))
  await app.expectFrame('ack', (f) => f.ref === sent.id)
  expect(r.runtime.store.getStatus('general')?.state).toBe('idle')
  const from = app.rec.frames.length
  c.set(c.now() + 8 * DAY)
  r.runtime.hub.sweep()
  await app.expectFrame('status', (f) => f.state === 'needs_you' && f.since === since, { since: from })
  expect(r.runtime.store.getStatus('general')).toMatchObject({ state: 'needs_you', label: 'Which hotel?', since })
})

describe('the dead-Mac report is made once per frame', () => {
  it('recovers a not-delivered receipt after one failed expiry write', async () => {
    const { c, r, k, app } = await world()
    const sent = await app.sendMessage('general', 'still waiting')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    expect(r.runtime.store.outboxDepth()).toBe(1)
    const db = r.runtime.store.db
    db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON core_message_meta
      WHEN NEW.receipt = 'not_delivered' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`)
    c.set(c.now() + 8 * DAY)
    r.runtime.hub.sweep()
    db.exec('DROP TRIGGER fail_receipt')
    r.runtime.hub.sweep()
    expect(r.runtime.store.outboxDepth()).toBe(0)
    const back = await k.connectedApp()
    expect(back.rec.of('ready', 'in')[0]?.not_delivered).toContain(sent.client_msg_id)
  })
})
