// D38: a message sent to a Mac that never came back. The audit's probe (fake clock, 8 days: outbox 0, bridge received 0,
// receipt still `sent`) now ends with a `not_delivered` receipt that survives a reconnect, a plain system row for a settings
// change, and ONE push at day 6 per episode (the flag lives in the store, so a relay restart repeats nothing).
import { bindingFrom, NATIVE_ACT_TYPE, payloadHash } from '@talos-app/protocol'
import { type FakeApp, fakeClock, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit, silentBridge } from './helpers.ts'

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

/** Everything this app sent before this has been handled by the relay, and what the relay sent it before the answer has arrived: the relay answers one socket's frames in order. */
const handled = async (a: FakeApp) => {
  const nonce = `after-${Math.random().toString(36).slice(2, 10)}`
  a.send(mkFrame('ping', { nonce }))
  await a.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in' })
}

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
  it('8 days, no bridge: the outbox empties, the bridge never saw it, and the app is told it was not delivered', async () => {
    const { c, r, k, app } = await world()
    const sent = await app.sendMessage('general', 'are you there')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    const store = r.runtime.store

    c.set(c.now() + 6 * DAY)
    r.runtime.hub.sweep()
    // under 7 days nothing is reported: the Mac may still come back
    expect(store.getMeta(String(sent.client_msg_id)).receipt).toBeUndefined()
    expect(store.outboxDepth()).toBe(1)

    c.set(c.now() + 2 * DAY)
    r.runtime.hub.sweep()
    expect(store.outboxDepth()).toBe(0) // the probe's finding, unchanged: it is gone
    const got = await app.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id, { direction: 'in' })
    expect(got.state).toBe('not_delivered')
    expect(store.getMeta(String(sent.client_msg_id)).receipt).toBe('not_delivered')

    // a device that was away learns on its next ready, and a second sweep says nothing more
    const back = await k.connectedApp()
    expect(back.rec.of('ready', 'in')[0]?.not_delivered).toEqual([sent.client_msg_id])
    r.runtime.hub.sweep()
    expect(app.rec.of('receipt', 'in').filter((f) => f.state === 'not_delivered')).toHaveLength(1)
  })

  it('a message the Mac pushed into Claude is never reported', async () => {
    const { c, r, k, app } = await world()
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
      .connect()
    const sent = await app.sendMessage('general', 'hello')
    await bridge.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
    await waitFor(() => r.runtime.store.outboxRow(String(sent.id)) === undefined, 5000, 'consumed')
    c.set(c.now() + 8 * DAY)
    r.runtime.hub.sweep()
    expect(app.rec.of('receipt', 'in').filter((f) => f.state === 'not_delivered')).toHaveLength(0)
    expect(r.runtime.store.getMeta(String(sent.client_msg_id)).receipt).not.toBe('not_delivered')
  })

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

  it(
    'a bridge that has never pushed a frame (an older one that only says delivered) is not reported or warned about',
    async () => {
      const { c, r, k, app } = await world()
      const bridge = await k
        .bridge({
          pinnedDevices: { [app.device.deviceId]: app.device.publicJwk },
          consume: 'manual',
          verifyOwner: false,
        })
        .connect()
      const start = c.now()
      const sent = await app.sendMessage('general', 'taken by an older bridge')
      await bridge.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
      await waitFor(() => r.runtime.store.outboxRow(String(sent.id))?.delivered === 1, 5000, 'delivered')
      await bridge.close()
      await waitFor(() => !r.runtime.hub.bridgeOnline(), 5000, 'bridge gone')

      c.set(start + 6 * DAY + 3_600_000)
      r.runtime.hub.sweep()
      c.set(start + 8 * DAY)
      r.runtime.hub.sweep()
      expect(r.runtime.store.outboxDepth()).toBe(0)
      expect(warnings(r)).toHaveLength(0)
      await handled(app) // relay-side: the sweeps are done and the relay has answered the app's ping, so any receipt came before the pong
      await sleep(t(150))
      expect(app.rec.of('receipt', 'in').filter((f) => f.state === 'not_delivered')).toHaveLength(0)
      expect(r.runtime.store.getMeta(String(sent.client_msg_id)).receipt).not.toBe('not_delivered')
    },
    t(40_000),
  )

  it('short-lived frames (a device notice, a hook) are dropped without a word', async () => {
    const { c, r, app } = await world()
    await r.runtime.hub.toBridge({ type: 'device.revoked', device_id: 'dev_gone' }, { durable: true, ttl_s: 300 })
    expect(r.runtime.store.outboxDepth()).toBe(1)
    c.set(c.now() + 8 * DAY)
    r.runtime.hub.sweep()
    expect(r.runtime.store.outboxDepth()).toBe(0)
    await handled(app) // relay-side: a frame the relay did send would have come before the pong
    await sleep(t(150))
    expect(app.rec.of('receipt', 'in')).toHaveLength(0)
    expect(app.rec.of('message.stored', 'in')).toHaveLength(0)
    expect(warnings(r)).toHaveLength(0)
  })

  it(
    'a settings change and a card decision get a plain system row, not a receipt',
    async () => {
      const { c, r, k, app } = await world()
      const bridge = await k
        .bridge({
          pinnedDevices: { [app.device.deviceId]: app.device.publicJwk },
          consume: 'manual',
          verifyOwner: false,
        })
        .connect()
      const card = bridge.createCard({ thread_id: 'general', title: 'Ship it?' })
      await app.expectFrame('card.create', (f) => f.card.id === card.id)
      await bridge.close() // the Mac goes away before either owner frame
      await waitFor(() => !r.runtime.hub.bridgeOnline(), 5000, 'bridge gone')
      await app.sendConfigPatch(0, { quiet_window: null })
      await app.resolveCard(card, 'primary', payloadHash(bindingFrom(card)))
      await waitFor(() => r.runtime.store.outboxDepth() === 2, 5000, 'both queued')

      c.set(c.now() + 8 * DAY)
      r.runtime.hub.sweep()
      const system = () => app.rec.of('message.stored', 'in').filter((f) => f.message.author === 'system')
      await waitFor(() => system().length === 2, 5000, 'two system rows')
      const rows = system()
      expect(rows.map((f) => f.message.text).sort()).toEqual([
        expect.stringContaining('A settings change never reached your Mac'),
        expect.stringContaining('Your decision on a card never reached your Mac'),
      ])
      expect(rows.find((f) => f.message.text?.includes('card'))?.message.thread_id).toBe('general')
      expect(app.rec.of('receipt', 'in')).toHaveLength(0)
      r.runtime.hub.sweep() // once per frame
      await handled(app) // relay-side: both system rows are in and the second sweep is done; a third row would come before the pong
      await sleep(t(150))
      expect(app.rec.of('message.stored', 'in').filter((f) => f.message.author === 'system')).toHaveLength(2)
    },
    t(60_000),
  )

  // #1610: the patch that sets the bug webhook is stored for the Mac only, and was swept with no word
  it('the settings change that sets the bug webhook is warned at day 6 and reported like any other', async () => {
    const { c, r, app } = await world()
    const store = r.runtime.store
    const sent = await app.sendConfigPatch(0, { bug_webhook_url: 'https://hooks.example.com/bugs/secret-part' })
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    expect(store.outboxDepth()).toBe(1)

    c.set(c.now() + 6 * DAY + 3_600_000)
    r.runtime.hub.sweep()
    await waitFor(() => warnings(r).length === 1, 5000, 'the day-6 push')

    c.set(c.now() + 2 * DAY)
    r.runtime.hub.sweep()
    expect(store.outboxDepth()).toBe(0)
    const stored = store.appEventsAfter(0, 100)
    expect(stored.filter((f) => f.type === 'message.stored')).toEqual([
      expect.objectContaining({
        message: expect.objectContaining({ text: expect.stringContaining('A settings change never reached your Mac') }),
      }),
    ])
    // the report names no address: what devices can read back still never carries it
    expect(JSON.stringify(stored)).not.toContain('secret-part')
  })
})

describe('D38 the day-6 warning', () => {
  it(
    'one push per episode, none before day 6, none again after a relay restart, a new one for a new episode',
    async () => {
      const { c, r, k, app } = await world()
      const dir = r.dir
      const start = c.now()
      await app.sendMessage('general', 'first')
      await waitFor(() => r.runtime.store.outboxDepth() === 1, 5000, 'queued')

      c.set(start + 5 * DAY + 23 * 3_600_000)
      r.runtime.hub.sweep()
      expect(warnings(r)).toHaveLength(0)

      c.set(start + 6 * DAY + 3_600_000)
      r.runtime.hub.sweep()
      await waitFor(() => warnings(r).length === 1, 5000, 'the day-6 push')
      r.runtime.hub.sweep()
      c.set(start + 6 * DAY + 5 * 3_600_000)
      r.runtime.hub.sweep()
      expect(warnings(r)).toHaveLength(1)

      // a restart keeps the "already warned" state (it is in the store, not in memory)
      const first = r.transport.sent.length
      await r.stopKeepData()
      relay = await startTestRelay({ clock: c, dir })
      relay.runtime.store.putSub(SUB)
      relay.runtime.hub.sweep()
      expect(relay.transport.sent.length).toBe(0)
      expect(first).toBe(1)

      // the Mac comes back and takes the message: the episode is over, and the next one warns afresh
      const k2 = kit(relay)
      const app2 = await k2.connectedApp({ visible: false })
      const bridge = await k2
        .bridge({ pinnedDevices: { [app2.device.deviceId]: app2.device.publicJwk }, autoReply: false })
        .connect()
      await bridge.expectFrame('message', (f) => f.text === 'first', { direction: 'in' })
      await waitFor(() => relay?.runtime.store.oldestUndeliveredOwner() === null, 5000, 'delivered')
      relay.runtime.hub.sweep()
      await bridge.close()
      await waitFor(() => !relay?.runtime.hub.bridgeOnline(), 5000, 'gone again')
      const t2 = c.now()
      await app2.sendMessage('general', 'second')
      await waitFor(() => relay?.runtime.store.oldestUndeliveredOwner() !== null, 5000, 'second queued')
      c.set(t2 + 6 * DAY + 3_600_000)
      relay.runtime.hub.sweep()
      await waitFor(() => (relay ? warnings(relay).length === 1 : false), 5000, 'the second episode push')
      void k
    },
    t(100_000),
  )
})

describe('D38 review findings', () => {
  it('a share queued for a dead Mac warns at day 6 and ends with a not_delivered receipt on its row', async () => {
    const { c, r, k, app } = await world()
    const start = c.now()
    const message = {
      id: 'm_share_1',
      thread_id: 'general',
      author: 'owner' as const,
      kind: 'text' as const,
      text: 'look at this',
      format: 'plain' as const,
      attachments: [],
      via: 'share' as const,
      created_at: new Date(start).toISOString(),
    }
    await r.runtime.hub.toApps(
      { type: 'message.stored', id: 'st_share_1', client_msg_id: message.id, message },
      { durable: true },
    )
    await r.runtime.hub.toBridge({ type: 'share.item', share_id: 'sh_1', message }, { durable: true })
    expect(r.runtime.store.oldestUndeliveredOwner()).not.toBeNull()

    c.set(start + 6 * DAY + 1_800_000)
    r.runtime.hub.sweep()
    await waitFor(() => warnings(r).length === 1, 5000, 'the day-6 push for a share')

    c.set(start + 8 * DAY)
    r.runtime.hub.sweep()
    expect(r.runtime.store.getMeta(message.id).receipt).toBe('not_delivered')
    // the first socket sat through a 6-day clock jump; a fresh device learns from its ready
    const back = await k.connectedApp()
    expect(back.rec.of('ready', 'in')[0]?.not_delivered).toEqual([message.id])
    void app
  })

  it('one row that no longer decrypts does not stop retention or the other reports', async () => {
    const { c, r, app } = await world()
    const bad = await app.sendMessage('general', 'will be unreadable')
    const good = await app.sendMessage('general', 'still reportable')
    await waitFor(() => r.runtime.store.outboxDepth() === 2, 5000, 'queued')
    const row = r.runtime.store.db
      .prepare('select e.seq from core_events e join core_outbox o on o.seq = e.seq where o.frame_id = ?')
      .get(String(bad.id)) as { seq: number }
    r.runtime.store.db
      .prepare("update core_events set body = x'0102030405060708090a0b0c0d0e0f1011121314' where seq = ?")
      .run(row.seq)

    c.set(c.now() + 8 * DAY)
    expect(() => r.runtime.hub.sweep()).not.toThrow()
    expect(r.runtime.store.outboxDepth()).toBe(0)
    expect(r.runtime.store.db.prepare('select count(*) n from core_events where seq = ?').get(row.seq)).toEqual({
      n: 0,
    })
    const got = await app.expectFrame('receipt', (f) => f.message_id === good.client_msg_id, { direction: 'in' })
    expect(got.state).toBe('not_delivered')
  })
})

describe('a card decision the Mac took but never confirmed passing to the agent', () => {
  const HOUR = 3_600_000
  /**
   * A relay that knows the Mac confirms in two steps, and a card decision the Mac holds with its confirmation lost. The
   * card is decided two hours after it was made, and the relay then sweeps every hour, as it does in service.
   */
  async function takenDecision(
    decided: boolean,
    opts: { corrupt?: boolean; queueAfter?: boolean; days?: number; consume?: boolean } = {},
  ) {
    const { c, r, k, app } = await world()
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, consume: 'manual', verifyOwner: false })
      .connect()
    const earlier = await app.sendMessage('general', 'pushed through')
    await bridge.expectFrame('message', (f) => f.id === earlier.id, { direction: 'in' })
    expect(bridge.consume(String(earlier.id))).toBe(true)
    await waitFor(() => r.runtime.store.outboxRow(String(earlier.id)) === undefined, 5000, 'earlier consumed')

    const card = bridge.createCard({ thread_id: 'general', title: 'Ship it?' })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    c.set(c.now() + 2 * HOUR)
    const hash = payloadHash(bindingFrom(card))
    const sent = await app.resolveCard(card, 'primary', hash)
    await bridge.expectFrame('card.resolve', (f) => f.id === sent.id, { direction: 'in' })
    await waitFor(() => r.runtime.store.outboxRow(String(sent.id))?.delivered === 1, 5000, 'delivered, not consumed')
    if (decided) {
      bridge.send({
        type: 'card.update',
        card_id: card.id,
        state: 'resolved',
        resolution: { action: 'primary', at: new Date(c.now()).toISOString(), edited: false, payload_hash: hash },
      })
      await waitFor(() => r.runtime.store.getCard(card.id)?.resolution !== undefined, 5000, 'decided')
    }
    if (opts.consume) {
      expect(bridge.consume(String(sent.id))).toBe(true)
      await waitFor(() => r.runtime.store.outboxRow(String(sent.id)) === undefined, 5000, 'consumed')
    }
    await bridge.close() // the consumed confirmation never arrives, unless the test asked for it
    await waitFor(() => !r.runtime.hub.bridgeOnline(), 5000, 'bridge gone')
    if (opts.corrupt)
      r.runtime.store.db
        .prepare("update core_cards set card = x'0102030405060708090a0b0c0d0e0f1011121314' where card_id = ?")
        .run(card.id)
    const later = opts.queueAfter ? await app.sendMessage('general', 'queued after the decision') : null
    if (later) await app.expectFrame('ack', (f) => f.ref === later.id) // queued for the Mac, which is gone
    const end = c.now() + (opts.days ?? 8) * DAY
    while (c.now() < end) {
      c.set(c.now() + HOUR)
      r.runtime.hub.sweep()
    }
    return { app, r, later, card }
  }
  const systemRows = (app: { rec: { of: (t: 'message.stored', d: 'in') => Array<{ message: { author: string } }> } }) =>
    app.rec.of('message.stored', 'in').filter((f) => f.message.author === 'system')

  it('is not called lost when the Mac did decide the card, however long after it was made', async () => {
    const { app, r } = await takenDecision(true)
    expect(r.runtime.store.outboxDepth()).toBe(0)
    app.send({ type: 'ping', nonce: 'caught-up' })
    await app.expectFrame('pong', (f) => f.nonce === 'caught-up') // frames arrive in order: a note would be here by now
    expect(systemRows(app)).toHaveLength(0)
  })

  it('a decided card is still swept after 7 days once its decision has been confirmed', async () => {
    const { r, card } = await takenDecision(true, { consume: true })
    expect(r.runtime.store.getCard(card.id)).toBeNull()
  })

  it('is called lost when the card was never decided', async () => {
    const { app } = await takenDecision(false)
    await waitFor(() => systemRows(app).length === 1, 5000, 'the note')
    expect((systemRows(app)[0] as unknown as { message: { text: string } }).message.text).toContain(
      'reached your Mac but never got to your agent',
    )
  })

  it('a card row that no longer opens counts as undecided and does not stop the reports after it', async () => {
    const { app, r, later } = await takenDecision(true, { corrupt: true, queueAfter: true })
    expect(r.runtime.store.outboxDepth()).toBe(0)
    const got = await app.expectFrame('receipt', (f) => f.message_id === later?.client_msg_id, { direction: 'in' })
    expect(got.state).toBe('not_delivered')
    await waitFor(() => systemRows(app).length === 1, 5000, 'the note for the card')
  })

  it('sends no day-6 warning for a card the Mac did decide, and one for a card it did not', async () => {
    const decided = await takenDecision(true, { days: 6 })
    expect(warnings(decided.r)).toHaveLength(0)
    await relay?.stop()
    relay = null
    const undecided = await takenDecision(false, { days: 6 })
    await waitFor(() => warnings(undecided.r).length === 1, 5000, 'the day-6 push')
  })
})

describe('the sweep and the day-6 warning read queued frames', () => {
  const HOUR = 3_600_000
  const BAD = "x'0102030405060708090a0b0c0d0e0f1011121314'"
  const corruptFrame = (r: TestRelay, frameId: string) =>
    r.runtime.store.db
      .prepare(`update core_events set body = ${BAD} where seq = (select seq from core_outbox where frame_id = ?)`)
      .run(frameId)

  /** Two cards with a long expiry, each decided three hours after it was made, with the Mac gone. */
  async function twoDecisions() {
    const { c, r, k, app } = await world()
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, consume: 'manual', verifyOwner: false })
      .connect()
    const expires_at = new Date(c.now() + 30 * DAY).toISOString()
    const cards = [1, 2].map((n) => bridge.createCard({ thread_id: 'general', title: `Card ${n}`, expires_at }))
    for (const card of cards) await app.expectFrame('card.create', (f) => f.card.id === card.id)
    await bridge.close()
    await waitFor(() => !r.runtime.hub.bridgeOnline(), 5000, 'bridge gone')
    c.set(c.now() + 3 * HOUR)
    const frames: string[] = []
    for (const card of cards) {
      const sent = await app.resolveCard(card, 'primary', payloadHash(bindingFrom(card)))
      await app.expectFrame('ack', (f) => f.ref === sent.id)
      frames.push(String(sent.id))
    }
    return { c, r, app, cards, frames }
  }

  it('a queued decision that no longer opens does not stop the sweep from keeping the next card', async () => {
    const { c, r, cards, frames } = await twoDecisions()
    corruptFrame(r, frames[0] as string)
    c.set(c.now() + 7 * DAY - 2 * HOUR) // the cards are past 7 days old, the decisions (made 3 hours later) are not
    expect(() => r.runtime.hub.sweep()).not.toThrow()
    expect(r.runtime.store.getCard((cards[1] as { id: string }).id)).not.toBeNull()
  })

  it.each([7, 90])('retains tap notice deduplication for a %i-day replay buffer', async (days) => {
    const clock = fakeClock()
    relay = await startTestRelay({ clock, env: { BUFFER_DAYS: String(days) } })
    const { store, hub } = relay.runtime
    const start = clock.now()
    store.rememberSeen('ef:tap')
    store.rememberSeen('unrelated')

    clock.set(start + 9 * DAY)
    hub.sweep()
    expect(store.seen('unrelated')).toBeUndefined()
    expect(store.seen('ef:tap')).toBe(days === 90 ? 0 : undefined)

    clock.set(start + 91 * DAY)
    hub.sweep()
    expect(store.seen('ef:tap')).toBeUndefined()
  })

  it('the sweep opens only frames that decide a card', async () => {
    const { c, r, app } = await world()
    await app.sendMessage('general', 'a message waits too')
    await waitFor(() => r.runtime.store.outboxDepth() === 1, 5000, 'queued')
    const seen: string[] = []
    r.runtime.store.sweep({
      bufferMs: 7 * DAY,
      dedupMs: 8 * DAY,
      decisionCard: (type) => void seen.push(type) as undefined,
    })
    expect(seen).toEqual([])
    void c
  })

  it('a waiting frame that no longer opens still starts the day-6 warning, and the oldest one sets its time', async () => {
    const { c, r, app } = await world()
    const first = await app.sendMessage('general', 'first')
    await app.expectFrame('ack', (f) => f.ref === first.id)
    c.set(c.now() + HOUR)
    const second = await app.sendMessage('general', 'second')
    await app.expectFrame('ack', (f) => f.ref === second.id)
    const store = r.runtime.store
    const oldest = store.oldestUndeliveredOwner()
    // the oldest is the one with the earliest time, whichever row the database reads first
    store.db
      .prepare('update core_outbox set created_at = created_at + ? where frame_id = ?')
      .run(5 * HOUR, String(first.id))
    const later = (
      store.db.prepare('select created_at from core_outbox where frame_id = ?').get(String(second.id)) as {
        created_at: number
      }
    ).created_at
    expect(store.oldestUndeliveredOwner()).toBe(later)
    expect(store.oldestUndeliveredOwner(false, (_t, body) => (body as { text?: string }).text === 'second')).toBe(
      later + 4 * HOUR,
    )
    expect(oldest).toBeLessThan(later)
    // a row that does not open is not skipped
    corruptFrame(r, String(second.id))
    expect(store.oldestUndeliveredOwner(false, () => true)).toBe(later)
  })
})

describe('the dead-Mac report is made once per frame', () => {
  const sent = async (app: Awaited<ReturnType<typeof world>>['app'], text: string) => {
    const m = await app.sendMessage('general', text)
    await app.expectFrame('ack', (f) => f.ref === m.id)
    return m
  }
  const queuedRows = (r: TestRelay) =>
    (r.runtime.store.db.prepare('select count(*) n from core_outbox').get() as { n: number }).n

  it('a sweep that stops after the report leaves the frame queued, and the next sweep does not report it again', async () => {
    const { c, r, app } = await world()
    const m = await sent(app, 'are you there')
    c.set(c.now() + 8 * DAY)
    // The retention step is where a crash would land: the report has been made, the frame has not been deleted.
    vi.spyOn(r.runtime.store, 'sweep').mockImplementationOnce(() => {
      throw new Error('stopped between the report and the cleanup')
    })
    expect(() => r.runtime.hub.sweep()).toThrow('stopped between')
    expect(queuedRows(r)).toBe(1)
    await app.expectFrame('receipt', (f) => f.message_id === m.client_msg_id, { direction: 'in' })
    r.runtime.hub.sweep() // for real this time: the frame goes, and the mark keeps the report from repeating
    expect(queuedRows(r)).toBe(0)
    await sent(app, 'a later frame, so everything sent before it has arrived')
    expect(app.rec.of('receipt', 'in').filter((f) => f.state === 'not_delivered')).toHaveLength(1)
  })

  it('reports the configured retention when an offline settings change expires', async () => {
    const c = fakeClock('2031-03-04T09:00:00.000Z')
    relay = await startTestRelay({ clock: c, env: { BUFFER_DAYS: '2' } })
    const app = await kit(relay).connectedApp()
    await app.sendConfigPatch(0, { quiet_window: null })
    await handled(app)
    expect(relay.runtime.store.outboxDepth()).toBe(1)
    c.set(c.now() + 2 * DAY + 1)
    relay.runtime.hub.sweep()
    await handled(app)
    expect(relay.runtime.store.outboxDepth()).toBe(0)
    const notice = app.rec.of('message.stored', 'in').find((f) => f.message.author === 'system')
    expect(notice?.message.text).toContain('after 2 days')
  })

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

describe('a refused day-6 warning', () => {
  it('retries a refused offline-message warning while the Mac can still recover the message', async () => {
    const { c, r, app } = await world()
    const start = c.now()
    const sent = await app.sendMessage('general', 'waiting for the Mac')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    const send = vi.spyOn(r.transport, 'send').mockResolvedValueOnce({ ok: false, gone: false })
    c.set(start + 6 * DAY)
    r.runtime.hub.sweep()
    await handled(app)
    expect(
      send.mock.calls.filter(([, p]) => p.notification.body.includes('Your messages have not reached')),
    ).toHaveLength(1)
    expect(warnings(r)).toHaveLength(0)
    for (let hour = 1; hour < 24; hour++) {
      c.set(start + 6 * DAY + hour * 3_600_000)
      r.runtime.hub.sweep()
      await handled(app)
    }
    expect(r.runtime.store.outboxDepth()).toBe(1)
    expect(warnings(r)).toHaveLength(1)
  })
})

/** A logger that keeps what it was told, by level. */
function recordingLog() {
  const lines: Array<{ level: string; obj: unknown; msg?: string }> = []
  const log: Logger = {
    debug: (obj, msg) => void lines.push({ level: 'debug', obj, msg }),
    info: (obj, msg) => void lines.push({ level: 'info', obj, msg }),
    warn: (obj, msg) => void lines.push({ level: 'warn', obj, msg }),
    error: (obj, msg) => void lines.push({ level: 'error', obj, msg }),
    child: () => log,
  }
  return { log, lines }
}

/** Every not_delivered receipt write fails, as a full or locked database would make it. */
const failReceiptWrites = (r: TestRelay) =>
  r.runtime.store.db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON core_message_meta
    WHEN NEW.receipt = 'not_delivered' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`)

describe('the dead-Mac report is all or nothing (review findings on #1135)', () => {
  const rows = (r: TestRelay) =>
    (r.runtime.store.db.prepare('select count(*) n from core_outbox').get() as { n: number }).n
  const HOUR = 3_600_000
  /** A card the app approved from a notification that the Mac never saw: resolved here, no decision from the Mac. */
  async function untakenApproval() {
    const { c, r, k, app } = await world()
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, verifyOwner: false })
      .connect()
    const card = bridge.createCard({ thread_id: 'general', title: 'Ship it?' })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const store = r.runtime.store
    store.setCardState(card.id, { state: 'resolved' })
    const row = {
      frame_id: 'f-approve',
      type: NATIVE_ACT_TYPE,
      thread_id: 'general',
      body: { type: NATIVE_ACT_TYPE, body: JSON.stringify({ a: 'approve', card_id: card.id }) },
      taken: false,
    }
    vi.spyOn(store, 'undeliveredOwnerDue').mockReturnValue([row as never])
    await handled(app)
    return { c, r, app, store, card }
  }
  const noticeRows = (app: FakeApp) => app.rec.of('message.stored', 'in').filter((f) => f.message.author === 'system')

  it('a write that fails after the card branch leaves the card, the system row and the apps untouched', async () => {
    const { r, app, store, card } = await untakenApproval()
    vi.spyOn(store, 'remember').mockImplementation(() => {
      throw new Error('SQLITE_FULL')
    })
    r.runtime.hub.sweep()
    await handled(app)
    expect(store.getCard(card.id)?.state).toBe('resolved') // not put back to pending
    expect(noticeRows(app)).toHaveLength(0)
    expect(app.rec.of('card.update', 'in')).toHaveLength(0)
    expect(store.db.prepare("select count(*) n from core_events where type = 'message.stored'").get()).toEqual({ n: 0 })
  })

  it('a decision made between two failed sweeps is not overwritten by the next one', async () => {
    const { c, r, app, store, card } = await untakenApproval()
    const remember = vi.spyOn(store, 'remember').mockImplementation(() => {
      throw new Error('SQLITE_BUSY')
    })
    r.runtime.hub.sweep()
    // the owner decides the card on the Mac while the relay's write is failing
    store.setCardState(card.id, {
      state: 'resolved',
      resolution: { action: 'primary', at: new Date(c.now()).toISOString(), edited: false, payload_hash: 'h' },
    })
    c.set(c.now() + HOUR)
    r.runtime.hub.sweep()
    await handled(app)
    expect(store.getCard(card.id)?.state).toBe('resolved')
    expect(store.getCard(card.id)?.resolution?.action).toBe('primary')
    // and the two failed sweeps said nothing to the apps: no card.update, no row a sweep would add every hour
    expect(app.rec.of('card.update', 'in')).toHaveLength(0)
    expect(noticeRows(app)).toHaveLength(0)
    remember.mockRestore()
  })

  it('a clean sweep puts the card back once and writes one system row', async () => {
    const { c, r, app, store, card } = await untakenApproval()
    r.runtime.hub.sweep()
    c.set(c.now() + HOUR)
    r.runtime.hub.sweep() // the frame is marked reported: nothing more happens
    await handled(app)
    expect(store.getCard(card.id)?.state).toBe('pending')
    expect(noticeRows(app)).toHaveLength(1)
    expect(app.rec.of('card.update', 'in')).toHaveLength(1)
  })

  it('a lookup that throws for one frame does not lose the others, and the warning step still runs', async () => {
    const { c, r, app } = await world()
    const one = await app.sendMessage('general', 'first')
    await app.expectFrame('ack', (f) => f.ref === one.id)
    const two = await app.sendMessage('general', 'second')
    await app.expectFrame('ack', (f) => f.ref === two.id)
    expect(rows(r)).toBe(2)
    const store = r.runtime.store
    const realSeen = store.seen.bind(store)
    vi.spyOn(store, 'seen').mockImplementation((key) => {
      if (key === `nd:${String(one.id)}`) throw new Error('SQLITE_BUSY')
      return realSeen(key)
    })
    const warn = vi.spyOn(r.runtime.hub, 'warnDeadMac')
    failReceiptWrites(r)
    c.set(c.now() + 8 * DAY)
    r.runtime.hub.sweep()
    expect(rows(r)).toBe(2) // both kept for the next sweep
    expect(warn).toHaveBeenCalled()
  })

  it('a receipt write that never succeeds is dropped after 24 sweeps, with an error logged', async () => {
    const rec = recordingLog()
    const { c, r, app } = await world(rec.log)
    const sent = await app.sendMessage('general', 'never recorded')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    failReceiptWrites(r)
    c.set(c.now() + 8 * DAY)
    for (let i = 1; i < 24; i++) {
      r.runtime.hub.sweep()
      expect(rows(r)).toBe(1)
      c.set(c.now() + HOUR)
    }
    expect(rec.lines.filter((l) => l.level === 'error')).toHaveLength(0)
    r.runtime.hub.sweep() // the 24th failed try
    expect(rows(r)).toBe(0)
    expect(rec.lines.filter((l) => l.level === 'error')).toHaveLength(1)
  })
  it('a frame whose try counter cannot be written is still dropped after 24 sweeps', async () => {
    const rec = recordingLog()
    const { c, r, app } = await world(rec.log)
    const sent = await app.sendMessage('general', 'counter never written')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    failReceiptWrites(r)
    r.runtime.store.db.exec(`CREATE TEMP TRIGGER fail_counter BEFORE INSERT ON core_dedup
      WHEN NEW.key LIKE 'ndtry:%' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`)
    c.set(c.now() + 8 * DAY)
    for (let i = 1; i < 24; i++) {
      r.runtime.hub.sweep()
      expect(rows(r)).toBe(1)
      c.set(c.now() + HOUR)
    }
    r.runtime.hub.sweep() // the 24th failed try, counted in memory
    expect(rows(r)).toBe(0)
    expect(rec.lines.filter((l) => l.level === 'error')).toHaveLength(1)
  })

  it('after a restart with a full disk, a stored try count still counts toward the limit', async () => {
    const rec = recordingLog()
    const { c, r, app } = await world(rec.log)
    const sent = await app.sendMessage('general', 'stored count survives')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    r.runtime.store.remember(`ndtry:${String(sent.id)}`, 20) // 20 tries before the restart; memory holds none
    failReceiptWrites(r)
    r.runtime.store.db.exec(`CREATE TEMP TRIGGER fail_counter BEFORE INSERT ON core_dedup
      WHEN NEW.key LIKE 'ndtry:%' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`)
    c.set(c.now() + 8 * DAY)
    for (let i = 1; i < 4; i++) {
      r.runtime.hub.sweep()
      expect(rows(r)).toBe(1)
      c.set(c.now() + HOUR)
    }
    r.runtime.hub.sweep() // 21, 22, 23, then the 24th
    expect(rows(r)).toBe(0)
  })

  it('a later success clears the stored try counter', async () => {
    const { c, r, app } = await world()
    const sent = await app.sendMessage('general', 'counter cleared')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    failReceiptWrites(r)
    c.set(c.now() + 8 * DAY)
    r.runtime.hub.sweep()
    const key = (
      r.runtime.store.db.prepare("select key from core_dedup where key like 'ndtry:%'").get() as { key: string }
    ).key
    expect(r.runtime.store.seen(key)).toBe(1)
    r.runtime.store.db.exec('DROP TRIGGER fail_receipt')
    c.set(c.now() + HOUR)
    r.runtime.hub.sweep()
    expect(r.runtime.store.seen(key)).toBeUndefined()
  })
})

describe('a refused day-6 warning backs off (review findings on #1137)', () => {
  const HOUR = 3_600_000
  const asked = (send: { mock: { calls: unknown[][] } }) =>
    send.mock.calls.filter(([, p]) =>
      (p as { notification: { body: string } }).notification.body.includes('Your messages have not reached'),
    )
  async function waiting() {
    const rec = recordingLog()
    const w = await world(rec.log)
    const start = w.c.now()
    const sent = await w.app.sendMessage('general', 'waiting for the Mac')
    await w.app.expectFrame('ack', (f) => f.ref === sent.id)
    return { ...w, start, rec }
  }

  it('asks at hours 0, 1, 3, 7, 15 and 23 of a day when every push is refused, then no more', async () => {
    const { c, r, start } = await waiting()
    const send = vi.spyOn(r.transport, 'send').mockResolvedValue({ ok: false, gone: false })
    const at: number[] = []
    for (let hour = 0; hour < 24; hour++) {
      c.set(start + 6 * DAY + hour * HOUR)
      const before = asked(send).length
      r.runtime.hub.sweep()
      await sleep(5)
      if (asked(send).length > before) at.push(hour)
    }
    expect(at).toEqual([0, 1, 3, 7, 15, 23])
  })

  it('stops for good at 24 tries and says so once', async () => {
    const { c, r, start, rec } = await waiting()
    const send = vi.spyOn(r.transport, 'send').mockResolvedValue({ ok: false, gone: false })
    r.runtime.store.setState('dead_mac_warn_tries', '23')
    c.set(start + 6 * DAY)
    r.runtime.hub.sweep()
    await sleep(5)
    expect(asked(send)).toHaveLength(1)
    for (let hour = 1; hour < 24; hour++) {
      c.set(start + 6 * DAY + hour * HOUR)
      r.runtime.hub.sweep()
      await sleep(5)
    }
    expect(asked(send)).toHaveLength(1)
    expect(rec.lines.filter((l) => l.msg?.includes('gave up'))).toHaveLength(1)
  })

  it('forgets its tries when the Mac drains the queue, so the next episode starts fresh', async () => {
    const { c, r, start } = await waiting()
    vi.spyOn(r.transport, 'send').mockResolvedValue({ ok: false, gone: false })
    c.set(start + 6 * DAY)
    r.runtime.hub.sweep()
    await sleep(5)
    expect(r.runtime.store.getState('dead_mac_warn_tries')).toBe('1')
    r.runtime.store.db.prepare('delete from core_outbox').run()
    r.runtime.hub.sweep()
    expect(r.runtime.store.getState('dead_mac_warn_tries')).toBe('')
    expect(r.runtime.store.getState('dead_mac_warn_next') ?? '').toBe('')
  })

  it('a push that throws does not break the sweep and is tried again later', async () => {
    const { c, r, start, rec } = await waiting()
    const send = vi.spyOn(r.transport, 'send').mockRejectedValueOnce(new Error('timed out'))
    c.set(start + 6 * DAY)
    expect(() => r.runtime.hub.sweep()).not.toThrow()
    await sleep(5)
    expect(asked(send)).toHaveLength(1)
    expect(warnings(r)).toHaveLength(0)
    c.set(start + 6 * DAY + HOUR)
    r.runtime.hub.sweep()
    await waitFor(() => warnings(r).length === 1, 5000, 'the retried warning')
    void rec
  })
})
