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

// five 'zebra' matches whose ranking is fixed by their length: a < b < c < d < e (shorter ranks higher)
const ranked = () => {
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ')
  return ['a', 'b', 'c', 'd', 'e'].map((_, i) => msg(`zebra ${filler(8 + i * 12)}`))
}
const open = (opts: Record<string, unknown> = {}) => {
  const s = openHistory(join(tempHome(), 'h.sqlite'))
  stores.push(s)
  const rows = ranked()
  for (const m of rows) s.addMessage(m)
  const svc = createSearchService(s, opts)
  while (svc.tick()) {}
  return { s, svc, rows }
}
const ids = (r: { hits: Array<{ message_id: string }> }) => r.hits.map((h) => h.message_id)
const reCursor = (cursor: string, change: (c: Record<string, unknown>) => void) => {
  const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
  change(c)
  return Buffer.from(JSON.stringify(c)).toString('base64url')
}

test('relevance paging: a page-1 row deleted before Show more does not shift the next page', async () => {
  const { s, svc, rows } = open()
  const [a, b, c, d, e] = rows as [MessageT, MessageT, MessageT, MessageT, MessageT]
  const p1 = await svc.query(q('zebra'))
  expect(ids(p1)).toEqual([a.id, b.id])
  s.deleteMessage(a.id)
  while (svc.tick()) {}
  const p2 = await svc.query(q('zebra', { cursor: p1.next_cursor }))
  expect(ids(p2)).toEqual([c.id, d.id])
  const p3 = await svc.query(q('zebra', { cursor: p2.next_cursor }))
  expect(ids(p3)).toEqual([e.id])
  expect(p3.next_cursor).toBeNull()
})

test('relevance paging: a cursor whose snapshot is unknown says the results changed instead of ranking again', async () => {
  const { svc } = open()
  const p1 = await svc.query(q('zebra'))
  const forged = reCursor(p1.next_cursor as string, (c) => {
    c.k = 'nosuchkey'
  })
  await expect(svc.query(q('zebra', { cursor: forged }))).rejects.toMatchObject({ code: 'bad_query' })
})

test('relevance paging: a snapshot past its time limit (injected clock) says the results changed', async () => {
  let t = Date.now()
  const { svc } = open({ now: () => t })
  const p1 = await svc.query(q('zebra'))
  t += 11 * 60_000
  await expect(svc.query(q('zebra', { cursor: p1.next_cursor }))).rejects.toMatchObject({ code: 'bad_query' })
})

test('relevance paging: using a snapshot renews it, so a slow reader is not cut off', async () => {
  let t = Date.now()
  const { svc } = open({ now: () => t })
  const p1 = await svc.query(q('zebra'))
  t += 9 * 60_000
  const p2 = await svc.query(q('zebra', { cursor: p1.next_cursor }))
  t += 9 * 60_000 // 18 minutes after page 1, 9 after page 2
  const p3 = await svc.query(q('zebra', { cursor: p2.next_cursor }))
  expect(p3.hits.length).toBe(1)
})

test('relevance paging: a snapshot in use is not the next one evicted', async () => {
  const { svc } = open()
  const other = (i: number) =>
    q('zebra', { filters: { ...F0, after: new Date(Date.UTC(2000, 0, i + 1)).toISOString() } })
  const p1 = await svc.query(q('zebra'))
  for (let i = 0; i < 40; i++) await svc.query(other(i))
  const p2 = await svc.query(q('zebra', { cursor: p1.next_cursor })) // used: now the newest snapshot
  for (let i = 40; i < 80; i++) await svc.query(other(i))
  const p3 = await svc.query(q('zebra', { cursor: p2.next_cursor }))
  expect(p3.hits.length).toBe(1)
})

test("relevance paging: a snapshot taken for another search is not used under this search's cursor", async () => {
  const { svc } = open()
  const p1 = await svc.query(q('zebra'))
  const otherFilters = { ...F0, after: new Date(Date.UTC(2000, 0, 1)).toISOString() }
  const o1 = await svc.query(q('zebra', { filters: otherFilters }))
  const key = JSON.parse(Buffer.from(p1.next_cursor as string, 'base64url').toString('utf8')).k
  const mixed = reCursor(o1.next_cursor as string, (c) => {
    c.k = key
  })
  await expect(svc.query(q('zebra', { filters: otherFilters, cursor: mixed }))).rejects.toMatchObject({
    code: 'bad_query',
  })
})
