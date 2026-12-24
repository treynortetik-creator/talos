// Replay, dedup, fan-out, error forwarding, history and config storage (spec 9 WP1 acceptance).
import { newId, newUlid } from '@talos-app/protocol'
import { type FakeApp, type FakeBridge, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) }) // a test whose waits add up higher (the relay and sockets it starts, each testkit wait at x3) says so itself

/** Everything this socket sent before this has been handled by the relay (and what the relay sent to it before the answer has arrived): the relay answers one socket's frames in order. */
const handled = async (s: FakeApp | FakeBridge) => {
  const nonce = `after-${Math.random().toString(36).slice(2, 10)}`
  if ('device' in s) s.send(mkFrame('ping', { nonce }))
  else s.send({ type: 'ping', nonce })
  await s.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in' })
}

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
    await sleep(50)
    const b = k.app({ lastSeq: seen })
    await b.connect()
    const batch = await b.expectFrame('catchup.batch')
    const texts = batch.frames.map((f) => (f as { message?: { text?: string } }).message?.text)
    expect(texts).toEqual(['three', 'four'])
    expect(batch.from_seq).toBe(seen + 1)
    expect(batch.more).toBe(false)
  })

  it('sends catchup.reset when the app is behind the buffer floor', async () => {
    // The floor moves when the sweeper prunes; here we prune by hand through the store the sweeper uses.
    const k = kit(relay)
    const bridge = await k.bridge().connect()
    for (let i = 0; i < 5; i++) bridge.reply('general', `m${i}`)
    await bridge.expectFrame('ack', (f) => f.seq === 5, { direction: 'in' })
    relay.runtime.store.db.prepare('delete from core_events where seq <= 3').run()
    relay.runtime.store.setState('floor', '4')
    relay.runtime.store.setState('app_floor', '4') // the sweep sets both: rows 1-3 were app-visible
    const a = k.app({ lastSeq: 1 })
    await a.connect()
    const reset = await a.expectFrame('catchup.reset')
    expect(reset.min_seq).toBe(4)
    const batch = await a.expectFrame('catchup.batch')
    expect(batch.from_seq).toBe(4)
    expect(batch.frames).toHaveLength(2)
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

    it('a device that was away learns it at its next connection: ready lists it and the row is in the catch-up', async () => {
      const { k, sender, sent } = await refused(false)
      await waitFor(() => relay.runtime.store.notDelivered().includes(String(sent.client_msg_id)), 3000, 'stored')
      const back = k.app({ deviceKey: sender.device, lastSeq: 1 })
      const ready = await back.connect()
      expect(ready.not_delivered).toContain(sent.client_msg_id)
      const batch = await back.expectFrame('catchup.batch')
      expect(JSON.stringify(batch.frames)).toContain('Your Mac did not take a message.')
    })

    describe('its thread was deleted meanwhile', () => {
      const trip = { ...DEFAULT_AGENT_CONFIG.threads[0], id: 'trip', name: 'Trip', kind: 'agent', order: 9 }
      const configs = (rev: number, extra: unknown[], deleted: string[]) => ({
        ...DEFAULT_AGENT_CONFIG,
        rev,
        threads: [...DEFAULT_AGENT_CONFIG.threads, ...extra],
        deleted_threads: deleted,
      })

      /** A message sent to `trip`, which the config the relay holds then lists as `after` says, and the Mac's refusal. */
      async function refusedIn(after: { extra: unknown[]; deleted: string[] }, text: string) {
        const k = kit(relay)
        const app = await k.connectedApp()
        const bridge = await k
          .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
          .connect()
        const sync = (rev: number, extra: unknown[], deleted: string[]) =>
          bridge.send(mkFrame('config.sync', { rev, config: configs(rev, extra, deleted) }) as never)
        sync(1, [trip], [])
        await waitFor(() => relay.runtime.store.getConfig()?.rev === 1, 3000, 'thread there')
        const sent = await app.sendMessage('trip', text)
        await bridge.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
        sync(2, after.extra, after.deleted)
        await waitFor(() => relay.runtime.store.getConfig()?.rev === 2, 3000, 'second config')
        const error = mkFrame('error', { ref: sent.id, code: 'bad_frame', message: 'unknown thread trip' })
        bridge.send(error as never)
        await app.expectFrame('error', (f) => f.ref === sent.id) // comes after the rows
        const rows = inFrames(app)
          .filter((f) => f.type === 'message.stored')
          .map((f) => f.message as { id: string; author: string; thread_id: string; text: string })
          .filter((m) => m.author === 'system')
        return { sent, error, rows }
      }

      it('the note goes to the default thread with the words, under the id the app gives it', async () => {
        const { rows, error, sent } = await refusedIn({ extra: [], deleted: ['trip'] }, 'Take the 9:40')
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ id: `m_${error.id}`, thread_id: 'general' })
        expect(rows[0]?.text).toContain('did not take a message')
        expect(rows[0]?.text).toMatch(/Take the 9:40$/)
        expect(relay.runtime.store.notDelivered()).toContain(sent.client_msg_id)
      })

      it('a message of the full length is kept whole, over two rows', async () => {
        const text = `${'a'.repeat(31_990)} the end`
        const { rows } = await refusedIn({ extra: [], deleted: ['trip'] }, text)
        expect(rows).toHaveLength(2)
        expect(new Set(rows.map((m) => m.id)).size).toBe(2)
        expect(rows.map((m) => m.text).join('')).toContain(text)
      })
    })

    it('the same refusal arriving twice (the Mac repeats it after a reconnect) adds one row, not two', async () => {
      const { other, bridge, error, sent } = await refused(true)
      await other.expectFrame('message.stored', (f) => f.message.author === 'system')
      bridge.send(error as never)
      bridge.send(mkFrame('error', { ref: sent.id, code: 'bad_frame', message: 'unknown thread general' }) as never)
      // one row seen; the window starts once the relay has handled both repeats (relay side) and the app's socket is caught up
      await handled(bridge)
      await handled(other)
      await sleep(t(150))
      const systemRows = inFrames(other).filter(
        (f) => f.type === 'message.stored' && (f.message as { author?: string }).author === 'system',
      )
      expect(systemRows).toHaveLength(1)
      expect(inFrames(other).filter((f) => f.type === 'receipt' && f.state === 'not_delivered')).toHaveLength(1)
    })
  })

  it('a reply reaches two app sockets', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await k.connectedApp()
    const bridge = await k.bridge().connect()
    bridge.reply('general', 'hello both')
    await a.expectFrame('reply', (f) => f.message.text === 'hello both')
    await b.expectFrame('reply', (f) => f.message.text === 'hello both')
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
    await sleep(t(150))
    expect(other.rec.of('error', 'in')).toHaveLength(0)
    expect(bridge.connected).toBe(true)
  })

  it('stores a bridge rejection as a system message when the sending socket is gone', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const watcher = await k.connectedApp()
    // verifyOwner off: the fake Mac would otherwise refuse the unpinned device first, and one refusal a message is kept
    const bridge = await k.bridge({ autoReply: false, consume: 'manual', verifyOwner: false }).connect()
    const sent = await a.sendMessage('general', 'bye')
    await bridge.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
    await a.close()
    await sleep(50)
    bridge.send({ type: 'error', ref: sent.id, code: 'sig_invalid', message: 'bad signature' })
    const stored = await watcher.expectFrame(
      'message.stored',
      (f) => f.message.author === 'system' && f.message.thread_id === 'general',
    )
    expect(stored.message.text).toContain("couldn't be confirmed as coming from your device")
    expect(relay.runtime.store.getMeta(String(sent.client_msg_id)).receipt).toBe('not_delivered')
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

    it('is never called not delivered: one mark, one note, and a device that connects later is told', async () => {
      const w = await waits()
      expect(w.receipt()).toBe('waiting')
      expect(w.states()).toEqual(['waiting'])
      expect(w.notes().map((f) => f.message.text)).toEqual([note])
      const late = await w.k.connectedApp()
      const ready = late.rec.of('ready', 'in').at(-1)
      expect(ready?.waiting).toEqual([w.id])
      expect(ready?.not_delivered).toEqual([])
    })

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

    it('that is refused after all (its phone was revoked) is not delivered, with the reason', async () => {
      const w = await waits()
      w.mac.send({ type: 'error', ref: w.sent.id, code: 'sig_invalid', message: 'signature check failed' })
      await w.a.expectFrame('receipt', (f) => f.message_id === w.id && f.state === 'not_delivered')
      w.say() // late: takes nothing back
      await handled(w.mac)
      expect(w.receipt()).toBe('not_delivered')
      expect(w.notes()).toHaveLength(2)
    })

    it('from a thread that is gone: its words come once, with the final refusal', async () => {
      const w = await waits('gone_thread')
      expect(w.notes().map((f) => f.message.text)).toEqual([note])
      w.mac.send({ type: 'error', ref: w.sent.id, code: 'unknown_thread', message: 'no such thread' })
      await w.a.expectFrame('receipt', (f) => f.message_id === w.id && f.state === 'not_delivered')
      await handled(w.a)
      expect(w.notes().filter((f) => f.message.text?.includes('waits'))).toHaveLength(1)
    })
  })

  it('serves history from the buffer, newest page first, with has_more', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge({ autoReply: false, verifyOwner: false }).connect()
    for (let i = 0; i < 5; i++) bridge.reply('general', `r${i}`)
    await bridge.expectFrame('ack', (f) => f.seq === 5, { direction: 'in' })
    a.send({ type: 'history.request', request_id: 'h1', thread_id: 'general', limit: 3 })
    const page = await a.expectFrame('history.page', (f) => f.request_id === 'h1')
    expect(page.messages.map((m) => m.text)).toEqual(['r2', 'r3', 'r4'])
    expect(page.has_more).toBe(true)
    const oldest = page.messages[0]?.seq as number
    a.send({ type: 'history.request', request_id: 'h2', thread_id: 'general', before_seq: oldest, limit: 3 })
    const rest = await a.expectFrame('history.page', (f) => f.request_id === 'h2')
    expect(rest.messages.map((m) => m.text)).toEqual(['r0', 'r1'])
    expect(rest.has_more).toBe(false)
  })

  it('config.sync is stored, fanned out, served in ready, and survives a restart', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge().connect()
    const cfg = { ...(a.rec.of('ready', 'in')[0]?.agent_config as object) } as Record<string, unknown>
    const next = { ...cfg, rev: 7, agent: { name: 'Orion' } }
    bridge.send({ type: 'config.sync', config: next, rev: 7 })
    await a.expectFrame('config.sync', (f) => f.rev === 7)
    expect(relay.relay.services.agentConfig()?.rev).toBe(7)
    const late = await k.connectedApp()
    expect(late.rec.of('ready', 'in')[0]?.agent_config?.agent.name).toBe('Orion')
    const dir = relay.dir
    await relay.stopKeepData()
    relay = await startTestRelay({ dir })
    expect(relay.relay.services.agentConfig()?.rev).toBe(7)
  })

  it(
    'paces a burst of frames instead of dropping them, and closes 4429 on a flood',
    async () => {
      const k = kit(relay)
      const a = await k.connectedApp()
      for (let i = 0; i < 80; i++) a.send({ type: 'ping', nonce: `n${i}` })
      await waitFor(() => a.rec.of('pong', 'in').length === 80, 10_000, '80 pongs')
      const flood = await k.connectedApp()
      const closed = new Promise<number>((r) => flood.ws?.once('close', (c) => r(c)))
      for (let i = 0; i < 700; i++)
        flood.sendRaw(JSON.stringify({ v: 1, type: 'ping', id: newUlid(), ts: new Date().toISOString(), nonce: 'f' }))
      expect(await closed).toBe(4429)
    },
    t(45_000),
  )

  it('a thread.read goes to the other devices, not the sender, and lowers unread in the next ready', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await k.connectedApp()
    const bridge = await k.bridge().connect()
    bridge.reply('general', 'unread one')
    const reply = await a.expectFrame('reply')
    const seq = reply.relay?.seq as number
    const c1 = await k.connectedApp()
    expect(c1.rec.of('ready', 'in')[0]?.unread).toEqual({ general: 1 })
    // Nothing read yet: the app is told so, which is how it finds the first unread row without counting from the end.
    expect(c1.rec.of('ready', 'in')[0]?.read_upto).toEqual({})
    a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: seq })
    await b.expectFrame('thread.read', (f) => f.up_to_seq === seq)
    await handled(a) // relay-side: b has the frame, and the sender's ping is answered in order after anything sent to it
    await sleep(t(150))
    expect(a.rec.of('thread.read', 'in')).toHaveLength(0)
    const c2 = await k.connectedApp()
    expect(c2.rec.of('ready', 'in')[0]?.unread).toEqual({})
    expect(c2.rec.of('ready', 'in')[0]?.read_upto).toEqual({ general: seq })
  })

  it('a non-silent system notice counts as unread in the next ready, a silent one does not', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge().connect()
    const notice = (text: string, silent: boolean) =>
      bridge.send({
        type: 'reply',
        silent,
        message: {
          id: newId('m'),
          thread_id: 'general',
          author: 'system',
          kind: 'text',
          text,
          format: 'plain',
          attachments: [],
          via: 'app',
          created_at: new Date().toISOString(),
        },
      })
    notice('quiet note', true)
    notice('loud note', false)
    await a.expectFrame('reply', (f) => f.message.text === 'loud note')
    const c = await k.connectedApp()
    expect(c.rec.of('ready', 'in')[0]?.unread).toEqual({ general: 1 })
  })
})
