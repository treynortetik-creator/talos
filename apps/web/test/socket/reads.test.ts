// @vitest-environment node

import { type CardT, newId } from '@talos-app/protocol'
import { buildCard, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { needsOwnerNow } from '../../src/features/cards/logic.ts'
import { orderTimelineRows } from '../../src/features/threads/timelineRows.ts'
import { SNAPSHOT } from '../../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'
import { AT, STAMP } from '../helpers/socket-frames.ts'

// A thread read while the link is already dead but still looks open (the Mac just woke): the relay never hears the mark, so
// it must go out again on the next connection, unless the relay is known to have it or someone spoke since.
describe('read mark dead link', () => {
  let rig: ReturnType<typeof scriptedSockets>
  let client: SocketClient
  const unread = () => client.store.getState().unread.general
  const marks = () => rig.sent('thread.read').map((f) => f.up_to_seq)

  beforeEach(async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {})
    rig = scriptedSockets({ unread: { general: 2 }, read_upto: { general: 5 } })
    const storage = createMemoryStorage()
    await storage.put('cache', SNAPSHOT, { messages: {}, lastSeq: 7 })
    client = createSocketClient({
      storage,
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
      backoff: { baseMs: 5, maxMs: 10 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  })
  afterEach(() => {
    client.close()
    vi.restoreAllMocks()
  })

  /** The link is found dead and replaced; the new `ready` carries what the relay holds. */
  async function redial(script: Record<string, unknown>) {
    const n = rig.sockets.length
    rig.script = script
    rig.drop()
    await waitFor(() => rig.sockets.length > n && client.store.getState().connection === 'online', 4000, 'back')
  }

  it('a thread read on a dead link stays read, and the relay is told on the next connection', async () => {
    expect(unread()).toBe(2)
    client.markThreadRead('general', 7)
    expect(unread()).toBe(0)
    await redial({ unread: { general: 2 }, read_upto: { general: 5 } }) // the mark never arrived
    expect(unread()).toBe(0)
    expect(marks()).toEqual([7, 7])
  })
})

it('another device reading only the first reply leaves the second unread', async () => {
  const rig = scriptedSockets({ server_seq: 0 })
  const client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://scripted.invalid/ws',
    WebSocketImpl: rig.Impl,
    isOnline: () => true,
  })
  try {
    await client.ensureDevice()
    await client.start({ pinned: true })
    for (const seq of [1, 2])
      rig.push({
        ...mkFrame('reply', {
          message: {
            id: newId('m'),
            thread_id: 'general',
            author: 'agent',
            kind: 'text',
            text: String(seq),
            format: 'markdown',
            attachments: [],
            via: 'app',
            created_at: AT,
          },
        }),
        ...STAMP(seq),
      })
    expect(client.store.getState().unread.general).toBe(2)
    rig.push(mkFrame('thread.read', { thread_id: 'general', up_to_seq: 1 }))
    expect(client.store.getState().unread.general).toBe(1)
  } finally {
    client.close()
  }
})

it('a read mark waits until the Mac pins this device', async () => {
  const rig = scriptedSockets({ unread: { general: 2 }, read_upto: { general: 0 } })
  const client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://scripted.invalid/ws',
    WebSocketImpl: rig.Impl,
    isOnline: () => true,
  })
  try {
    const key = await client.ensureDevice()
    await client.start({ pinned: false })
    expect(client.markThreadRead('general', 5)).toBe(true)
    expect(rig.sent('thread.read')).toEqual([])
    rig.push(mkFrame('device.pinned', { device_id: key.deviceId, ok: true }))
    expect(rig.sent('thread.read')).toMatchObject([{ up_to_seq: 5 }])
  } finally {
    client.close()
  }
})

describe('Mark done on a thread the agent marked needs_you', () => {
  const mark = (since: string, state = 'needs_you') => ({ thread_id: 'general', state, since })
  const FIRST = '2026-10-28T15:00:00.000Z'
  let rig = scriptedSockets()
  let c2: SocketClient
  let online = true
  const stateNow = () => c2.store.getState().statuses.general?.state
  const doneSent = () => rig.sent('thread.done').map((f) => [f.thread_id, f.since])

  beforeEach(async () => {
    rig = scriptedSockets({ statuses: [mark(FIRST)] })
    online = true
    c2 = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
      backoff: { baseMs: 5, maxMs: 10 },
      isOnline: () => online,
    })
    await c2.ensureDevice()
    await c2.start({ pinned: true })
    await waitFor(() => c2.store.getState().connection === 'online', 4000, 'online')
    expect(stateNow()).toBe('needs_you')
  })
  afterEach(() => c2.close())

  async function awayAndBack(next: Record<string, unknown>, whileDown: () => void) {
    online = false
    rig.drop()
    await waitFor(() => c2.store.getState().connection !== 'online', 2000, 'down')
    whileDown()
    rig.script = next
    online = true
    c2.reconnect()
    await waitFor(() => rig.sockets.length === 2 && c2.store.getState().connection === 'online', 4000, 'back')
  }

  it('made offline: sent once at the next `ready`, whose older status does not bring the row back', async () => {
    await awayAndBack({ statuses: [mark(FIRST)] }, () => {
      c2.markThreadDone('general', FIRST)
      expect(stateNow()).toBe('idle')
      expect(doneSent()).toEqual([])
    })
    expect(doneSent()).toEqual([['general', FIRST]])
    expect(stateNow()).toBe('idle') // the scripted relay never answers, so this is the app's own doing
  })
})

// Back after days away: one `catchup.snapshot` moves this device to now, and older rows load behind it
// (src/lib/socket-catchup-snapshot.ts). The scripted socket says exactly what the relay would.
describe('catchup snapshot', () => {
  let rig: ReturnType<typeof scriptedSockets>
  let client: SocketClient
  beforeEach(async () => {
    rig = scriptedSockets()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://relay.example.com/ws',
      WebSocketImpl: rig.Impl,
      isOnline: () => true,
      fetchImpl: (async () => new Response('{}', { status: 500 })) as never,
    })
    await client.ensureDevice()
    const known = Promise.withResolvers<void>()
    await client.start({ pinned: true, known: known.promise })
    expect(rig.sockets).toHaveLength(0) // nothing leaves this device before the server's answer
    known.resolve()
    await vi.waitFor(() => expect(client.store.getState().connection).toBe('online'))
  })
  afterEach(() => {
    client.close()
  })

  const row = (seq: number, thread = 'general', extra: Record<string, unknown> = {}) => ({
    id: newId('m'),
    thread_id: thread,
    author: 'agent',
    kind: 'text',
    text: `${thread} ${seq}`,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: AT,
    seq,
    ...extra,
  })
  const live = (m: ReturnType<typeof row>) => rig.push({ ...mkFrame('reply', { message: m }), ...STAMP(m.seq) })
  const snapshot = (o: Record<string, unknown> = {}) =>
    rig.push(
      mkFrame('catchup.snapshot', {
        to_seq: 5000,
        threads: ['general'],
        messages: [row(4990), row(4999)],
        cards: [],
        pending: [],
        receipts: [],
        app_states: [],
        ...o,
      }),
    )
  const state = () => client.store.getState()
  const texts = (t: string) => (state().messages[t] ?? []).map((m) => m.text)

  it('after days away: the newest rows, no doubles, nothing of the owner lost, and an ended card takes no answer', () => {
    const card = (at: number) => {
      const made = buildCard({ thread_id: 'calm' })
      rig.push({ ...mkFrame('card.create', { card: made }), ...STAMP(at) })
      return made
    }
    const both = row(4990)
    live(row(8, 'general', { author: 'owner', receipt: 'not_delivered' }))
    live(row(9))
    live(both) // held already, and in the snapshot too
    live(row(11, 'calm'))
    const ended = card(12)
    const waits = card(13)
    const unread = state().unread
    snapshot({ messages: [both, row(4999)], pending: [waits.id] })

    expect(texts('general')).toEqual(['general 8', 'general 4990', 'general 4999'])
    expect(texts('calm')).toEqual(['calm 11']) // did not move: it is complete, and stays
    // the message that never went keeps its place, but no number: older rows are asked for from the snapshot's first one
    expect(state().messages.general?.[0]).toMatchObject({ receipt: 'not_delivered', placeSeq: 8 })
    expect(state().messages.general?.[0]?.seq).toBeUndefined()
    expect(state().unread).toEqual(unread) // the count is the relay's, from `ready`
    const now = (id: string) => state().cards.find((c) => c.id === id) as CardT
    expect(needsOwnerNow(now(ended.id), Date.now())).toBe(false)
    expect(needsOwnerNow(now(waits.id), Date.now())).toBe(true)
    // nothing more to wait for, and the next live reply counts on from here
    expect(state()).toMatchObject({ lastSeq: 5000, catchingUp: false })
    expect(rig.sent('catchup.request')).toHaveLength(0)
    live(row(5001))
    expect(state().lastSeq).toBe(5001)
  })

  /** 260 rows, the fifth never delivered, and the thread left at its end. */
  const leftLong = async () => {
    const lost = { author: 'owner', receipt: 'not_delivered' }
    const all = Array.from({ length: 260 }, (_, i) => row(i + 1, 'general', i === 4 ? lost : {}))
    for (const m of all) live(m)
    client.markThreadRead('general', 260)
    client.store.setState({ devicePinned: true, presence: { bridge_online: true, last_seen: AT, queue_depth: 0 } })
    client.showThread?.('general')()
    await vi.waitFor(() => expect(state().messages.general?.length).toBeLessThan(260), t(3000))
    return all.map((m) => ({ ...m, receipt: undefined }))
  }

  // [saved here, on the Mac]: a text and its number, oldest first
  it.each([
    ['moved before the update', { old: 900, today: 3 }, { old: -9, today: 3 }],
    ['went back to this server', { a1: 7, a2: 8 }, { a1: -9, a2: -8, there: -7, back: 12 }],
    ['nothing written here yet', { a1: -9 }, { a1: -9, there: -7 }],
  ])('%s: a saved chat takes the order the Mac has, and keeps what is unsent', async (_name, saved, onMac) => {
    client.close()
    const m = (text: string, i: number, seq?: number) =>
      row(seq as number, 'general', {
        id: `m_${String(i).padStart(26, '0')}`,
        text,
        created_at: `2026-12-0${i + 1}T00:00:00Z`,
      })
    const mac = Object.entries(onMac).map(([text, seq], i) => m(text, i, seq))
    const storage = createMemoryStorage()
    const list = Object.entries(saved).map(([text, seq], i) => m(text, i, seq))
    await storage.put('cache', SNAPSHOT, {
      messages: { general: [...list, { ...m('unsent', 8), author: 'owner', receipt: 'not_delivered' }] },
      lastSeq: 9,
    })
    const o = { storage, wsUrl: 'ws://relay.example.com/ws', WebSocketImpl: rig.Impl, isOnline: () => true }
    client = createSocketClient(o)
    await client.ensureDevice()
    await client.start({ pinned: true })
    client.showThread?.('general')
    const answered = new Set<unknown>()
    await vi.waitFor(() => {
      for (const f of rig.sent('history.request').filter((x) => !answered.has(x) && answered.add(x))) {
        const at = mac.findIndex((x) => x.id === (f.around_id ?? f.after_id))
        const messages =
          f.before_seq === 0 ? mac.filter((x) => x.seq < 0).slice(-1) : mac.slice(f.after_id ? at + 1 : at)
        messages.push(row(50, 'other')) // never asked for
        rig.push(mkFrame('history.page', { request_id: f.request_id, thread_id: 'general', messages, has_more: false }))
      }
      const drawn = orderTimelineRows(state().messages.general ?? [], []).map((r) => r.message?.text)
      expect(drawn).toEqual([...Object.keys(onMac), 'unsent'])
    }, t(3000))
    expect(state().messages.other).toBeUndefined()
  })

  it('a thread that was left keeps its newest rows, what never went, what is unsent, and the waiting card', async () => {
    const card = buildCard({ thread_id: 'general' })
    rig.push({ ...mkFrame('card.create', { card }), ...STAMP(1) })
    await client.sendMessage({ threadId: 'general', text: 'still here' })
    await leftLong()
    const newest = Array.from({ length: 200 }, (_, i) => `general ${i + 61}`)
    expect(texts('general')).toEqual(['general 5', ...newest, 'still here'])
    expect(state().cards.find((c) => c.id === card.id)?.state).toBe('pending')
  })

  it('scrolling back in it finds the rows that went, with no hole and no doubles', async () => {
    const all = await leftLong()
    expect(state().messages.general?.find((m) => m.seq !== undefined)?.seq).toBe(61)
    const page = client.loadHistory('general', 61)
    const asked = () => rig.sent('history.request').filter((f) => f.before_seq === 61)
    await vi.waitFor(() => expect(asked()).toHaveLength(1))
    const { request_id } = asked()[0] as { request_id: string }
    rig.push(mkFrame('history.page', { request_id, thread_id: 'general', messages: all.slice(0, 60), has_more: false }))
    await page
    expect(texts('general')).toEqual(all.map((m) => m.text))
    expect(client.historyComplete?.('general')).toBe(true)
    snapshot()
    expect(client.historyComplete?.('general')).toBe(false)
  })
})
