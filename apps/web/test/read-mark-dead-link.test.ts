// @vitest-environment node
// A thread read while the link is already dead but still looks open (the Mac just woke): the relay never hears the mark, so
// it must go out again on the next connection, unless the relay is known to have it or someone spoke since.
import { waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SNAPSHOT } from '../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { scriptedSockets } from './helpers/scripted-socket.ts'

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
