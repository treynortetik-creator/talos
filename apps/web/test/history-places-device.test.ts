// @vitest-environment node
import { type MessageT, newId } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'

import { scriptedSockets } from './helpers/scripted-socket.ts'

let relay: ReturnType<typeof scriptedSockets>
let client: SocketClient

beforeEach(async () => {
  relay = scriptedSockets({ server_seq: 0 })
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://scripted.invalid/ws',
    WebSocketImpl: relay.Impl,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
})
afterEach(() => client.close())

const msg = (seq: number): MessageT => ({
  id: newId('m'),
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text: `message ${seq}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq,
  created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + seq * 1000).toISOString(),
})
async function loadPage(beforePage: () => void) {
  const page = client.loadHistory('general')
  await waitFor(() => relay.sent('history.request').length > 0, 2000, 'history request')
  const request_id = relay.sent('history.request')[0]?.request_id
  beforePage()
  relay.push(mkFrame('history.page', { request_id, thread_id: 'general', messages: [msg(500)], has_more: true }))
  return page
}

function advance(last: number) {
  if (last)
    relay.push({
      ...mkFrame('reply', { message: { ...msg(last), thread_id: 'other', seq: undefined } }),
      relay: { seq: last, received_at: new Date().toISOString() },
    })
  expect(client.store.getState().lastSeq).toBe(last)
}

it.each([
  [0, 0, 500],
  [100, 100, 100],
  [0, 100, 100],
])('history requested at %i and received at %i reconnects at %i', async (start, end, expected) => {
  advance(start)
  await loadPage(() => end !== start && advance(end))
  client.reconnect()
  await waitFor(() => relay.sent('hello').length > 1, 4000, 'second hello')
  expect(relay.sent('hello').at(-1)?.last_seq).toBe(expected)
})

it('a pending page cannot restore messages after a reset', async () => {
  expect(await loadPage(() => relay.push(mkFrame('catchup.reset', { min_seq: 5000 })))).toMatchObject({ stale: true })
  expect(client.store.getState().messages.general ?? []).toEqual([])
})
