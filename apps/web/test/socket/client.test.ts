// @vitest-environment node
import { type CardT, newId } from '@talos-app/protocol'
import { assertWebSentOnlyValidFrames, buildCard, FakeBridge, FakeRelay, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createSocketClient,
  MAX_MESSAGE_CHARS,
  type OutboxEntry,
  type SocketClient,
} from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'

// The real socket client against the testkit FakeRelay: every frame it sends parses as app->relay and every owner
// signature verifies on the raw JSON (spec 10.2 "Web contract").
describe('socketClient', () => {
  let relay: FakeRelay
  let client: SocketClient
  let storage: Storage

  beforeEach(async () => {
    relay = await new FakeRelay().start()
    storage = createMemoryStorage()
    client = createSocketClient({
      storage,
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
  })
  afterEach(async () => {
    client.close()
    await relay.stop()
  })

  async function online() {
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  }

  describe('socketClient against FakeRelay', () => {
    it('hello/ready fills threads and config', async () => {
      await online()
      const s = client.store.getState()
      expect(s.threads.map((t) => t.id)).toEqual(['general', 'inbox'])
      expect(s.config?.agent.name).toBe('Talos')
    })

    it('sends only valid app frames, all owner frames verify, and empty arrays are explicit', async () => {
      await online()
      const key = await client.deviceKey()
      if (!key) throw new Error('no key')
      await client.sendMessage({ threadId: 'general', text: 'hello' })
      await client.sendMessage({ threadId: 'general', text: 'second' })
      const card: CardT = buildCard({ thread_id: 'general', risk: 'high' })
      relay.sendToApps(mkFrame('card.create', { card }))
      await waitFor(() => client.store.getState().cards.length === 1, 2000, 'card')
      await client.resolveCard(card.id, {
        action: 'kill',
        payloadHash: card.payload_hash,
      })
      // the relay acks on store; only the bridge's config.sync{applied} settles the patch (docs/THREADS.md)
      const patched = client.patchConfig({ timezone: 'UTC' })
      await waitFor(
        () => relay.frames.some((f) => f.direction === 'from_app' && f.raw.type === 'config.patch'),
        2000,
        'patch',
      )
      const pf = relay.frames.find((f) => f.direction === 'from_app' && f.raw.type === 'config.patch')
      const cfgNow = client.store.getState().config
      if (!cfgNow) throw new Error('no config')
      relay.sendToApps(
        mkFrame('config.sync', {
          config: { ...cfgNow, rev: cfgNow.rev + 1 },
          rev: cfgNow.rev + 1,
          applied: pf?.raw.id as string,
        }),
      )
      await patched
      await client.updateInbox('e_01JBF40000000000000000000A', { state: 'done' }).catch(() => {})
      client.markThreadRead('general', 1)
      await client.loadHistory('general')
      await assertWebSentOnlyValidFrames(relay, { [key.deviceId]: key.publicJwk })
      const message = relay.frames.find((f) => f.direction === 'from_app' && f.raw.type === 'message')
      expect(message?.text).toContain('"attachments":[]')
    })

    it('holds owner frames while unpinned and sends the same bytes after the pin', async () => {
      await client.ensureDevice()
      await client.start({ pinned: false })
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
      const res = await client.sendMessage({ threadId: 'general', text: 'held' })
      expect(res.state).toBe('held_unpinned')
      expect(relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'message')).toHaveLength(0)
      expect(client.outboxSize()).toBe(1)
      const held = await storage.all<OutboxEntry>('outbox')
      expect(held).toHaveLength(1)
      client.setPinned(true)
      await waitFor(
        () => relay.frames.some((f) => f.direction === 'from_app' && f.raw.type === 'message'),
        2000,
        'delivery',
      )
      // The signed bytes saved while held are the bytes that reach the relay: nothing was re-signed at pin time.
      const delivered = relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'message')
      expect(delivered).toHaveLength(1)
      expect(delivered[0]?.text).toBe(held[0]?.bytes)
      await waitFor(() => client.outboxSize() === 0, 2000, 'ack clears outbox')
    })

    it('reconnects with backoff after a drop and catches up from last_seq: a reply sent while away arrives', async () => {
      await online()
      const bridge = await new FakeBridge({ relayWs: relay.wsBase, key: relay.bridgeKey }).connect()
      try {
        await client.sendMessage({ threadId: 'general', text: 'one' })
        await waitFor(() => client.store.getState().lastSeq > 0, 2000, 'seq')
        const before = client.store.getState().lastSeq
        // Hold the client off the relay so the reply below is only in the relay's buffer when it comes back.
        relay.holdApps = true
        const dropped = waitFor(() => client.store.getState().connection !== 'online', 2000, 'dropped')
        relay.dropApps()
        await dropped
        bridge.reply('general', 'said while you were away')
        await waitFor(
          () =>
            relay.stored.some((f) => (f.message as { text?: string } | undefined)?.text === 'said while you were away'),
          2000,
          'reply stored',
        )
        expect(client.store.getState().connection).not.toBe('online')
        expect(
          client.store.getState().messages.general?.some((m) => m.text === 'said while you were away') ?? false,
        ).toBe(false)
        // The client tried to come back while the reply sat in the relay, and was refused.
        await waitFor(() => relay.heldOff >= 1, 6000, 'refused while away')
        relay.holdApps = false
        await waitFor(() => client.store.getState().connection === 'online', 6000, 'back')
        await waitFor(
          () => (client.store.getState().messages.general ?? []).some((m) => m.text === 'said while you were away'),
          4000,
          'the missed reply',
        )
        expect(client.store.getState().lastSeq).toBeGreaterThan(before)
        const hello = relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'hello')
        expect(hello.length).toBeGreaterThanOrEqual(2)
        const lastHello = hello[hello.length - 1]?.raw as { last_seq: number } | undefined
        expect(lastHello?.last_seq).toBe(before)
      } finally {
        await bridge.close()
      }
    })

    it('a relay reply updates the store, bumps unread, and a receipt updates the owner message', async () => {
      await online()
      const res = await client.sendMessage({ threadId: 'general', text: 'q' })
      relay.sendToApps(mkFrame('receipt', { message_id: res.clientMsgId, state: 'seen' }))
      await waitFor(() => client.store.getState().messages.general?.[0]?.receipt === 'seen', 2000, 'seen')
      relay.sendToApps(
        mkFrame('reply', {
          message: {
            id: newId('m'),
            thread_id: 'general',
            author: 'agent',
            kind: 'text',
            text: 'a',
            format: 'markdown',
            attachments: [],
            via: 'app',
            created_at: new Date().toISOString(),
          },
        }),
      )
      await waitFor(() => (client.store.getState().unread.general ?? 0) === 1, 2000, 'unread')
    })
  })
})

// Package C review round (socket side): the frame cap counts bytes like the relay does, a reply shows its quote at once,
// and coming back to the front does not restart a connection the relay refused.
// Below it: a dead socket is noticed quickly when the app comes back to the front, and an unsaved send is tried again.
describe('send guards review', () => {
  let relay: FakeRelay | null = null
  const doc = new EventTarget()
  const g = globalThis as Record<string, unknown>
  beforeAll(() => {
    g.window = new EventTarget()
    g.document = doc
  })
  afterAll(() => {
    g.window = undefined
    g.document = undefined
  })
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  /** Keeps every socket it opens, so a test can end one the way the relay would. */
  class TrackedWS extends WebSocket {
    static all: TrackedWS[] = []
    constructor(url: string | URL) {
      super(url)
      TrackedWS.all.push(this)
    }
  }

  type Opts = Partial<Parameters<typeof createSocketClient>[0]>
  async function setup(over: Opts = {}, storage = createMemoryStorage()) {
    relay = await new FakeRelay().start()
    const client = createSocketClient({
      storage,
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
      ...over,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    return { client, storage, relay }
  }
  const hellos = () => (relay?.frames ?? []).filter((f) => f.direction === 'from_app' && f.raw.type === 'hello').length

  describe('frame cap is bytes, not UTF-16 units', () => {
    it('a stored frame of 100,000 CJK characters (300 KB on the wire) is failed, not sent', async () => {
      const storage = createMemoryStorage()
      const id = newId('m').replace('m_', '').padEnd(26, '0').slice(0, 26)
      const text = '漢'.repeat(100_000)
      const bytes = JSON.stringify({ v: 1, type: 'message', id, text })
      expect(bytes.length).toBeLessThan(256 * 1024) // under the cap by units...
      expect(new TextEncoder().encode(bytes).length).toBeGreaterThan(256 * 1024) // ...over it by bytes
      const entry: OutboxEntry = {
        id,
        order: 1,
        kind: 'message',
        clientMsgId: newId('m'),
        threadId: 'general',
        bytes,
      }
      await storage.put('outbox', entry.id, entry)
      const { client, relay } = await setup({}, storage)
      try {
        await waitFor(() => client.meta.getState().failed[entry.clientMsgId] === 'final', 2000, 'marked failed')
        expect(relay.frames.some((f) => f.direction === 'from_app' && f.raw.id === entry.id)).toBe(false)
        client.retryMessage(entry.clientMsgId) // and Retry cannot put it back on the wire
        expect(client.meta.getState().failed[entry.clientMsgId]).toBe('final')
        expect(relay.frames.some((f) => f.direction === 'from_app' && f.raw.id === entry.id)).toBe(false)
      } finally {
        client.close()
      }
    })

    it('control: 30,000 CJK characters (90 KB on the wire) still go', async () => {
      const { client, relay } = await setup()
      try {
        await client.sendMessage({ threadId: 'general', text: '漢'.repeat(30_000) })
        await waitFor(
          () => relay.frames.some((f) => f.direction === 'from_app' && f.raw.type === 'message'),
          3000,
          'delivered',
        )
      } finally {
        client.close()
      }
    })
  })

  describe('a reply shows its quote at once', () => {
    it('the row shown while the message is queued already has reply_to, and the frame carries it', async () => {
      const { client, relay } = await setup({}, createMemoryStorage())
      try {
        client.store.setState((s) => ({ ...s, devicePinned: false }))
        const parent = newId('m')
        const res = await client.sendMessage({ threadId: 'general', text: 'thanks', replyTo: parent })
        const row = client.store.getState().messages.general?.find((m) => m.id === res.clientMsgId)
        expect(row?.reply_to).toBe(parent)
        client.setPinned(true)
        await waitFor(
          () => relay.frames.some((f) => f.direction === 'from_app' && f.raw.reply_to === parent),
          3000,
          'reply_to on the wire',
        )
      } finally {
        client.close()
      }
    })
  })

  describe('coming back to the front after a refused session', () => {
    const show = () => doc.dispatchEvent(new Event('visibilitychange'))

    it('does not start new connection attempts once the relay has refused the session (4401)', async () => {
      TrackedWS.all = []
      const { client } = await setup({ WebSocketImpl: TrackedWS as never, isVisible: () => true })
      try {
        expect(hellos()).toBe(1)
        const sock = TrackedWS.all.at(-1)
        sock?.onclose?.({ code: 4401 } as CloseEvent)
        expect(client.meta.getState().authFailed).toBe(true)
        show()
        await new Promise((r) => setTimeout(r, t(400)))
        expect(TrackedWS.all).toHaveLength(1) // no new socket
        expect(hellos()).toBe(1)
      } finally {
        client.close()
      }
    })
  })

  /** A real WebSocket that can be made to ignore the relay's `pong`, i.e. a socket that died while the phone slept. */
  class DeafWS extends WebSocket {
    static deaf = false
    /** The pongs that reached the client (a deaf socket swallows them, so they are not counted). */
    static pongs = 0
    constructor(url: string | URL) {
      super(url)
      this.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string' || JSON.parse(ev.data).type !== 'pong') return
        if (DeafWS.deaf) ev.stopImmediatePropagation()
        else DeafWS.pongs++
      })
    }
  }

  describe('D5 sending guards', () => {
    it('a message over 32,000 characters is refused up front: nothing stored, shown or sent', async () => {
      const { client, storage, relay } = await setup()
      try {
        await expect(
          client.sendMessage({ threadId: 'general', text: 'x'.repeat(MAX_MESSAGE_CHARS + 1) }),
        ).rejects.toMatchObject({
          code: 'too_large',
        })
        expect(client.outboxSize()).toBe(0)
        expect(await storage.all('outbox')).toHaveLength(0)
        expect(client.store.getState().messages.general ?? []).toHaveLength(0)
        expect(relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'message')).toHaveLength(0)
      } finally {
        client.close()
      }
    })

    it('a signed frame already stored past 256 KB (from an old build) is never sent: no 1009 loop, later messages go', async () => {
      const storage = createMemoryStorage()
      const id = newId('m').replace('m_', '').padEnd(26, '0').slice(0, 26)
      const entry: OutboxEntry = {
        id,
        order: 1,
        kind: 'message',
        clientMsgId: newId('m'),
        threadId: 'general',
        bytes: JSON.stringify({ v: 1, type: 'message', id, text: 'x'.repeat(300_000) }),
      }
      await storage.put('outbox', entry.id, entry)
      const { client, relay } = await setup({}, storage)
      try {
        await waitFor(() => client.meta.getState().failed[entry.clientMsgId] === 'final', 2000, 'marked failed')
        const res = await client.sendMessage({ threadId: 'general', text: 'short one behind it' })
        await waitFor(
          () =>
            relay.frames.some(
              (f) => f.direction === 'from_app' && f.raw.type === 'message' && f.raw.text === 'short one behind it',
            ),
          3000,
          'short message delivered',
        )
        expect(relay.frames.some((f) => f.direction === 'from_app' && f.raw.id === entry.id)).toBe(false)
        expect(hellos()).toBe(1) // never reconnected
        expect(res.state).toBe('sent')
      } finally {
        client.close()
      }
    })

    it('discardMessage drops a failed message from the outbox, storage, timeline and failed list', async () => {
      const { client, storage } = await setup()
      try {
        client.store.setState((s) => ({ ...s, devicePinned: false }))
        const res = await client.sendMessage({ threadId: 'general', text: 'will not go' })
        const [entry] = await storage.all<OutboxEntry>('outbox')
        if (!entry) throw new Error('no entry')
        expect(client.store.getState().messages.general).toHaveLength(1)
        await client.discardMessage(res.clientMsgId)
        expect(client.outboxSize()).toBe(0)
        expect(await storage.all('outbox')).toHaveLength(0)
        expect(client.store.getState().messages.general ?? []).toHaveLength(0)
        expect(client.meta.getState().queuedIds).not.toContain(res.clientMsgId)
      } finally {
        client.close()
      }
    })
  })

  describe('D16 coming back to the app', () => {
    const show = () => doc.dispatchEvent(new Event('visibilitychange'))

    // The probe waits wakeProbeMs for the pong; the real default (10 s) is covered by test/socket-probe.test.ts on fake timers.
    const PROBE = { WebSocketImpl: DeafWS as never, isVisible: () => true, wakeProbeMs: 200 }

    it('a socket that no longer answers is dropped when the probe finds it dead, and reconnects', async () => {
      DeafWS.deaf = false
      const { client } = await setup(PROBE)
      try {
        expect(hellos()).toBe(1)
        DeafWS.deaf = true
        show()
        await waitFor(() => hellos() === 2, t(6000), 'reconnected')
        DeafWS.deaf = false
        await waitFor(() => client.store.getState().connection === 'online', 4000, 'online again')
      } finally {
        DeafWS.deaf = false
        client.close()
      }
    })
  })

  describe('D31 a send that could not be saved', () => {
    it('is retried on a timer, with no reconnect needed', async () => {
      const storage = createMemoryStorage()
      const put = storage.put.bind(storage)
      let outboxPuts = 0
      storage.put = async (store, key, value) => {
        // the first put is the signed frame; the second, the written mark, fails once (the frame stays queued)
        if (store === 'outbox' && ++outboxPuts === 2) throw new DOMException('quota', 'QuotaExceededError')
        return put(store, key, value)
      }
      const { client, relay } = await setup({ flushRetryMs: 50 }, storage)
      try {
        await client.sendMessage({ threadId: 'general', text: 'hello' })
        await waitFor(
          () => relay.frames.some((f) => f.direction === 'from_app' && f.raw.type === 'message'),
          4000,
          'message sent after the retry',
        )
        expect(hellos()).toBe(1)
      } finally {
        client.close()
      }
    })
  })
})

// A flush pass that runs before a new send has registered for its answer (#728): the message still goes out once, in
// order, a failed first write is still retried on its own, and the send reports what happened. Real client, fake relay.
describe('outbox flush caller', () => {
  vi.setConfig({ testTimeout: t(40_000) })

  let relay: FakeRelay
  let client: SocketClient
  /** Around the first save of a message, before and after the row lands in storage. */
  let beforeSave: ((text: string) => Promise<void> | void) | undefined
  let afterSave: ((text: string) => Promise<void> | void) | undefined
  /** Runs before the mark that says a message is about to be written; a throw makes that write fail. */
  let beforeMark: ((text: string) => void) | undefined

  function hookedStorage(): Storage {
    const inner = createMemoryStorage()
    return {
      ...inner,
      async put(store, key, value) {
        if (store !== 'outbox') return inner.put(store, key, value)
        const row = value as { bytes: string; writtenAt?: number | null }
        const text = (JSON.parse(row.bytes) as { text: string }).text
        if (row.writtenAt !== null) {
          beforeMark?.(text)
          return inner.put(store, key, value)
        }
        await beforeSave?.(text)
        await inner.put(store, key, value)
        await afterSave?.(text)
      },
    }
  }

  async function start(saveOrderCapMs?: number) {
    client = createSocketClient({
      storage: hookedStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
      flushRetryMs: 30,
      saveOrderCapMs,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await online()
  }
  const online = () => waitFor(() => client.store.getState().connection === 'online', 4000, 'online')

  beforeEach(async () => {
    beforeSave = undefined
    afterSave = undefined
    beforeMark = undefined
    relay = await new FakeRelay().start()
  })
  afterEach(async () => {
    client.close()
    await relay.stop()
  })

  const sent = () =>
    relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'message').map((f) => f.raw.text)
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
  const send = (text: string) => client.sendMessage({ threadId: 'general', text })
  const gate = () => {
    let open!: () => void
    const wait = new Promise<void>((r) => {
      open = r
    })
    return { wait, open }
  }
  /** Starts a pass inside the push itself: the queue count is what the push publishes. */
  function flushWhenQueued() {
    const stop = client.meta.subscribe((s) => {
      if (s.queuedIds.length === 0) return
      stop()
      client.setPinned(true)
    })
  }
  async function reconnect() {
    const before = relay.frames.filter((f) => f.raw.type === 'hello').length
    client.reconnect()
    await waitFor(() => relay.frames.filter((f) => f.raw.type === 'hello').length > before, 4000, 'a new hello')
    await online()
    await sleep(t(60)) // the new connection's pass has read the shared queue
  }

  /**
   * Each puts a pass between "the row can be seen" and "its send waits for a flush", then returns the send's answer. The last
   * value is that answer when the first write fails: 'sent' where the automatic retry is through before the save answers.
   */
  const windows: Array<[string, () => Promise<{ state: string }>, string]> = [
    [
      'as the message joins the queue',
      async () => {
        await start()
        flushWhenQueued()
        return send('new')
      },
      'queued',
    ],
    [
      'as it joins the queue, its save having outlasted the wait for order',
      async () => {
        await start(30)
        beforeSave = () => sleep(t(90))
        flushWhenQueued()
        return send('new')
      },
      'queued',
    ],
    [
      'on a reconnect that reads the row back before its save has answered',
      async () => {
        await start()
        const answer = gate()
        afterSave = () => answer.wait
        const res = send('new')
        await sleep(20)
        await reconnect()
        await sleep(t(60)) // past flushRetryMs: a failed first write has been retried
        answer.open()
        return res
      },
      'sent',
    ],
  ]

  describe.each(windows)('a pass that runs %s', (_name, run, afterFailure) => {
    it('sends it once, and its send reports it sent', async () => {
      const res = await run()
      expect(res.state).toBe('sent')
      await waitFor(() => client.outboxSize() === 0, 4000, 'acked')
      expect(sent()).toEqual(['new'])
    })

    it('retries a failed first write on its own, once', async () => {
      let failures = 0
      beforeMark = () => {
        if (failures++ === 0) throw new Error('the first write fails')
      }
      const res = await run()
      expect(res.state).toBe(afterFailure)
      await waitFor(() => sent().length === 1, 4000, 'retried on its own')
      expect(client.meta.getState().failed).toEqual({})
      await sleep(t(60))
      expect(sent()).toEqual(['new'])
    })
  })

  it.each([
    ['still waits for its ack', true],
    ['is acked and gone from the queue', false],
  ])('a message sent before its save answers, which %s, is reported sent and goes out once', async (_name, swallow) => {
    await start()
    const answer = gate()
    afterSave = () => answer.wait
    const res = send('new')
    await sleep(20)
    relay.swallowAcks = swallow
    await reconnect() // reads the saved row back
    await waitFor(() => sent().length === 1, 4000, 'sent')
    if (!swallow) await waitFor(() => client.outboxSize() === 0, 4000, 'acked')
    answer.open()
    expect((await res).state).toBe('sent')
    await sleep(t(60))
    expect(sent()).toEqual(['new'])
    expect(client.outboxSize()).toBe(swallow ? 1 : 0)
  })

  it('a save that reports a failure after its row was read back and sent does not hand the words back', async () => {
    await start()
    const answer = gate()
    afterSave = async () => {
      await answer.wait
      throw new Error('the save failed late')
    }
    const res = send('new')
    await sleep(20)
    await reconnect()
    await waitFor(() => sent().length === 1, 4000, 'sent')
    answer.open()
    expect((await res).state).toBe('sent')
    expect(sent()).toEqual(['new'])
  })

  it('a message whose writes keep failing before its save answers is retried once, then waits for a tap', async () => {
    await start()
    const answer = gate()
    afterSave = () => answer.wait
    let writes = 0
    beforeMark = () => {
      writes++
      throw new Error('every write fails')
    }
    const res = send('new')
    await sleep(20)
    await reconnect()
    await waitFor(() => Object.values(client.meta.getState().failed)[0] === 'retry', 4000, 'offered to the owner')
    await sleep(t(100)) // several flushRetryMs: no further try
    // the first write, the automatic retry, and the save of "held" with the row
    expect(writes).toBeLessThanOrEqual(3)
    answer.open()
    expect((await res).state).toBe('queued')
    expect(sent()).toEqual([])
  })

  it('Retry sends a message again on the socket that carried it when that write was refused', async () => {
    await start()
    relay.swallowAcks = true
    const res = await send('refused')
    await waitFor(() => sent().length === 1, 4000, 'sent')
    const frame = relay.frames.find((f) => f.direction === 'from_app' && f.raw.type === 'message')
    relay.sendToApps(mkFrame('error', { ref: String(frame?.raw.id), code: 'internal', message: 'x' }))
    await waitFor(() => client.meta.getState().failed[res.clientMsgId] === 'retry', 4000, 'failed')
    client.retryMessage(res.clientMsgId)
    await waitFor(() => sent().length === 2, 4000, 'sent again')
    expect(client.meta.getState().failed).toEqual({})
  })

  it('a save that lands but never answers does not block the queue', async () => {
    await start(100)
    const never = gate()
    afterSave = (text) => (text === 'hung' ? never.wait : undefined)
    void send('hung').catch(() => {})
    await sleep(20)
    await reconnect()
    expect((await send('later')).state).toBe('sent')
    await waitFor(() => sent().length === 2, 4000, 'both sent')
    expect(sent()).toEqual(['hung', 'later'])
    never.open()
  })
})

// A transcript (.txt) upload hit the relay's "csrf content type" refusal because text/plain is a type an HTML form can send.
// The client now sends such a file as application/octet-stream with its real type in X-Talos-File-Type.
describe('text upload', () => {
  function rig() {
    const seen: Array<{ headers: Record<string, string>; body: unknown }> = []
    const client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://127.0.0.1:9/ws',
      isOnline: () => false,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        seen.push({ headers: init.headers as Record<string, string>, body: init.body })
        const h = init.headers as Record<string, string>
        return Response.json({
          media_id: 'md_01J00000000000000000000000',
          kind: 'file',
          role: 'attachment',
          mime: h['X-Talos-File-Type'] ?? h['Content-Type'],
          name: decodeURIComponent(h['X-Talos-Name'] as string),
          size: (init.body as Uint8Array).length,
          sha256: h['X-Talos-Sha256'],
        })
      }) as unknown as typeof fetch,
    })
    return { client, seen }
  }

  describe('uploading a text file', () => {
    const cases: Array<[string, string, string]> = [
      ['call.txt', 'text/plain', 'text/plain'],
      ['call.txt', 'text/plain;charset=utf-8', 'text/plain'],
      ['call.txt', '', 'text/plain'],
      ['call.md', '', 'text/markdown'],
      ['call.md', 'text/markdown', 'text/markdown'],
      ['call.csv', 'text/csv', 'text/csv'],
      ['call.csv', '', 'text/csv'],
      ['call.vtt', '', 'text/vtt'],
      ['call.srt', '', 'application/x-subrip'],
      ['data.json', 'application/json', 'application/json'],
    ]
    for (const [name, type, real] of cases)
      it(`${name} (browser type "${type}") goes as octet-stream and names ${real}`, async () => {
        const { client, seen } = rig()
        await client.uploadMedia(new Blob(['hi\n'], { type }), { name })
        const h = seen[0]?.headers as Record<string, string>
        expect(h['Content-Type']).toBe('application/octet-stream')
        expect(h['X-Talos-File-Type']).toBe(real)
        expect(h['X-Talos-CSRF']).toBe('1')
        client.close()
      })

    it('never puts a form-sendable type on the wire, whatever the file', async () => {
      const { client, seen } = rig()
      await client.uploadMedia(new Blob(['x'], { type: 'text/plain' }), { name: 'weird.bin' })
      await client.uploadMedia(new Blob(['x'], { type: 'multipart/form-data' }), { name: 'f.dat' })
      for (const s of seen) expect(s.headers['Content-Type']).toBe('application/octet-stream')
      // not a text format by name: no file-type header to claim
      expect(seen[0]?.headers['X-Talos-File-Type']).toBe('text/plain')
      expect(seen[1]?.headers['X-Talos-File-Type']).toBeUndefined()
      client.close()
    })

    it('leaves pdf, images and audio exactly as they were', async () => {
      const { client, seen } = rig()
      await client.uploadMedia(new Blob(['%PDF-'], { type: 'application/pdf' }), { name: 'a.pdf' })
      await client.uploadMedia(new Blob(['x'], { type: 'image/png' }), { name: 'a.png' })
      await client.uploadMedia(new Blob(['x'], { type: 'audio/webm' }), { name: 'v.webm' })
      expect(seen.map((s) => s.headers['Content-Type'])).toEqual(['application/pdf', 'image/png', 'audio/webm'])
      for (const s of seen) expect(s.headers['X-Talos-File-Type']).toBeUndefined()
      client.close()
    })
  })
})

// The web client tells the relay someone is at the screen: a throttled visibility frame on pointer/key/touch/scroll,
// never while hidden. The relay mutes pushes only for a visible screen that reported within 60 s.
describe('activity report', () => {
  let relay: FakeRelay | undefined
  let client: SocketClient | undefined
  const g = globalThis as Record<string, unknown>
  let fakeWindow: EventTarget
  let t = Date.parse('2026-10-28T15:00:00Z')
  let visible = true

  beforeEach(() => {
    fakeWindow = new EventTarget()
    g.window = fakeWindow
    g.document = new EventTarget()
    visible = true
    t = Date.parse('2026-10-28T15:00:00Z')
  })
  afterEach(async () => {
    client?.close()
    await relay?.stop()
    delete g.window
    delete g.document
  })

  const visibilityFrames = () =>
    (relay as FakeRelay).frames
      .filter((f) => f.direction === 'from_app' && f.raw.type === 'visibility')
      .map((f) => f.raw)

  async function start() {
    relay = await new FakeRelay().start()
    const c = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      isOnline: () => true,
      isVisible: () => visible,
      now: () => t,
    })
    client = c
    await c.ensureDevice()
    await c.start({ pinned: true })
    await waitFor(() => c.store.getState().connection === 'online', 4000, 'online')
  }

  describe('activity reports', () => {
    it('sends a visible frame on activity, at most once per 15 s, and none while hidden', async () => {
      await start()
      expect(visibilityFrames()).toHaveLength(0)
      fakeWindow.dispatchEvent(new Event('keydown'))
      await waitFor(() => visibilityFrames().length === 1, 3000, 'first report')
      expect(visibilityFrames()[0]?.state).toBe('visible')
      fakeWindow.dispatchEvent(new Event('keydown')) // inside 15 s: throttled
      t += 14_000
      fakeWindow.dispatchEvent(new Event('touchstart'))
      await new Promise((r) => setTimeout(r, 100)) // timing-ok: negative window: inside 15 s nothing more is sent
      expect(visibilityFrames()).toHaveLength(1)
      t += 2_000
      fakeWindow.dispatchEvent(new Event('pointerdown'))
      await waitFor(() => visibilityFrames().length === 2, 3000, 'second report')
      visible = false
      t += 60_000
      fakeWindow.dispatchEvent(new Event('wheel'))
      await new Promise((r) => setTimeout(r, 100)) // timing-ok: negative window: a hidden page sends nothing
      expect(visibilityFrames()).toHaveLength(2)
    })
  })
})
