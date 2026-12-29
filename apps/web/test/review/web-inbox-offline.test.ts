// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from '../helpers/fake-ws.ts'

const eventId = 'e_01JBF40000000000000000000A'
let client: SocketClient
let sockets: FakeWs[]
beforeEach(async () => {
  sockets = resetFakeSockets()
  vi.useFakeTimers()
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://fake.invalid/ws',
    WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    isOnline: () => true,
    inboxAnswerGraceMs: 100,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  sockets[0]?.up()
})
afterEach(() => {
  client.close()
  vi.useRealTimers()
})

it.each([
  ['internal', true],
  ['bad_frame', false],
  ['no answer', true],
] as const)('replays Done only after a temporary failure or missing answer (%s)', async (code, retry) => {
  await client.updateInbox(eventId, { state: 'done' })
  const first = sockets[0]?.of('inbox.update')[0]
  expect(first).toMatchObject({ event_id: eventId, state: 'done' })
  if (code !== 'no answer') sockets[0]?.deliver('error', { ref: first?.id, code, message: 'save failed' })
  client.reconnect()
  const next = sockets[1]!
  next.up()
  if (code === 'no answer') expect(next.of('inbox.update')).toEqual([])
  await vi.advanceTimersByTimeAsync(101)
  expect(client.store.getState().connection).toBe('online')
  expect(next.of('inbox.update')).toEqual(retry ? [expect.objectContaining({ event_id: eventId, state: 'done' })] : [])
})
