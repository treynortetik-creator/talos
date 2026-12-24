// Issue 920: two owner messages queued offline keep the order Send was pressed, even if the clock moved back between.
import type { MessageT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { orderTimelineRows } from '../../src/features/threads/timelineRows.ts'

const iso = (h: number, min = 0) => new Date(Date.UTC(2026, 11, 13, h, min)).toISOString()
const queued = (id: string, h: number, min: number): MessageT => ({
  id,
  thread_id: 'general',
  author: 'owner',
  kind: 'text',
  text: id,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: iso(h, min),
})

describe('queued owner messages after a clock rollback', () => {
  it('keeps send order when the second has an earlier timestamp', () => {
    const rows = orderTimelineRows([queued('first', 10, 5), queued('correction', 10, 4)], [])
    expect(rows.map((r) => r.key)).toEqual(['first', 'correction'])
  })
})
