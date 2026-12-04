// Replay, dedup, fan-out, error forwarding, history and config storage (spec 9 WP1 acceptance).
import { type JwkP256T, newId, newUlid, verifyOwnerFrame } from '@talos-app/protocol'
import { type FakeApp, type FakeBridge, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
        expect(row.message.text).toBe('Your Mac did not take a message (bad_frame): unknown thread general')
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
      expect(JSON.stringify(batch.frames)).toContain('Your Mac did not take a message (bad_frame)')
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

  it('forwards a message to the bridge with the owner signature fields untouched and a relay meta added', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k
      .bridge({ pinnedDevices: { [a.device.deviceId]: a.device.publicJwk }, autoReply: false })
      .connect()
    const sent = await a.sendMessage('general', 'Draft the release notes')
    await bridge.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
    const raw = bridge.rec.frames.find((r) => r.frame.id === sent.id && r.direction === 'in')?.raw as Record<
      string,
      unknown
    >
    const { relay: meta, ...rest } = raw
    expect(meta).toMatchObject({ seq: expect.any(Number), received_at: expect.any(String) })
    expect(rest).toEqual(sent)
    expect(await verifyOwnerFrame(raw, a.device.publicJwk)).toBe(true)
  })

  it('a message nobody could deliver is resent on the next bridge hello, once, and deduped by id', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const sent = await a.sendMessage('general', 'while you were out')
    await a.expectFrame('ack', (f) => f.ref === sent.id)
    const pin: Record<string, JwkP256T> = { [a.device.deviceId]: a.device.publicJwk }
    const first = await k.bridge({ pinnedDevices: pin, autoReply: false }).connect()
    await first.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
    await first.waitNotified('message')
    expect(first.notified.filter((f) => f.id === sent.id)).toHaveLength(1)
    await first.close()
    const second = await k.bridge({ pinnedDevices: pin, autoReply: false }).connect()
    await handled(second) // relay-side: the relay has handled the hello and answered in order; a resend would come before the pong
    await sleep(t(150))
    // consumed the first time, so it is not sent again
    expect(second.rec.of('message', 'in')).toHaveLength(0)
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

  it('stores a message once when the same client_msg_id arrives twice (different frame ids)', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
    const first = await a.sendMessage('general', 'only once')
    const clientMsgId = first.client_msg_id
    const second = await a.sendMessage('general', 'only once', { client_msg_id: clientMsgId })
    await a.expectFrame('ack', (f) => f.ref === second.id)
    await vi.waitFor(
      () => expect(bridge.rec.of('message', 'in').filter((f) => f.client_msg_id === clientMsgId)).toHaveLength(1),
      { timeout: t(10_000) },
    )
    // one seen; the relay has handled both sends (relay side) and what it forwarded to the Mac has arrived, then a quiet window
    await handled(a)
    await handled(bridge)
    await sleep(t(150))
    const rows = relay.runtime.store.db.prepare("select count(*) n from core_events where type = 'message'").get() as {
      n: number
    }
    expect(rows.n).toBe(1)
    const acks = a.rec.of('ack', 'in')
    expect(acks.find((x) => x.ref === first.id)?.seq).toBe(acks.find((x) => x.ref === second.id)?.seq)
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
    expect(stored.message.text).toContain('sig_invalid')
    expect(relay.runtime.store.getMeta(String(sent.client_msg_id)).receipt).toBe('not_delivered')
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

  it('history beyond the buffer with no bridge answers unavailable: mac_offline', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    // The buffer has been pruned at some point, so older history lives only on the Mac.
    relay.runtime.store.setState('floor', '10')
    a.send({ type: 'history.request', request_id: 'old', thread_id: 'general', before_seq: 5, limit: 20 })
    const page = await a.expectFrame('history.page', (f) => f.request_id === 'old')
    expect(page.unavailable).toBe('mac_offline')
    expect(page.messages).toEqual([])
    expect(page.has_more).toBe(false)
  })

  it('proxies history beyond the buffer to the bridge when it is online', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge().connect()
    relay.runtime.store.setState('floor', '10')
    a.send({ type: 'history.request', request_id: 'far', thread_id: 'general', before_seq: 5, limit: 20 })
    const asked = await bridge.expectFrame('history.request', (f) => f.request_id === 'far', { direction: 'in' })
    expect(asked.thread_id).toBe('general')
    bridge.send({
      type: 'history.page',
      request_id: 'far',
      thread_id: 'general',
      messages: [],
      has_more: false,
    })
    await a.expectFrame('history.page', (f) => f.request_id === 'far' && f.unavailable === undefined)
  })

  it('ready carries the legacy top-level mirror {telegram:off} on the default config and on a synced one (older app, R1-1)', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge().connect()
    const first = a.rec.of('ready', 'in')[0]?.agent_config as Record<string, unknown>
    expect(first.mirror).toEqual({ telegram: 'off' })
    const { mirror: _m, ...bare } = first // what the bridge's own config has: no mirror
    bridge.send({ type: 'config.sync', config: { ...bare, rev: 3 }, rev: 3 })
    await a.expectFrame('config.sync', (f) => f.rev === 3)
    const late = await k.connectedApp()
    const synced = late.rec.of('ready', 'in')[0]?.agent_config as Record<string, unknown>
    expect(synced.rev).toBe(3)
    expect(synced.mirror).toEqual({ telegram: 'off' })
  })

  it('config.sync reaches the apps as the bridge sent it: the legacy mirror and a key this relay does not know stay', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge().connect()
    const cfg = { ...(a.rec.of('ready', 'in')[0]?.agent_config as object) } as Record<string, unknown>
    const threads = (cfg.threads as Array<Record<string, unknown>>).map((t) => ({ ...t, future_field: 1 }))
    bridge.send({ type: 'config.sync', config: { ...cfg, rev: 4, threads, future_setting: { on: true } }, rev: 4 })
    await a.expectFrame('config.sync', (f) => f.rev === 4)
    const sent = a.rec.frames.find((x) => x.raw.type === 'config.sync' && x.raw.rev === 4)?.raw.config as Record<
      string,
      unknown
    >
    expect(sent.mirror).toEqual({ telegram: 'off' })
    expect(sent.future_setting).toEqual({ on: true })
    expect((sent.threads as Array<Record<string, unknown>>)[0]?.future_field).toBe(1)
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

  it('answers ping with pong, and unknown frames with bad_frame', async () => {
    const a = await kit(relay).connectedApp()
    a.send({ type: 'ping', nonce: 'x' })
    await a.expectFrame('pong', (f) => f.nonce === 'x')
    a.send({ type: 'not.a.frame' })
    expect((await a.expectFrame('error')).code).toBe('bad_frame')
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

  it('refuses a hello for a different device than the session is bound to (4401)', async () => {
    const { createDeviceKey } = await import('@talos-app/protocol')
    const { WebSocket } = await import('ws')
    const mine = await createDeviceKey()
    const other = await createDeviceKey()
    let reason = ''
    const hello = (deviceId: string, sessionDevice: string) =>
      new Promise<number | 'ready'>((resolve, reject) => {
        const ws = new WebSocket(`${relay.wsBase}/ws`, {
          headers: { ...relay.appHeaders, 'X-Test-Session': sessionDevice },
        })
        ws.on('open', () =>
          ws.send(
            JSON.stringify(
              mkFrame('hello', {
                role: 'app',
                device_id: deviceId,
                last_seq: 0,
                visible: true,
                client: { version: '0', standalone: true, platform: 'test' },
              }),
            ),
          ),
        )
        ws.on('message', () => {
          ws.close()
          resolve('ready')
        })
        ws.on('close', (code, why) => {
          reason = why.toString()
          resolve(code)
        })
        ws.on('error', reject)
      })
    expect(await hello(mine.deviceId, mine.deviceId)).toBe('ready')
    expect(await hello(mine.deviceId, other.deviceId)).toBe(4401)
    // The app wipes its queue on 4401 with no reason; this one says the tab only holds an old key, so it does not.
    expect(reason).toBe('device_changed')
  })
})
