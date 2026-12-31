// @vitest-environment node
// #1768: the Mac's history pages can hold rows with no relay seq, in their place in the page. Drawn as unsent local rows
// they sat under every newer message, so the thread's bottom (and ↓ / Jump to latest) was a message from days ago.
import { type MessageT, newId } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { orderTimelineRows } from '../src/features/threads/timelineRows.ts'
import { placeCached, placePage } from '../src/lib/historyPlace.ts'
import { mergeHistory } from '../src/lib/socket-state.ts'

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
  const back = row('taken back', 51, 'owner')
  const page = [row('first', undefined, 'owner'), row('reply', 50), row('follow-up', undefined, 'owner'), back]
  const note = { ...row('note', 103, 'system'), waiting_change: { message_id: back.id } }
  const ordered = orderTimelineRows(mergeHistory([row('newest', 102), note], placePage(page)), [])
  expect(ordered.map((r) => r.message?.text)).toEqual(['first', 'reply', 'follow-up', 'newest', 'note'])
})

it('places old cached rows by time and leaves unsent ones at the bottom', () => {
  const old = row('old owner', undefined, 'owner')
  const queued = { ...row('queued', undefined, 'owner'), created_at: old.created_at }
  const placed = placeCached([row('before', 0), row('newest', 102), old, queued], new Set([queued.id]))
  expect(placed.map((m) => m.text)).toEqual(['before', 'old owner', 'newest', 'queued'])
})
