// @vitest-environment node
// #1768: the Mac's history pages can hold rows with no relay seq, in their place in the page. Drawn as unsent local rows
// they sat under every newer message, so the thread's bottom (and ↓ / Jump to latest) was a message from days ago.
import { type MessageT, newId } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { orderTimelineRows } from '../src/features/threads/timelineRows.ts'
import { byPlace, placeCached, placePage } from '../src/lib/historyPlace.ts'

const row = (text: string, seq?: number, author: MessageT['author'] = 'agent'): MessageT => ({
  id: newId('m'),
  thread_id: 'general',
  author,
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  ...(seq !== undefined ? { seq } : {}),
  created_at: new Date(Date.UTC(2026, 11, 11) + (seq ?? 0) * 1000).toISOString(),
})

it('keeps unnumbered rows between the right messages when paging back', () => {
  const older = placePage([row('first', undefined, 'owner'), row('reply', 50), row('follow-up', undefined, 'owner')])
  const ordered = orderTimelineRows([row('newest', 102), ...older].sort(byPlace), [])
  expect(ordered.map((r) => r.message?.text)).toEqual(['first', 'reply', 'follow-up', 'newest'])
})

describe('a cache written before rows had a place (#1768)', () => {
  it('places history rows by time and leaves unsent ones at the bottom', () => {
    const old = row('old owner', undefined, 'owner')
    const queued = { ...row('queued', undefined, 'owner'), created_at: old.created_at }
    const list = [row('before', 0), row('newest', 102), old, queued]
    expect(placeCached(list, new Set([queued.id])).map((m) => m.text)).toEqual([
      'before',
      'old owner',
      'newest',
      'queued',
    ])
  })
})
