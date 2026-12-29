// @vitest-environment node
import { newId, RUN_MAX_AGE_MS } from '@talos-app/protocol'
import { mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ready from '../../../../packages/protocol/fixtures/frames/ready.json'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'

const message = (seq: number, author: 'agent' | 'owner', text: string) => ({
  id: newId('m'),
  thread_id: 'general',
  seq,
  author,
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: new Date().toISOString(),
})

describe('read marks and delivery', () => {
  let client: SocketClient
  let rig: ReturnType<typeof scriptedSockets>
  async function start(extra: Record<string, unknown> = {}) {
    rig = scriptedSockets({ server_seq: 0, ...extra })
    client = createSocketClient({
      storage: createMemoryStorage(),
      WebSocketImpl: rig.Impl,
      wsUrl: 'ws://scripted.invalid/ws',
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
  }
  afterEach(() => client.close())
  it('marks unread immediately and reconciles with the relay', async () => {
    await start()
    client.store.setState({ readUpto: { general: 50 } })
    expect(client.markThreadUnread('general')).toBe(true)
    expect(client.store.getState().unread.general).toBe(1)
    expect(rig.sent('thread.unread')).toMatchObject([{ thread_id: 'general' }])
    rig.push(mkFrame('thread.unread', { thread_id: 'general', up_to_seq: 41, count: 3 }))
    expect(client.store.getState()).toMatchObject({ unread: { general: 3 }, readUpto: { general: 41 } })
  })
  it('a failed delivery stays marked through catch-up and retains the only copy on reset', async () => {
    const mine = message(1, 'owner', 'only copy')
    await start({ not_delivered: [mine.id] })
    rig.push(mkFrame('message.stored', { client_msg_id: mine.id, message: { ...mine, receipt: 'sent' } }))
    rig.push(mkFrame('reply', { message: message(2, 'agent', 'old reply') }))
    const rows = () => client.store.getState().messages.general
    expect(rows()).toHaveLength(2)
    expect(rows()?.[0]?.receipt).toBe('not_delivered')
    rig.push(mkFrame('catchup.reset', { min_seq: 10 }))
    expect(rows()).toMatchObject([{ id: mine.id, text: mine.text, receipt: 'not_delivered' }])
  })
})

// A message that stays in this device's queue as failed, in a thread deleted meanwhile (#2302): its row and its "tap to retry"
// are on no screen, so the default thread says so with the words, once, whatever made the send fail.
describe('deleted thread unsent', () => {
  vi.setConfig({ testTimeout: t(60_000) }) // several relaunches, each with its own waits
  const DAY = RUN_MAX_AGE_MS
  const WORDS = 'pnpm deploy staging'
  let rig: ReturnType<typeof scriptedSockets>
  let storage: Storage
  let client: SocketClient
  let skew = 0
  let online = false

  const make = () =>
    createSocketClient({
      storage,
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => online,
      now: () => Date.now() + skew,
    })

  beforeEach(async () => {
    storage = createMemoryStorage()
    skew = 0
    online = false
    const general = ready.agent_config.threads[0]!
    const threads = [general, { ...general, id: 'trip', name: 'Trip', order: 9 }]
    rig = scriptedSockets({ threads, agent_config: { ...ready.agent_config, threads } })
    client = make()
    await client.ensureDevice()
    await client.start({ pinned: true })
  })
  afterEach(async () => {
    client.close()
  })
  const deleteTrip = () => {
    rig.script = { threads: ready.agent_config.threads, agent_config: ready.agent_config }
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
  const expectTold = (what: RegExp) => {
    expect(lines('general')).toHaveLength(1)
    expect(lines('general')[0]).toMatch(what)
    expect(lines('general')[0]).toMatch(new RegExp(`no longer there.*${WORDS}$`, 's'))
    expect(lines('general')[0]).not.toMatch(/\btap\b/i)
    expect(lines('trip')).toEqual([])
  }

  describe('a Run that waited over a day', () => {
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

      expect(await storage.all('outbox')).toHaveLength(1)
      storage.put = put
      await reopen()
      await waitFor(() => lines('general').length > 0, 4000, 'told again')
      await waitFor(() => client.outboxSize() === 0, 4000, 'saved and out of the queue')
      expectTold(/^A Run waited more than a day and was not sent\./)
    })
  })

  describe('a message that had failed before its thread was deleted', () => {
    async function failedInTrip() {
      await reopen()
      const { clientMsgId } = await send()
      rig.push(mkFrame('error', { ref: rig.sent('message')[0]?.id, code: 'internal', message: 'refused' }))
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

        expectTold(/may already have been delivered/)
      }
    })
  })
})

// The render cache is saved on a 250 ms timer. A page that goes away inside that window must still keep its last change.
describe('snapshot flush', () => {
  const g = globalThis as Record<string, unknown>
  let rig: ReturnType<typeof scriptedSockets>
  let storage: Storage
  let client: SocketClient
  let win: EventTarget
  let doc: EventTarget & { visibilityState: string }

  const mk = () =>
    createSocketClient({
      storage,
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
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
    rig = scriptedSockets()
    storage = createMemoryStorage()
    // from here on every timer the client sets is a fake one, ensureDevice's and the connect-time ones included: a real one left
    // pending would write the snapshot at a moment the test does not choose
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    client = mk()
  })
  afterEach(async () => {
    vi.useRealTimers()
    client.close()

    delete g.window
    delete g.document
  })

  async function online() {
    await client.ensureDevice()
    await client.start({ pinned: true })
    await vi.advanceTimersByTimeAsync(350)
  }

  describe('snapshot flush on page exit', () => {
    const id = newId('m')

    it('a change followed at once by pagehide survives a restart', async () => {
      await online()
      rig.push(reply(id, 'keep me'))
      expect(client.store.getState().messages.general?.some((m) => m.id === id)).toBe(true)
      expect(await snapshotIds()).not.toContain(id) // still inside the debounce window
      win.dispatchEvent(new Event('pagehide'))
      await Promise.resolve()
      expect(await snapshotIds()).toContain(id)
      client.close()
      client = mk() // the reload
      await client.start({ pinned: true })
      expect(client.store.getState().messages.general?.some((m) => m.id === id)).toBe(true)
    })

    it('a save pending when close() runs is not written by the flush', async () => {
      await online()
      rig.push(reply(id, 'pending'))
      expect(client.store.getState().messages.general?.some((m) => m.id === id)).toBe(true)
      client.close()
      await storage.clear('cache')
      win.dispatchEvent(new Event('pagehide'))
      await vi.advanceTimersByTimeAsync(400)
      expect(await snapshotIds()).toEqual([])
    })
  })
})
