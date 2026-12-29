// Replay, dedup, fan-out, error forwarding, history and config storage (spec 9 WP1 acceptance).
import { newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { handled, kit, silentBridge } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) }) // a test whose waits add up higher (the relay and sockets it starts, each testkit wait at x3) says so itself

describe('core messaging', () => {
  let relay: TestRelay
  beforeEach(async () => {
    relay = await startTestRelay()
  })
  afterEach(async () => {
    await relay.stop()
  })

  it('replays what an app missed after a reconnect, in order, and nothing it already has', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge().connect()
    bridge.reply('general', 'one')
    bridge.reply('general', 'two')
    await a.expectFrame('reply', (f) => f.message.text === 'two')
    const seen = a.lastSeq
    await a.close()
    bridge.reply('general', 'three')
    bridge.reply('general', 'four')
    await bridge.expectFrame('ack', (f) => f.seq !== undefined && f.seq > seen, { direction: 'in' })
    await handled(bridge)
    const b = k.app({ lastSeq: seen })
    await b.connect()
    const batch = await b.expectFrame('catchup.batch')
    const texts = batch.frames.map((f) => (f as { message?: { text?: string } }).message?.text)
    expect(texts).toEqual(['three', 'four'])
    expect(batch.from_seq).toBe(seen + 1)
    expect(batch.more).toBe(false)
  })

  it('sends catchup.reset when the app is behind the buffer floor', async () => {
    const k = kit(relay)
    const bridge = await k.bridge().connect()
    for (let i = 0; i < 5; i++) bridge.reply('general', `m${i}`)
    await bridge.expectFrame('ack', (f) => f.seq === 5, { direction: 'in' })
    relay.runtime.store.db.prepare('delete from core_events where seq <= 3').run()
    relay.runtime.store.setState('floor', '4')
    relay.runtime.store.setState('app_floor', '4') // the sweep sets both: rows 1-3 were app-visible
    const a = await k.connectedApp({ lastSeq: 1 })
    expect((await a.expectFrame('catchup.reset')).min_seq).toBe(4)
    const batch = await a.expectFrame('catchup.batch')
    expect(batch.from_seq).toBe(4)
    expect(batch.frames).toHaveLength(2)
  })

  it('a device that was away when the Mac read its message still learns the receipt', async () => {
    const a = await kit(relay).connectedApp()
    const sent = await a.sendMessage('general', 'did you get this?')
    const own = await a.expectFrame('message.stored', (f) => f.client_msg_id === sent.client_msg_id)
    a.lastSeq = own.message.seq ?? 0 // as the web client counts it; at 0 there would be no catch-up
    await a.close() // the phone goes to the background
    const b = await silentBridge(relay, relay.bridgeKey)
    await b.reaches('message', sent.id, 1)
    b.ack(sent.id, 'consumed')
    b.send({ type: 'receipt', message_id: sent.client_msg_id, state: 'seen' })
    await b.sync()
    await a.connect()
    const page = await a.expectFrame('catchup.batch')
    const receipts = (page.frames as Array<Record<string, unknown>>).filter((f) => f.type === 'receipt')
    expect(receipts.map((f) => [f.message_id, f.state])).toEqual([[sent.client_msg_id, 'seen']])
    await b.close()
  })

  describe('a message the Mac refuses after the relay acked it', () => {
    const inFrames = (a: { rec: { frames: Array<{ direction: string; raw: Record<string, unknown> }> } }) =>
      a.rec.frames.filter((r) => r.direction === 'in').map((r) => r.raw)

    async function refused(senderConnected: boolean) {
      const k = kit(relay)
      const sender = await k.connectedApp()
      const other = await k.connectedApp()
      const bridge = await k
        .bridge({ pinnedDevices: { [sender.device.deviceId]: sender.device.publicJwk }, autoReply: false })
        .connect()
      const sent = await sender.sendMessage('general', 'Draft the release notes')
      await sender.expectFrame('ack', (f) => f.ref === sent.id)
      await bridge.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
      if (!senderConnected) await sender.close()
      const error = mkFrame('error', { ref: sent.id, code: 'bad_frame', message: 'unknown thread general' })
      bridge.send(error as never)
      return { k, sender, other, bridge, sent, error }
    }

    it('marks the row not delivered and says why in its thread, on the sender and on every other device', async () => {
      const { sender, other, sent, error } = await refused(true)
      for (const app of [sender, other]) {
        const receipt = await app.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id)
        expect(receipt.state).toBe('not_delivered')
        const row = await app.expectFrame('message.stored', (f) => f.message.author === 'system')
        expect(row.message.thread_id).toBe('general')
        expect(row.message.text).toBe(
          'Your Mac did not take a message. Check that the thread is still there and Talos is up to date.',
        )
        // the id comes from the Mac's error frame, so the sender's app (which also hears the error) makes the same row
        expect(row.message.id).toBe(`m_${error.id}`)
      }
      // the sender still hears the error itself, as before
      await sender.expectFrame('error', (f) => f.ref === sent.id)
      expect(inFrames(other).some((f) => f.type === 'error')).toBe(false)
    })
  })

  it('forwards a bridge error{ref} to the socket that sent the ref, and only that socket', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const other = await k.connectedApp()
    const bridge = await k.bridge({ autoReply: false }).connect() // nothing pinned: the bridge rejects with device_not_pinned
    const sent = await a.sendMessage('general', 'from an unpinned device')
    const err = await a.expectFrame('error', (f) => f.ref === sent.id)
    expect(err.code).toBe('device_not_pinned')
    await handled(other) // relay-side: the error went to the sender; anything it sent the other app came before this pong
    expect(other.rec.of('error', 'in')).toHaveLength(0)
    expect(bridge.connected).toBe(true)
  })

  describe('a message that waits for its phone to be paired', () => {
    const opts = { autoReply: false, consume: 'manual', verifyOwner: false } as const
    const note = 'Pair this phone with your new Mac.'
    async function waits(thread = 'general') {
      const k = kit(relay)
      const a = await k.connectedApp()
      const mac = await k.bridge(opts).connect()
      const sent = await a.sendMessage(thread, 'waits')
      await mac.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
      const id = String(sent.client_msg_id)
      const say = () => {
        mac.send({ type: 'receipt', message_id: id, state: 'waiting' })
        mac.send({ type: 'error', ref: sent.id, code: 'device_not_pinned', message: note, waiting: true })
      }
      const receipt = () => relay.runtime.store.getMeta(id).receipt
      const states = () =>
        a.rec
          .of('receipt', 'in')
          .filter((f) => f.message_id === id)
          .map((f) => f.state)
      const notes = () => a.rec.of('message.stored', 'in').filter((f) => f.message.author === 'system')
      say()
      say() // the Mac says so again on each hello
      await a.expectFrame('receipt', (f) => f.message_id === id && f.state === 'waiting')
      await a.expectFrame('error', (f) => f.ref === sent.id && f.code === 'device_not_pinned')
      await handled(mac)
      await handled(a)
      return { k, a, mac, sent, id, receipt, states, notes, say }
    }

    it('is sent again on the next hello, and the delivered receipt replaces the mark for good', async () => {
      const w = await waits()
      await w.mac.close()
      const again = await w.k.bridge(opts).connect() // paired: the bridge said hello again
      await again.expectFrame('message', (f) => f.id === w.sent.id, { direction: 'in' })
      again.send({ type: 'receipt', message_id: w.id, state: 'delivered' })
      await w.a.expectFrame('receipt', (f) => f.message_id === w.id && f.state === 'delivered')
      again.send({ type: 'receipt', message_id: w.id, state: 'waiting' }) // late: takes nothing back
      await handled(again)
      expect(w.receipt()).toBe('delivered')
      const late = await w.k.connectedApp()
      expect(late.rec.of('ready', 'in').at(-1)?.waiting).toBeUndefined()
    })
  })
})

describe('ticks and what the Mac asks for again', () => {
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  it('a message the Mac took but lost is sent again when the Mac asks for it by id', async () => {
    relay = await startTestRelay()
    const a = await kit(relay).connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    const sent = await a.sendMessage('general', 'hello')
    await b.reaches('message', sent.id, 1)
    b.ack(sent.id, 'delivered')
    b.send({ type: 'replay.request', ids: [sent.id, newUlid()] })
    await b.sync()
    expect(b.count('message', sent.id)).toBe(2)
    await b.close()
  })

  it('a message the app sends again under a new frame id is acked and shown once', async () => {
    relay = await startTestRelay()
    const a = await kit(relay).connectedApp()
    const first = await a.sendMessage('general', 'hello')
    const ack = await a.expectFrame('ack', (f) => f.ref === first.id)
    const { osig: _signed, ...words } = first
    const again = await a.sign({ ...words, id: newUlid() })
    a.send(again)
    expect((await a.expectFrame('ack', (f) => f.ref === again.id)).seq).toBe(ack.seq)
    expect(relay.runtime.store.outboxDepth()).toBe(1)
  })
})
