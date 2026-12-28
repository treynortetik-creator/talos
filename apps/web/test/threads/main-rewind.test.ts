import { type MessageT, sharedRewinds } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { rewoundMessages } from '../../src/features/threads/timelineRows.ts'

it('names only later shared chats and keeps a new arrival out of the gray messages', () => {
  const trip = { thread_id: 'trip', name: 'Trip', through: 5 }
  const list = [trip, { thread_id: 'garden', name: 'Garden', through: 2 }]
  expect(sharedRewinds(list, 3)).toEqual([trip])
  const rows = [4, 5, 6, 7].map((seq) => ({ seq, id: String(seq), author: 'owner' }) as MessageT)
  rows[3] = { ...rows[3]!, author: 'system', rewind_after_seq: 3, rewind_through_seq: trip.through }
  expect([...rewoundMessages(rows)]).toEqual(['4', '5'])
})
