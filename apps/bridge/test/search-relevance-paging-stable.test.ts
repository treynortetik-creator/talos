import { expect, test } from 'bun:test'
import { type FrameOf, type MessageT, newId, newUlid } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { openHistory } from '../src/history-store.ts'
import { createSearchService } from '../src/search/install.ts'

const F0 = { thread_ids: [], from: 'any', has_file: null, after: null, before: null } as const
const q = (text: string, over: Record<string, unknown> = {}) =>
  ({
    ...mkFrame('search.query'),
    request_id: newUlid(),
    q: text,
    filters: F0,
    sort: 'relevance',
    cursor: null,
    limit: 50,
    ...over,
  }) as unknown as FrameOf<'search.query'>
const msg = (text: string): MessageT =>
  ({
    id: newId('m'),
    thread_id: 'general',
    author: 'owner',
    kind: 'text',
    text,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date().toISOString(),
  }) as MessageT

test('paging keeps the first 200 matches in order and rechecks each page against the current messages', async () => {
  const s = openHistory(':memory:')
  const svc = createSearchService(s)
  const rows = Array.from({ length: 200 }, (_, i) => msg(i % 7 > 2 ? 'zebra with a longer tail of words' : 'zebra'))
  for (const m of rows) s.addMessage(m)
  const filters = { ...F0, thread_ids: ['general'], from: 'owner' }
  const page = (cursor: string | null) => svc.query(q('zebra', { filters, cursor }))
  const first = await page(null)
  const walk = async () => {
    const hits = [...first.hits]
    let cursor = first.next_cursor
    while (cursor) {
      const more = await page(cursor)
      hits.push(...more.hits)
      cursor = more.next_cursor
    }
    return hits.map((h) => h.message_id)
  }
  s.addMessage(msg('zebra'))
  // the short ones rank first, newest first within each group: not the order the messages came in
  rows.reverse().sort((a, b) => (a.text?.length ?? 0) - (b.text?.length ?? 0))
  const ranked = rows.map((m) => m.id)
  expect(await walk()).toEqual(ranked)
  s.updateTranscript(ranked[100]!, { text: 'zebra zebra zebra zebra' } as never)
  s.addMessage({ ...rows[101]!, text: 'horse' })
  s.deleteMessage(ranked[102]!)
  s.db.query("UPDATE messages SET thread_id = 'inbox' WHERE id = ?").run(ranked[103]!)
  s.addMessage({ ...rows[104]!, via: 'share' })
  ranked.splice(101, 4)
  expect(await walk()).toEqual(ranked)
  s.close()
})

test('relevance: the match count is not stuck at 200 when more messages match', async () => {
  const s = openHistory(':memory:')
  const svc = createSearchService(s)
  for (let i = 0; i < 250; i++) s.addMessage(msg(`invoice number ${i}`))
  while (svc.tick()) {}
  const newest = await svc.query(q('invoice', { sort: 'newest' }))
  const relevance = await svc.query(q('invoice'))
  expect(newest.total_estimate).toBe(250)
  expect(relevance.total_estimate).toBe(250)
  const page2 = await svc.query(q('invoice', { cursor: relevance.next_cursor }))
  expect(page2.total_estimate).toBe(250)
  s.close()
})
