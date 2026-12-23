// @vitest-environment node
// Read marks between this device, the relay and the owner's other devices (bug hunt 2026-11-10, web findings 6 and 8).
//  - A thread read while the socket is down clears the count here; the mark must still reach the relay once the socket is
//    back, or the relay (push badge, `ready.unread`, the other devices) goes on counting a thread the owner has read.
//  - A `thread.read` from another device says how far THAT device read (`up_to_seq`). A reply this device got after that
//    point is still unread on the relay, so it stays unread here.
import { newId } from '@talos-app/protocol'
import { FakeRelay, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { scriptedSockets } from './helpers/scripted-socket.ts'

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
