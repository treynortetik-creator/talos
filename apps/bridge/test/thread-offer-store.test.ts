import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { queueMainInbound } from '../src/main-inbound.ts'
import { WaitingMessages } from '../src/waiting-messages.ts'
import { WorkerStore } from '../src/worker/store.ts'
import { testTempDir } from './temp-dirs.ts'

test('only recent deliveries count while routes move, wait for a choice or go to the main session', () => {
  const db = new Database(':memory:')
  const store = new WorkerStore(db)
  const pending = (now: number) =>
    new WaitingMessages({ store: { db }, clock: { now: () => now } } as never, store).hasDelivery()
  const meta = { thread_id: 'trip', kind: 'text', trust: 'owner' }
  const note = (message_id: string) => ({ content: 'Book it', meta: { ...meta, message_id } })
  const times = { woke_at: 1_000, deadline_at: 181_000, cold: false }
  const route = (id: string) => store.addRoute({ message_id: id, thread_id: 'trip', notification: note(id), ...times })
  route('m_a')
  expect(pending(901_000)).toBe(true)
  expect(pending(901_001)).toBe(false)
  store.park('m_a', 'trip', 'deadline', 5_000)
  expect(pending(5_000)).toBe(false)
  expect(store.rekey('m_a', 'packing', 6_000, 9_000, true)).toBe(true)
  expect(store.route('m_a')).toMatchObject({ thread_id: 'packing', woke_at: 6_000, deadline_at: 9_000, cold: true })
  expect(store.offer('m_a')).toBeUndefined()
  expect(store.waiting('packing')).toHaveLength(1)
  route('m_b')
  store.claim('m_b', 'worker:trip', 7_000)
  expect(store.rekey('m_b', 'packing', 8_000, 9_000, true)).toBe(false)
  store.claimMainHandover('m_a', 8_000)
  expect(pending(8_000)).toBe(true)
  expect(pending(901_001)).toBe(false)
  queueMainInbound(db, testTempDir('delivery-'), note('m_c'), 907_000)
  expect(pending(907_000)).toBe(true)
  expect(pending(1_807_001)).toBe(false)
})
