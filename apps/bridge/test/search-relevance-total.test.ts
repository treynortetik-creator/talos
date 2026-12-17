import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type FrameOf, type MessageT, newId, newUlid } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { type HistoryStore, openHistory } from '../src/history-store.ts'
import { createSearchService } from '../src/search/install.ts'
import { tempHome } from './helpers.ts'

const stores: HistoryStore[] = []
afterEach(() => {
  for (const s of stores.splice(0))
    try {
      s.close()
    } catch {}
})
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

test('relevance: the match count is not stuck at 200 when more messages match', async () => {
  const s = openHistory(join(tempHome(), 'h.sqlite'))
  stores.push(s)
  const svc = createSearchService(s)
  for (let i = 0; i < 250; i++) s.addMessage(msg(`invoice number ${i}`))
  while (svc.tick()) {}
  const newest = await svc.query(q('invoice', { sort: 'newest' }))
  const relevance = await svc.query(q('invoice'))
  expect(newest.total_estimate).toBe(250)
  expect(relevance.total_estimate).toBe(250)
  const page2 = await svc.query(q('invoice', { cursor: relevance.next_cursor }))
  expect(page2.total_estimate).toBe(250)
})
