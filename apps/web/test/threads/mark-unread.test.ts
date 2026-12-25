// @vitest-environment node
import { newId, RUN_MAX_AGE_MS, type ThreadT } from '@talos-app/protocol'
import { FakeRelay, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_SIGNED_FRAME_BYTES } from '../../src/lib/socket-constants.ts'
import { createSocketClient, type OutboxEntry, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'

// D36 and D38 on the REAL socket client against the fake relay: mark unread goes to the relay and the relay's answer sets
// the count and the mark; a `not_delivered` receipt (live, or in `ready`) sticks and a later catch-up row does not turn it
// back into "Sent".
describe('mark unread and lost', () => {
  let relay: FakeRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const reply = (thread_id: string, text: string) =>
    mkFrame('reply', {
      message: {
        id: newId('m'),
        thread_id,
        author: 'agent',
        kind: 'text',
        text,
        format: 'markdown',
        attachments: [],
        via: 'app',
        created_at: new Date().toISOString(),
      },
    })

  async function online() {
    relay = await new FakeRelay().start()
    const client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    return { client, relay }
  }
  const readyFrame = (extra: Record<string, unknown>) =>
    mkFrame('ready', {
      session_id: 'sess_test',
      policy: { max_frame_bytes: 262144, ping_ms: 25000 },
      server_seq: 0,
      presence: { bridge_online: true, last_seen: null, queue_depth: 0 },
      ...extra,
    })

  describe('D36 mark unread on the real client', () => {
    it('sends thread.unread, shows one unread at once, and takes the relay answer (count and mark)', async () => {
      const { client, relay } = await online()
      try {
        relay.sendToApps(reply('general', 'hello'))
        await waitFor(() => (client.store.getState().unread.general ?? 0) === 1, 3000, 'unread')
        client.markThreadRead('general', 50)
        expect(client.store.getState().unread.general).toBe(0)
        client.store.setState({ readUpto: { general: 50 } })

        expect(client.markThreadUnread('general')).toBe(true)
        expect(client.store.getState().unread.general).toBe(1)
        await waitFor(() => relay.rec.of('thread.unread', 'from_app').length === 1, 3000, 'frame reached the relay')

        // the relay answers with the truth: three unread, the mark under the first of them
        relay.sendToApps(mkFrame('thread.unread', { thread_id: 'general', up_to_seq: 41, count: 3 }))
        await waitFor(() => client.store.getState().unread.general === 3, 3000, 'count from the relay')
        expect(client.store.getState().readUpto?.general).toBe(41)

        // no mark in the answer (the rows aged out): the mark stays, the count is at least one
        relay.sendToApps(mkFrame('thread.unread', { thread_id: 'general', count: 1 }))
        await waitFor(() => client.store.getState().unread.general === 1, 3000, 'count one')
        expect(client.store.getState().readUpto?.general).toBe(41)
      } finally {
        client.close()
      }
    })

    it('offline it changes nothing and says so', async () => {
      const { client, relay } = await online()
      client.close()
      await relay.stop()
      expect(client.markThreadUnread('general')).toBe(false)
      expect(client.store.getState().unread.general ?? 0).toBe(0)
    })
  })

  describe('D38 not_delivered on the real client', () => {
    it('a live receipt marks the row, and a catch-up copy of the message does not turn it back into Sent', async () => {
      const { client, relay } = await online()
      try {
        const sent = await client.sendMessage({ threadId: 'general', text: 'anyone home?' })
        await waitFor(
          () => client.store.getState().messages.general?.some((m) => m.id === sent.clientMsgId) === true,
          3000,
          'row',
        )
        relay.sendToApps(mkFrame('receipt', { message_id: sent.clientMsgId, state: 'not_delivered' }))
        await waitFor(
          () =>
            client.store.getState().messages.general?.find((m) => m.id === sent.clientMsgId)?.receipt ===
            'not_delivered',
          3000,
          'receipt',
        )
        const row = client.store.getState().messages.general?.find((m) => m.id === sent.clientMsgId)
        relay.sendToApps(
          mkFrame('message.stored', { client_msg_id: sent.clientMsgId, message: { ...row, receipt: 'sent', seq: 9 } }),
        )
        await waitFor(
          () => client.store.getState().messages.general?.find((m) => m.id === sent.clientMsgId)?.seq === 9,
          3000,
          'stored',
        )
        expect(client.store.getState().messages.general?.find((m) => m.id === sent.clientMsgId)?.receipt).toBe(
          'not_delivered',
        )
      } finally {
        client.close()
      }
    })

    it('Delete works on a row that already left the outbox (it was acked and stored)', async () => {
      const { client, relay } = await online()
      try {
        const sent = await client.sendMessage({ threadId: 'general', text: 'gone for good' })
        await waitFor(
          () => client.store.getState().messages.general?.some((m) => m.id === sent.clientMsgId) === true,
          3000,
          'row',
        )
        await waitFor(() => relay.rec.of('message', 'from_app').length === 1, 3000, 'reached the relay')
        relay.sendToApps(mkFrame('receipt', { message_id: sent.clientMsgId, state: 'not_delivered' }))
        await waitFor(
          () =>
            client.store.getState().messages.general?.find((m) => m.id === sent.clientMsgId)?.receipt ===
            'not_delivered',
          3000,
          'receipt',
        )
        await client.discardMessage(sent.clientMsgId)
        expect(client.store.getState().messages.general?.some((m) => m.id === sent.clientMsgId)).toBe(false)
      } finally {
        client.close()
      }
    })

    it('ready.not_delivered marks a row this device held while it was away', async () => {
      const { client, relay } = await online()
      try {
        const sent = await client.sendMessage({ threadId: 'general', text: 'sent before I closed the lid' })
        await waitFor(
          () => client.store.getState().messages.general?.some((m) => m.id === sent.clientMsgId) === true,
          3000,
          'row',
        )
        relay.sendToApps(readyFrame({ not_delivered: [sent.clientMsgId] }))
        await waitFor(
          () =>
            client.store.getState().messages.general?.find((m) => m.id === sent.clientMsgId)?.receipt ===
            'not_delivered',
          3000,
          'ready marks it',
        )
      } finally {
        client.close()
      }
    })

    it('a row that only arrives after ready.not_delivered (a catch-up on a device that lacked it) is not shown as Sent', async () => {
      const { client, relay } = await online()
      try {
        const id = newId('m')
        relay.sendToApps(readyFrame({ not_delivered: [id] }))
        await sleep(80)
        relay.sendToApps(
          mkFrame('message.stored', {
            client_msg_id: id,
            message: {
              id,
              thread_id: 'general',
              seq: 12,
              author: 'owner',
              kind: 'text',
              text: 'sent from my other phone',
              format: 'plain',
              attachments: [],
              via: 'app',
              receipt: 'sent',
              created_at: new Date().toISOString(),
            },
          }),
        )
        await waitFor(() => client.store.getState().messages.general?.some((m) => m.id === id) === true, 3000, 'row')
        expect(client.store.getState().messages.general?.find((m) => m.id === id)?.receipt).toBe('not_delivered')
      } finally {
        client.close()
      }
    })

    it('an unknown receipt word on a message degrades that one field, never the row', async () => {
      const { Message } = await import('@talos-app/protocol')
      const m = Message.parse({
        id: newId('m'),
        thread_id: 'general',
        author: 'owner',
        kind: 'text',
        text: 'x',
        receipt: 'from_the_future',
        created_at: new Date().toISOString(),
      })
      expect(m.receipt).toBeUndefined()
      expect(m.text).toBe('x')
    })
  })

  describe('review findings', () => {
    it('catchup.reset keeps a row the relay gave up on (it is the only copy), and drops the others below the window', async () => {
      const { client, relay } = await online()
      try {
        const sent = await client.sendMessage({ threadId: 'general', text: 'the only copy' })
        await waitFor(
          () => client.store.getState().messages.general?.some((m) => m.id === sent.clientMsgId) === true,
          3000,
          'row',
        )
        relay.sendToApps(
          mkFrame('message.stored', {
            client_msg_id: sent.clientMsgId,
            message: {
              id: sent.clientMsgId,
              thread_id: 'general',
              seq: 1,
              author: 'owner',
              kind: 'text',
              text: 'the only copy',
              format: 'plain',
              attachments: [],
              via: 'app',
              created_at: new Date().toISOString(),
            },
          }),
        )
        await waitFor(
          () => client.store.getState().messages.general?.find((m) => m.id === sent.clientMsgId)?.seq === 1,
          3000,
          'stored',
        )
        const other = newId('m')
        relay.sendToApps(
          mkFrame('reply', {
            message: {
              id: other,
              thread_id: 'general',
              seq: 2,
              author: 'agent',
              kind: 'text',
              text: 'old reply',
              format: 'markdown',
              attachments: [],
              via: 'app',
              created_at: new Date().toISOString(),
            },
          }),
        )
        await waitFor(
          () => client.store.getState().messages.general?.some((m) => m.id === other) === true,
          3000,
          'reply',
        )
        relay.sendToApps(mkFrame('receipt', { message_id: sent.clientMsgId, state: 'not_delivered' }))
        await waitFor(
          () =>
            client.store.getState().messages.general?.find((m) => m.id === sent.clientMsgId)?.receipt ===
            'not_delivered',
          3000,
          'lost',
        )
        relay.sendToApps(mkFrame('catchup.reset', { min_seq: 10 }))
        await waitFor(
          () => client.store.getState().messages.general?.some((m) => m.id === other) === false,
          3000,
          'reset',
        )
        const left = client.store.getState().messages.general ?? []
        expect(left.map((m) => m.id)).toEqual([sent.clientMsgId])
        expect(left[0]?.receipt).toBe('not_delivered')
      } finally {
        client.close()
      }
    })

    it('Mark read that needs a connection changes nothing offline, and reports false', async () => {
      const { client, relay } = await online()
      relay.sendToApps(reply('general', 'hello'))
      await waitFor(() => (client.store.getState().unread.general ?? 0) === 1, 3000, 'unread')
      client.close()
      await relay.stop()
      expect(client.markThreadRead('general', 5, { needConnection: true })).toBe(false)
      expect(client.store.getState().unread.general).toBe(1)
      // reading an open thread still clears the badge at once (Timeline), the mark goes out when the socket is back
      expect(client.markThreadRead('general', 5)).toBe(true)
      expect(client.store.getState().unread.general).toBe(0)
    })

    it('ready records the relay seq, which a Mark read can use before any catch-up', async () => {
      const { client, relay } = await online()
      try {
        relay.sendToApps(readyFrame({ server_seq: 321 }))
        await waitFor(() => client.store.getState().serverSeq === 321, 3000, 'serverSeq')
      } finally {
        client.close()
      }
    })
  })
})

// A message that stays in this device's queue as failed, in a thread deleted meanwhile (#2302): its row and its "tap to retry"
// are on no screen, so the default thread says so with the words, once, whatever made the send fail.
describe('deleted thread unsent', () => {
  vi.setConfig({ testTimeout: t(60_000) }) // several relaunches, each with its own waits
  const DAY = RUN_MAX_AGE_MS
  const WORDS = 'pnpm deploy staging'
  let relay: FakeRelay
  let storage: Storage
  let client: SocketClient
  let skew = 0
  let online = false

  const make = () =>
    createSocketClient({
      storage,
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => online,
      now: () => Date.now() + skew,
    })

  beforeEach(async () => {
    relay = await new FakeRelay().start()
    storage = createMemoryStorage()
    skew = 0
    online = false
    const general = relay.config.threads.find((x) => x.id === 'general') as ThreadT
    relay.config = { ...relay.config, threads: [general, { ...general, id: 'trip', name: 'Trip', order: 9 }] }
    client = make()
    await client.ensureDevice()
    await client.start({ pinned: true })
  })
  afterEach(async () => {
    client.close()
    await relay.stop()
  })

  const without = () => ({ ...relay.config, threads: relay.config.threads.filter((x) => x.id !== 'trip') })
  const deleteTrip = () => {
    relay.config = without()
  }
  async function reopen() {
    client.close()
    online = true
    client = make()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 8000, 'online')
  }
  const send = (text = WORDS) => client.sendMessage({ threadId: 'trip', text })
  const run = () =>
    client.sendMessage({ threadId: 'trip', text: WORDS, intent: 'run', runBlock: { message_id: newId('m'), index: 0 } })
  const lines = (thread: string) =>
    (client.store.getState().messages[thread] ?? []).filter((m) => m.author === 'system').map((m) => m.text)
  const failed = (id: string) => waitFor(() => client.meta.getState().failed[id] !== undefined, 8000, 'failed')
  /** What the client was sent before this has been handled: it takes frames in order. */
  async function settled() {
    const seen: unknown[] = []
    const off = client.onFrame('error', (f) => seen.push(f))
    relay.sendToApps(mkFrame('error', { code: 'rate_limited', message: 'marker' }))
    await waitFor(() => seen.length > 0, 4000, 'marker')
    off()
  }
  /** Tells the client that the relay refused the message it holds. */
  async function refuse(code: string) {
    const [e] = await storage.all<OutboxEntry>('outbox')
    // the fake relay stores what it gets, and that row clears a failure: let it land first
    const row = () => client.store.getState().messages.trip?.find((m) => m.id === e?.clientMsgId)
    await waitFor(() => row()?.receipt !== undefined, 4000, 'stored row')
    relay.sendToApps(mkFrame('error', { ref: String(e?.id), code, message: 'no' }))
  }
  const expectTold = (what: RegExp) => {
    expect(lines('general')).toHaveLength(1)
    expect(lines('general')[0]).toMatch(what)
    expect(lines('general')[0]).toMatch(new RegExp(`no longer there.*${WORDS}$`, 's'))
    expect(lines('general')[0]).not.toMatch(/\btap\b/i)
    expect(lines('trip')).toEqual([])
  }

  describe('a Run that waited over a day', () => {
    it('never sent: the line has the words, and is still one line after another open', async () => {
      skew = -2 * DAY
      const { clientMsgId } = await run()
      skew = 0
      deleteTrip()
      await reopen()
      await failed(clientMsgId)
      expectTold(/^A Run waited more than a day and was not sent\./)
      await waitFor(() => client.outboxSize() === 0, 4000, 'out of the queue')
      await reopen()
      await settled()
      expectTold(/^A Run waited more than a day and was not sent\./)
    })
    it('the line cannot be saved: the Run stays queued, so its words are not lost', async () => {
      skew = -2 * DAY
      const { clientMsgId } = await run()
      client.close()
      skew = 0
      const put = storage.put.bind(storage)
      storage.put = async (store, key, value) => {
        if (store === 'cache') throw new Error('disk full')
        return put(store, key, value)
      }
      deleteTrip()
      await reopen()
      await failed(clientMsgId)
      await settled()
      expect(await storage.all('outbox')).toHaveLength(1)
      storage.put = put
      await reopen()
      await waitFor(() => lines('general').length > 0, 4000, 'told again')
      await waitFor(() => client.outboxSize() === 0, 4000, 'saved and out of the queue')
      expectTold(/^A Run waited more than a day and was not sent\./)
    })
    it('perhaps delivered: the line says it may already have run', async () => {
      relay.swallowAcks = true
      await reopen()
      const { clientMsgId } = await run()
      expect(client.outboxSize()).toBe(1)
      deleteTrip()
      skew = 2 * DAY
      await reopen()
      await failed(clientMsgId)
      expectTold(/may already have run\./)
    })
  })

  describe('a send that fails with the thread gone', () => {
    it.each(['internal', 'bad_frame', 'too_large', 'rate_limited', 'stale', 'sig_invalid'])(
      'the relay refuses it (%s)',
      async (code) => {
        relay.swallowAcks = true
        const { clientMsgId } = await send()
        deleteTrip()
        await reopen()
        await refuse(code)
        await failed(clientMsgId)
        expectTold(
          code === 'sig_invalid' ? /failed its security check and was not sent/ : /was refused \(\w+\) and not sent/,
        )
        expect(client.outboxSize()).toBe(1) // the signed frame is kept
      },
    )
    it('device_not_pinned is no failure: it still goes out after the pin, so nothing is said', async () => {
      relay.swallowAcks = true
      await send()
      deleteTrip()
      await reopen()
      await refuse('device_not_pinned')
      await settled()
      expect(lines('general')).toEqual([])
    })
    it('it is over the frame limit', async () => {
      const { clientMsgId } = await send()
      const [e] = await storage.all<OutboxEntry>('outbox')
      const bytes = JSON.stringify({ ...JSON.parse(String(e?.bytes)), pad: 'x'.repeat(MAX_SIGNED_FRAME_BYTES) })
      await storage.put('outbox', String(e?.id), { ...e, bytes })
      deleteTrip()
      await reopen()
      await failed(clientMsgId)
      expectTold(/^A message was not sent\./)
    })
    it('the device cannot save it before the send', async () => {
      const { clientMsgId } = await send()
      client.close()
      const put = storage.put.bind(storage)
      storage.put = async (store, key, value) => {
        if (store === 'outbox') throw new Error('disk full')
        return put(store, key, value)
      }
      deleteTrip()
      await reopen()
      await failed(clientMsgId)
      expectTold(/^A message was not sent\./)
    })
  })

  describe('a message that had failed before its thread was deleted', () => {
    async function failedInTrip() {
      relay.swallowAcks = true
      await reopen()
      const { clientMsgId } = await send()
      await refuse('internal')
      await failed(clientMsgId)
      expect(lines('general')).toEqual([]) // the thread is there: its row says it
      return clientMsgId
    }
    it('deleted while this device was closed: told at the next open, and once over three', async () => {
      await failedInTrip()
      deleteTrip()
      for (let i = 0; i < 3; i++) {
        await reopen()
        await waitFor(() => lines('general').length > 0, 4000, 'told')
        await settled()
        expectTold(/may already have been delivered/)
      }
    })
    it('deleted while this device is online: told at once', async () => {
      await failedInTrip()
      relay.sendToApps(mkFrame('config.sync', { rev: relay.config.rev + 1, config: without() }))
      await waitFor(() => lines('general').length > 0, 4000, 'told')
      expectTold(/may already have been delivered/)
    })
    it('archived is not deleted: nothing is said elsewhere', async () => {
      await failedInTrip()
      relay.config = {
        ...relay.config,
        threads: relay.config.threads.map((x) => (x.id === 'trip' ? { ...x, archived: true } : x)),
      }
      await reopen()
      await settled()
      expect(lines('general')).toEqual([])
    })
  })

  it('a saved thread list from before the thread was made does not make it "gone" at the next open', async () => {
    relay.swallowAcks = true
    await reopen()
    const { clientMsgId } = await send()
    await refuse('internal')
    await failed(clientMsgId)
    client.close()
    const snap = await storage.get<Record<string, unknown>>('cache', 'snapshot')
    await storage.put('cache', 'snapshot', { ...snap, threads: without().threads })
    await reopen()
    await settled()
    expect(lines('general')).toEqual([])
  })
})

// The render cache is saved on a 250 ms timer. A page that goes away inside that window must still keep its last change.
describe('snapshot flush', () => {
  const g = globalThis as Record<string, unknown>
  let relay: FakeRelay
  let storage: Storage
  let client: SocketClient
  let win: EventTarget
  let doc: EventTarget & { visibilityState: string }

  const mk = () =>
    createSocketClient({
      storage,
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })

  const reply = (id: string, text: string) =>
    mkFrame('reply', {
      message: {
        id,
        thread_id: 'general',
        author: 'agent',
        kind: 'text',
        text,
        format: 'markdown',
        attachments: [],
        via: 'app',
        created_at: new Date().toISOString(),
      },
    })

  async function snapshotIds(): Promise<string[]> {
    const snap = await storage.get<{ messages?: Record<string, Array<{ id: string }>> }>('cache', 'snapshot')
    return (snap?.messages?.general ?? []).map((m) => m.id)
  }

  beforeEach(async () => {
    win = new EventTarget()
    doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
    g.window = win
    g.document = doc
    relay = await new FakeRelay().start()
    storage = createMemoryStorage()
    // from here on every timer the client sets is a fake one, ensureDevice's and the connect-time ones included: a real one left
    // pending would write the snapshot at a moment the test does not choose
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    client = mk()
  })
  afterEach(async () => {
    vi.useRealTimers()
    client.close()
    await relay.stop()
    delete g.window
    delete g.document
  })

  // The 250 ms save debounce runs on a fake clock (setTimeout only: the sockets stay real, see beforeEach), so a test moves time
  // instead of sleeping. A wait that polls with setTimeout would stall, so a test waits on the store: `until` resolves on the change.
  const DEBOUNCE_PAST_MS = 350 // the save timer is 250 ms
  const STEADY_PAST_MS = 5500 // right after a write the next one waits 5 s
  const until = (cond: () => boolean) =>
    new Promise<void>((resolve) => {
      if (cond()) return resolve()
      const off = client.store.subscribe(() => {
        if (!cond()) return
        off()
        resolve()
      })
    })
  const hasRow = (id: string) => () => client.store.getState().messages.general?.some((m) => m.id === id) === true

  async function online() {
    await client.ensureDevice()
    await client.start({ pinned: true })
    await until(() => client.store.getState().connection === 'online')
    // let the connect-time snapshot settle so the next change starts a fresh debounce: a marker frame on the same socket shows
    // the connect-time frames are in, then the clock moves past the save timer
    const marker = newId('m')
    relay.sendToApps(reply(marker, 'marker'))
    await until(hasRow(marker))
    await vi.advanceTimersByTimeAsync(DEBOUNCE_PAST_MS)
  }

  describe('snapshot flush on page exit', () => {
    const id = newId('m')

    it('a change followed at once by pagehide survives a restart', async () => {
      await online()
      relay.sendToApps(reply(id, 'keep me'))
      await until(hasRow(id))
      expect(await snapshotIds()).not.toContain(id) // still inside the debounce window
      win.dispatchEvent(new Event('pagehide'))
      await Promise.resolve()
      expect(await snapshotIds()).toContain(id)
      client.close()
      client = mk() // the reload
      await client.start({ pinned: true })
      expect(client.store.getState().messages.general?.some((m) => m.id === id)).toBe(true)
    })

    it('visibilitychange to hidden flushes; to visible does not', async () => {
      await online()
      relay.sendToApps(reply(id, 'keep me'))
      await until(hasRow(id))
      doc.visibilityState = 'visible'
      doc.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
      expect(await snapshotIds()).not.toContain(id)
      doc.visibilityState = 'hidden'
      doc.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
      expect(await snapshotIds()).toContain(id)
    })

    it('a deleted row stays deleted when the page goes away inside the window', async () => {
      await online()
      relay.sendToApps(reply(id, 'doomed'))
      await until(hasRow(id))
      await vi.advanceTimersByTimeAsync(STEADY_PAST_MS) // saved (a write just ran, so the next waits the steady interval)
      expect(await snapshotIds()).toContain(id)
      client.store.setState((s) => ({
        messages: { ...s.messages, general: (s.messages.general ?? []).filter((m) => m.id !== id) },
      }))
      win.dispatchEvent(new Event('pagehide'))
      await Promise.resolve()
      expect(await snapshotIds()).not.toContain(id)
    })

    it('nothing is written after close(): not from the timer, not from pagehide', async () => {
      await online()
      relay.sendToApps(reply(id, 'late'))
      await until(hasRow(id))
      const puts: string[] = []
      const realPut = storage.put.bind(storage)
      storage.put = async (st, k, v) => {
        puts.push(`${st}:${k}`)
        return realPut(st, k, v)
      }
      storage.putSync = (st, k) => void puts.push(`sync ${st}:${k}`)
      client.close() // the wipe path: sign-out or a 401
      await storage.clear('cache')
      // the store outlives close(): a change now, then the debounce, then a page exit
      client.store.setState((s) => ({ unread: { ...s.unread, general: 7 } }))
      await vi.advanceTimersByTimeAsync(400)
      win.dispatchEvent(new Event('pagehide'))
      doc.visibilityState = 'hidden'
      doc.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
      expect(puts.filter((p) => p.includes('snapshot'))).toEqual([])
      expect(await snapshotIds()).toEqual([])
    })

    it('a save pending when close() runs is not written by the flush', async () => {
      await online()
      relay.sendToApps(reply(id, 'pending'))
      await until(hasRow(id))
      client.close()
      await storage.clear('cache')
      win.dispatchEvent(new Event('pagehide'))
      await vi.advanceTimersByTimeAsync(400)
      expect(await snapshotIds()).toEqual([])
    })

    it('close() during start() leaves no listeners behind', async () => {
      const c = mk()
      await c.ensureDevice()
      const live = new Set<string>()
      const add = win.addEventListener.bind(win)
      const rm = win.removeEventListener.bind(win)
      win.addEventListener = (t: string, ...r: never[]) => (live.add(t), add(t, ...(r as [never])))
      win.removeEventListener = (t: string, ...r: never[]) => (live.delete(t), rm(t, ...(r as [never])))
      const p = c.start({ pinned: true })
      c.close() // before start()'s awaits have finished
      await p
      await vi.advanceTimersByTimeAsync(100)
      expect([...live]).toEqual([])
      expect(c.store.getState().connection).not.toBe('online')
    })
  })
})
