// Dropped-frame security notices (issue 1530): a notice sits by its own time, and a burst of identical ones is one row.
import type { MessageT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { collapseNoticeBursts } from '../../src/features/threads/noticeBursts.ts'
import { orderTimelineRows } from '../../src/features/threads/Timeline.tsx'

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

  it('a notice between two messages sits between them, and a newer one stays last', () => {
    const rows = [real(1, 7, 19), real(2, 7, 27), notice('mid', 7, 22), notice('late', 8, 0)]
    expect(keys(rows)).toEqual(['m_1', 'm_mid', 'm_2', 'm_late'])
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

  it('a different notice does not collapse with them', () => {
    const rows = collapsed([notice('a', 3, 0), notice('b', 3, 5, 'Something else happened.'), notice('c', 3, 10)])
    expect(rows).toHaveLength(3)
    expect(rows.every((r) => r.repeat === undefined)).toBe(true)
  })

  it('a real message between two identical notices keeps them apart', () => {
    const rows = collapsed([notice('a', 3, 0), real(1, 3, 30), notice('b', 4, 0)])
    expect(rows.map((r) => r.key)).toEqual(['m_a', 'm_1', 'm_b'])
    expect(rows.every((r) => r.repeat === undefined)).toBe(true)
  })

  it('identical notices on two different days do not collapse', () => {
    const next = { ...notice('b', 3, 0), created_at: new Date(Date.UTC(2026, 11, 15, 3)).toISOString() }
    expect(collapsed([notice('a', 3, 0), next])).toHaveLength(2)
  })

  it('two identical agent messages do not collapse: only system notices do', () => {
    const a = { ...real(1, 7, 0), text: 'ok' }
    const b = { ...real(2, 7, 1), text: 'ok' }
    expect(collapsed([a, b])).toHaveLength(2)
  })
})
