// @vitest-environment node

import { type CardT, newId, newUlid, verifyOwnerFrame } from '@talos-app/protocol'
import { buildCard, FakeBridge, FakeRelay, mkFrame, t, waitFor } from '@talos-app/testkit'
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

  it('a mark the relay took is not sent again', async () => {
    client.markThreadRead('general', 7)
    await redial({ unread: { general: 1 }, read_upto: { general: 7 } })
    expect(unread()).toBe(1)
    expect(marks()).toEqual([7])
  })

  it('a thread marked unread after the read stays unread', async () => {
    rig.script = {}
    client.markThreadRead('general', 7)
    expect(client.markThreadUnread('general')).toBe(true)
    // both arrived: the relay's mark is back under the newest row, where this device knew it
    await redial({ unread: { general: 1 }, read_upto: { general: 5 } })
    expect(unread()).toBe(1)
    expect(marks()).toEqual([7])
  })
})

// Read marks between this device, the relay and the owner's other devices (bug hunt 2026-11-10, web findings 6 and 8).
//  - A thread read while the socket is down clears the count here; the mark must still reach the relay once the socket is
//    back, or the relay (push badge, `ready.unread`, the other devices) goes on counting a thread the owner has read.
//  - A `thread.read` from another device says how far THAT device read (`up_to_seq`). A reply this device got after that
//    point is still unread on the relay, so it stays unread here.
describe('read mark sync', () => {
  let relay: FakeRelay
  let client: SocketClient
  let up = true

  beforeEach(async () => {
    up = true
    relay = await new FakeRelay().start()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => up,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  })
  afterEach(async () => {
    client.close()
    await relay.stop()
  })

  const at = () => new Date().toISOString()
  const liveReply = (seq: number, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    ...mkFrame('reply', {
      message: {
        id: newId('m'),
        thread_id: 'general',
        author: 'agent',
        kind: 'text',
        text,
        format: 'markdown',
        attachments: [],
        via: 'app',
        created_at: at(),
      },
      ...extra,
    }),
    relay: { seq, received_at: at() },
  })
  const sent = (type: string) => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === type)
  const readMarksSent = () => sent('thread.read').map((f) => f.raw.up_to_seq)
  const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms))

  async function goOffline() {
    up = false
    relay.dropApps()
    await waitFor(() => client.store.getState().connection !== 'online', 2000, 'dropped')
  }
  async function comeBack() {
    up = true
    client.reconnect()
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'back')
    await settle()
  }

  describe('read marks', () => {
    it('a thread read while the socket is down is reported to the relay once the socket is back', async () => {
      relay.sendToApps(liveReply(1, 'one'))
      await waitFor(() => client.store.getState().unread.general === 1, 2000, 'unread 1')
      await goOffline()

      // The open thread marks itself read (Timeline does this with no `needConnection`).
      expect(client.markThreadRead('general', 1)).toBe(true)
      expect(client.store.getState().unread.general).toBe(0)
      await comeBack()

      // The relay must learn it, or its count (push badge, `ready.unread`, other devices) stays at 1.
      expect(readMarksSent()).toEqual([1])
      // and once it has gone out on a live socket it is not sent again by the next connection
      await goOffline()
      await comeBack()
      expect(readMarksSent()).toEqual([1])
    })

    it('a read mark from another device does not clear a reply that arrived after that mark', async () => {
      relay.sendToApps(liveReply(1, 'one'))
      relay.sendToApps(liveReply(2, 'two'))
      await waitFor(() => client.store.getState().unread.general === 2, 2000, 'unread 2')

      // The other device read up to seq 1; it had not seen seq 2 when it sent this.
      relay.sendToApps(mkFrame('thread.read', { thread_id: 'general', up_to_seq: 1 }))
      await settle(100)
      expect(client.store.getState().unread.general).toBe(1)

      // and a mark that covers everything still clears it
      relay.sendToApps(mkFrame('thread.read', { thread_id: 'general', up_to_seq: 2 }))
      await waitFor(() => client.store.getState().unread.general === 0, 2000, 'cleared')
    })

    it('a read made here up to an older message leaves the newer one unread (#2337)', async () => {
      relay.sendToApps(liveReply(1, 'one'))
      relay.sendToApps(liveReply(2, 'two'))
      await waitFor(() => client.store.getState().unread.general === 2, 2000, 'unread 2')
      expect(client.markThreadRead('general', 1)).toBe(true)
      expect(client.store.getState().unread.general).toBe(1)
      await waitFor(() => readMarksSent().length === 1, 2000, 'sent')
      expect(readMarksSent()).toEqual([1])
      expect(client.markThreadRead('general', 2)).toBe(true)
      expect(client.store.getState().unread.general).toBe(0)
    })

    it('an open thread still clears its badge when a webhook item filed in it is newer than its last message', async () => {
      relay.sendToApps(liveReply(1, 'one'))
      const item = {
        id: newId('e'),
        source: 'github',
        connection: 'cn_8fK2aBcDeFgHiJkLmNoPqR',
        kind: 'github.review_requested',
        title: 'Review requested',
        summary: 'octocat requested your review',
        actor: { name: 'octocat' },
        ts: at(),
        thread: 'general',
        work: false,
        priority: 'high',
        state: 'new',
      }
      relay.sendToApps({ ...mkFrame('inbox.item', { item }), relay: { seq: 2, received_at: at() } })
      await waitFor(() => client.store.getState().unread.general === 2, 2000, 'unread 2')
      // the thread draws no row for the item, so its mark stops at the message: the badge must not stick on an open thread
      client.markThreadRead('general', 1)
      expect(client.store.getState().unread.general).toBe(0)
    })
  })

  // The testkit relay's `ready` carries no counts, so these drive the real client with a scripted socket
  // (helpers/scripted-socket.ts).
  describe('read marks made offline, against what the next `ready` says', () => {
    type Script = { unread: Record<string, number>; read_upto?: Record<string, number> }
    let rig = scriptedSockets()
    let c2: SocketClient
    let online = true
    const marks = () => rig.sent('thread.read').map((f) => f.up_to_seq)

    async function startScripted(first: Script) {
      rig = scriptedSockets(first)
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
    }
    async function dropThenReturn(next: Script, whileDown: () => void) {
      const had = rig.sockets.length
      online = false
      rig.drop()
      await waitFor(() => c2.store.getState().connection !== 'online', 2000, 'down')
      whileDown()
      rig.script = next
      online = true
      c2.reconnect()
      await waitFor(() => rig.sockets.length === had + 1 && c2.store.getState().connection === 'online', 4000, 'back')
      await settle(50)
    }
    afterEach(() => c2?.close())

    it('the relay`s older count does not bring the read rows back, and rows that came while away still count', async () => {
      await startScripted({ unread: { general: 2 }, read_upto: { general: 0 } })
      expect(c2.store.getState().unread.general).toBe(2)
      // the relay never heard the mark: its count is the 2 read rows plus 1 that arrived while this device was away
      await dropThenReturn({ unread: { general: 3 }, read_upto: { general: 0 } }, () => {
        expect(c2.markThreadRead('general', 5)).toBe(true)
        expect(c2.store.getState().unread.general).toBe(0)
      })
      expect(marks()).toEqual([5])
      expect(c2.store.getState().unread.general).toBe(1)
      expect(c2.store.getState().readUpto?.general).toBe(5)
    })

    // Review finding 4: the relay refuses an unpinned device's frames, and a read mark is not answered or retried.
    it('review 4: a read mark waits until the Mac has pinned this device', async () => {
      rig = scriptedSockets({ unread: { general: 2 }, read_upto: { general: 0 } })
      online = true
      c2 = createSocketClient({
        storage: createMemoryStorage(),
        wsUrl: 'ws://scripted.invalid/ws',
        WebSocketImpl: rig.Impl,
        isOnline: () => online,
      })
      const key = await c2.ensureDevice()
      await c2.start({ pinned: false })
      await waitFor(() => c2.store.getState().connection === 'online', 4000, 'online')
      expect(c2.markThreadRead('general', 5)).toBe(true)
      expect(c2.store.getState().unread.general).toBe(0)
      await settle(50)
      expect(marks()).toEqual([])
      rig.push(mkFrame('device.pinned', { device_id: key.deviceId, ok: true }))
      await waitFor(() => marks().length === 1, 2000, 'sent once pinned')
      expect(marks()).toEqual([5])
    })

    // #1653: the app is opened with no network, so the read is made before this page has had any `ready`. The relay`s mark
    // as this device knew it has to come from the saved cache.
    async function readOnColdStart(next: Script) {
      const storage = createMemoryStorage()
      rig = scriptedSockets({ unread: { general: 2 }, read_upto: { general: 5 } })
      online = true
      const open = () =>
        createSocketClient({
          storage,
          wsUrl: 'ws://scripted.invalid/ws',
          WebSocketImpl: rig.Impl,
          backoff: { baseMs: 5, maxMs: 10 },
          isOnline: () => online,
        })
      const before = open()
      await before.ensureDevice()
      await before.start({ pinned: true })
      await waitFor(() => before.store.getState().connection === 'online', 4000, 'online')
      await settle(400) // past the snapshot`s save delay
      before.close()

      online = false
      rig.script = next
      c2 = open()
      await c2.ensureDevice()
      await c2.start({ pinned: true })
      expect(c2.store.getState().unread.general).toBe(2)
      expect(c2.markThreadRead('general', 7)).toBe(true)
      expect(c2.store.getState().unread.general).toBe(0)
      online = true
      c2.reconnect()
      await waitFor(() => c2.store.getState().connection === 'online', 4000, 'back')
      await settle(50)
    }

    it('a thread read after opening the app offline reaches the relay when the link comes back', async () => {
      await readOnColdStart({ unread: { general: 2 }, read_upto: { general: 5 } })
      expect(marks()).toEqual([7])
      expect(c2.store.getState().unread.general).toBe(0)
    })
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
      await settle(50)
    }

    it('goes from this screen at once and to the relay, naming the mark', () => {
      c2.markThreadDone('general', FIRST)
      expect(stateNow()).toBe('idle')
      expect(doneSent()).toEqual([['general', FIRST]])
    })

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
})

// A message the Mac refused (receipt `not_delivered`) sent from another device while this one was away: the relay names it
// in `ready.not_delivered`, then replays the owner's own frame. The row must say it was not delivered, never "Sent".
describe('catchup not delivered', () => {
  it("another device's message the Mac refused is not shown as sent after a catch-up", async () => {
    const lost = newId('m')
    const fine = newId('m')
    const rig = scriptedSockets({ not_delivered: [lost] })
    const storage = createMemoryStorage()
    await storage.put('cache', SNAPSHOT, { messages: {}, lastSeq: 7 })
    const client = createSocketClient({
      storage,
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
      isOnline: () => true,
    })
    const phone = createSocketClient({ storage: createMemoryStorage() })
    const stored = async (id: string, seq: number) => ({
      ...((await phone.signOwnerFrame({
        v: 1,
        type: 'message',
        id: newUlid(),
        ts: AT,
        thread_id: 'general',
        client_msg_id: id,
        text: 'restart the server',
        attachments: [],
      } as never)) as Record<string, unknown>),
      relay: { seq, received_at: AT },
    })
    const receipt = (id: string) => client.store.getState().messages.general?.find((m) => m.id === id)?.receipt
    try {
      await client.ensureDevice()
      await client.start({ pinned: true })
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
      const frames = [await stored(lost, 8), await stored(fine, 9)]
      rig.push(mkFrame('catchup.batch', { from_seq: 8, to_seq: 9, more: false, frames }))
      expect(receipt(fine)).toBe('sent')
      expect(receipt(lost)).toBe('not_delivered')
    } finally {
      client.close()
    }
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

  it('a chat too long to read again is given up until it is opened anew, not started over with every older page', async () => {
    const first = row(900)
    live(first)
    client.store.setState({ devicePinned: true, presence: { bridge_online: true, last_seen: AT, queue_depth: 0 } })
    const pages = Array.from({ length: 40 }, () => Array.from({ length: 100 }, () => row(-5)))
    const answered = new Set<unknown>()
    const looks = (field: string, n: number) =>
      vi.waitFor(
        () => {
          for (const f of rig.sent('history.request').filter((x) => !answered.has(x) && answered.add(x))) {
            const messages = f.after_id ? pages.pop() : f.before_seq === 900 ? [] : [{ ...first, seq: -9 }]
            const page = { request_id: f.request_id, thread_id: 'general', messages, has_more: false, has_newer: true }
            rig.push(mkFrame('history.page', page))
          }
          expect(rig.sent('history.request').filter((f) => f[field] !== undefined)).toHaveLength(n)
        },
        { timeout: t(3000), interval: 1 },
      )
    const older = () => client.loadHistory('general', 900)
    void older()
    await looks('after_id', 40)
    for (const n of [2, 3]) {
      const page = older()
      await looks('before_seq', n + 1) // each older page, and the one question for the newest
      await page
    }
    expect(rig.sent('history.request').filter((f) => f.around_id)).toHaveLength(1)
    client.showThread?.('general')
    void older()
    await looks('around_id', 2)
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
    const updated = vi.fn()
    const stop = client.store.subscribe(updated)
    rig.push(mkFrame('history.page', { request_id, thread_id: 'general', messages: all.slice(0, 60), has_more: false }))
    stop()
    expect(updated).toHaveBeenCalledTimes(1)
    await page
    expect(texts('general')).toEqual(all.map((m) => m.text))
  })
})

// A phone clock that is minutes off must not lock the owner out of signed reads (PR #55 review, finding A): the app learns
// the relay's time from `ready` and stamps owner frames with it, so the Mac's read window (now + 2 min / now - 5 min) holds.
describe('clock offset', () => {
  let relay: FakeRelay | undefined
  let bridge: FakeBridge | undefined
  let client: SocketClient | undefined

  afterEach(async () => {
    client?.close()
    await bridge?.close()
    await relay?.stop()
  })

  async function start(skewMs: number) {
    relay = await new FakeRelay().start()
    bridge = await new FakeBridge({ relayWs: relay.wsBase, key: relay.bridgeKey }).connect()
    const c = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
      now: () => Date.now() + skewMs,
    })
    client = c
    await c.ensureDevice()
    await c.start({ pinned: true })
    await waitFor(() => c.store.getState().connection === 'online', 4000, 'online')
    return c
  }

  const lastHistoryTs = async () => {
    const r = relay as FakeRelay
    await waitFor(
      () => r.frames.some((f) => f.direction === 'from_app' && f.raw.type === 'history.request'),
      3000,
      'history.request',
    )
    const f = r.frames.filter((x) => x.direction === 'from_app' && x.raw.type === 'history.request').at(-1)
    return f?.raw as Record<string, unknown>
  }

  describe('signed frames use the relay clock', () => {
    it('a phone 6 min slow still signs a history.request within seconds of real time', async () => {
      const c = await start(-6 * 60_000)
      void c.loadHistory('general', 5).catch(() => {})
      const raw = await lastHistoryTs()
      expect(Math.abs(Date.parse(String(raw.ts)) - Date.now())).toBeLessThan(10_000)
      const key = await c.deviceKey()
      expect(await verifyOwnerFrame(raw, key?.publicJwk as never)).toBe(true)
    })
  })
})
