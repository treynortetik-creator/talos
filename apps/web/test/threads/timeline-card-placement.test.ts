// A decided or expired card sits where it happened, not pinned under everything; a card still waiting stays last.
import type { CardT, MessageT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { orderTimelineRows, rewoundMessages } from '../../src/features/threads/timelineRows.ts'

const at = (min: number) => new Date(Date.UTC(2026, 9, 31, 12, min)).toISOString()
const msg = (seq: number, min: number): MessageT => ({
  id: `m_${seq}`,
  thread_id: 'talos',
  author: 'agent',
  kind: 'text',
  text: `message ${seq}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq,
  created_at: at(min),
})
const card = (id: string, min: number, state: CardT['state']): CardT =>
  ({ id, thread_id: 'talos', created_at: at(min), expires_at: '2099-01-01T00:00:00.000Z', state }) as CardT
const keys = (m: MessageT[], c: CardT[]) => orderTimelineRows(m, c).map((r) => r.key)
const stored = [msg(1, 0), msg(2, 10), msg(3, 20), msg(4, 30)]

describe('timeline card placement', () => {
  it.each(['done', 'failed', 'expired', 'superseded'] as const)(
    'a %s card with no message goes by created_at among the stored rows',
    (state) => {
      expect(keys(stored, [card('c_x', 15, state)])).toEqual(['m_1', 'm_2', 'c_x', 'm_3', 'm_4'])
    },
  )

  it('a pending card past its expiry is no longer waiting on the owner and is placed in the past', () => {
    const lapsed = { ...card('c_e', 15, 'pending'), expires_at: at(16) }
    const live = orderTimelineRows(stored, [lapsed], Date.parse(at(10)))
    const gone = orderTimelineRows(stored, [lapsed], Date.parse(at(60)))
    expect(live.map((r) => r.key)).toEqual(['m_1', 'm_2', 'm_3', 'm_4', 'c_e'])
    expect(gone.map((r) => r.key)).toEqual(['m_1', 'm_2', 'c_e', 'm_3', 'm_4'])
  })

  it('a card still waiting on the owner stays at the bottom, however old', () => {
    expect(keys(stored, [card('c_p', 5, 'pending')])).toEqual(['m_1', 'm_2', 'm_3', 'm_4', 'c_p'])
  })

  it('messages keep seq order even when their clocks disagree', () => {
    const skew = [msg(1, 50), msg(2, 10)]
    expect(keys(skew, [])).toEqual(['m_1', 'm_2'])
  })

  it('an optimistic message with no seq stays after the stored rows', () => {
    const optimistic = { ...msg(9, 5), id: 'm_local' } as MessageT
    delete (optimistic as { seq?: number }).seq
    expect(keys([...stored, optimistic], [card('c_x', 15, 'done')])).toEqual([
      'm_1',
      'm_2',
      'c_x',
      'm_3',
      'm_4',
      'm_local',
    ])
  })

  it('keeps the first pending card targeted by Needs You between its stored message neighbors', () => {
    const first = card('c_first', 5, 'pending')
    const second = card('c_second', 25, 'pending')
    const firstRow = { ...msg(2, 5), id: 'm_first_card', kind: 'card', card_id: first.id } as MessageT
    const secondRow = { ...msg(4, 25), id: 'm_second_card', kind: 'card', card_id: second.id } as MessageT
    const messages = [msg(5, 30), secondRow, msg(1, 0), firstRow, msg(3, 20)]
    const rows = orderTimelineRows(messages, [first, second], Date.parse(at(30)))
    expect(rows.map((r) => r.key)).toEqual(['m_1', 'm_first_card', 'm_3', 'm_second_card', 'm_5'])
    expect(rows[1]).toMatchObject({ at: firstRow.created_at, message: { card_id: first.id, seq: 2 } })
  })

  it('a card that has its own message is not shown twice', () => {
    const row = { ...msg(7, 15), id: 'm_card', kind: 'card', card_id: 'c_x' } as MessageT
    expect(keys([...stored, row], [card('c_x', 15, 'done')]).filter((k) => k === 'c_x')).toEqual([])
  })
})

it('keeps messages between each rewind point and its notice grey after the chat continues', () => {
  const messages = [
    msg(1, 0),
    msg(2, 1),
    msg(3, 2),
    { ...msg(4, 3), author: 'system', rewind_after_seq: 1 },
    msg(5, 4),
    msg(6, 5),
    { ...msg(7, 6), author: 'system', rewind_after_seq: 5 },
    msg(8, 7),
  ] as MessageT[]
  expect([...rewoundMessages(messages)]).toEqual(['m_2', 'm_3', 'm_6'])
  expect(messages).toHaveLength(8)
})
