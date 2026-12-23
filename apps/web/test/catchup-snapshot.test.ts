// @vitest-environment node
// Back after days away: one `catchup.snapshot` moves this device to now, and older rows load behind it
// (src/lib/socket-catchup-snapshot.ts). The scripted socket says exactly what the relay would.
import { type CardT, newId } from '@talos-app/protocol'
import { buildCard, mkFrame } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { needsOwnerNow } from '../src/features/cards/logic.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { scriptedSockets } from './helpers/scripted-socket.ts'
import { AT, STAMP } from './helpers/socket-frames.ts'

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
  await client.start({ pinned: true })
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
