// Dropped-frame security notices (issue 1530): a notice sits by its own time, and a burst of identical ones is one row.
import type { MessageT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { newestMessage } from '../../src/features/threads/newestMessage.ts'
import { collapseNoticeBursts } from '../../src/features/threads/noticeBursts.ts'
import { orderTimelineRows } from '../../src/features/threads/timelineRows.ts'

const DROPPED = 'A message failed its security check and was dropped.'
const iso = (h: number, min = 0) => new Date(Date.UTC(2026, 11, 13, h, min)).toISOString()
const real = (seq: number, h: number, min: number): MessageT => ({
  id: `m_${seq}`,
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text: `message ${seq}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq,
  created_at: iso(h, min),
})
/** What addSystemRow makes: no seq, so it is a local row. */
const notice = (id: string, h: number, min: number, text = DROPPED): MessageT => ({
  id: `m_${id}`,
  thread_id: 'general',
  author: 'system',
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: iso(h, min),
})
const keys = (m: MessageT[]) => orderTimelineRows(m, []).map((r) => r.key)

describe('a notice sorts by its own time', () => {
  it('a notice for an old frame, created late, is drawn above the newer messages', () => {
    const rows = [real(1, 7, 19), real(2, 7, 25), real(3, 7, 27), notice('e1', 3, 5), notice('e2', 6, 56)]
    expect(keys(rows)).toEqual(['m_e1', 'm_e2', 'm_1', 'm_2', 'm_3'])
  })
})

describe('a burst of identical notices is one row', () => {
  const twelve = Array.from({ length: 12 }, (_, i) => notice(`e${i}`, 3 + Math.floor(i / 3), (i % 3) * 20))
  const collapsed = (m: MessageT[]) => collapseNoticeBursts(orderTimelineRows(m, []))

  it('12 identical adjacent notices draw as one row with a count of 12', () => {
    const rows = collapsed([...twelve, real(1, 7, 19)])
    expect(rows.map((r) => [r.key, r.repeat])).toEqual([
      ['m_e0', 12],
      ['m_1', undefined],
    ])
  })

  it('a real message between two identical notices keeps them apart', () => {
    const rows = collapsed([notice('a', 3, 0), real(1, 3, 30), notice('b', 4, 0)])
    expect(rows.map((r) => r.key)).toEqual(['m_a', 'm_1', 'm_b'])
    expect(rows.every((r) => r.repeat === undefined)).toBe(true)
  })

  it('two identical agent messages do not collapse: only system notices do', () => {
    const a = { ...real(1, 7, 0), text: 'ok' }
    const b = { ...real(2, 7, 1), text: 'ok' }
    expect(collapsed([a, b])).toHaveLength(2)
  })
})

describe('the audio of a reply that came after its text', () => {
  const audio = (seq: number, of: string): MessageT => {
    const { text: _text, ...row } = real(seq, 7, seq)
    const attachments = [{ media_id: 'x_1', kind: 'audio', role: 'voice_reply' }] as unknown as MessageT['attachments']
    return { ...row, kind: 'file', reply_to: of, attachments }
  }

  it('is drawn in the row of its text, also after a newer message; without its text it is a row of its own', () => {
    const list = [real(1, 7, 1), real(2, 7, 2), audio(3, 'm_1')]
    const rows = orderTimelineRows(list, [])
    expect(rows.map((r) => [r.key, r.message?.attachments.length])).toEqual([
      ['m_1', 1],
      ['m_2', 0],
    ])
    expect(orderTimelineRows(list, [])[0]?.message).toBe(rows[0]?.message) // the same object: the row is not drawn again
    expect(newestMessage(list)?.id).toBe('m_2')
    expect(keys([real(2, 7, 2), audio(3, 'm_1')])).toEqual(['m_2', 'm_3'])
  })
})
