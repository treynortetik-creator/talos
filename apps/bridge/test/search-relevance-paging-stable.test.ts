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
    limit: 2,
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

test('relevance paging: a transcript arriving between pages repeats no hit and drops none', async () => {
  const s = openHistory(join(tempHome(), 'h.sqlite'))
  stores.push(s)
  const svc = createSearchService(s)
  const strong = [
    msg('zebra once with some other words around it one'),
    msg('zebra once with some other words around it two'),
  ]
  const weak = [
    msg('zebra and a lot of other words here to dilute the score of this one a great deal more'),
    msg('zebra and many many other words too that dilute this score quite a bit further still ok'),
  ]
  const voice = msg(
    'voice note zebra plus lots and lots of other filler words that make it rank last of all here ok fine',
  )
  for (const m of [...strong, ...weak, voice]) s.addMessage(m)
  while (svc.tick()) {}
  const p1 = await svc.query(q('zebra'))
  // the voice note's transcript lands (or a text file's contents get indexed) while the owner reads page 1
  s.updateTranscript(voice.id, { text: 'zebra zebra zebra zebra zebra zebra' } as never)
  const seen = [...p1.hits.map((h) => h.message_id)]
  let cursor = p1.next_cursor
  while (cursor) {
    const p = await svc.query(q('zebra', { cursor }))
    seen.push(...p.hits.map((h) => h.message_id))
    cursor = p.next_cursor
  }
  expect(new Set(seen).size).toBe(seen.length)
  expect(seen).toContain(voice.id)
  expect(seen.length).toBe(5)
})
