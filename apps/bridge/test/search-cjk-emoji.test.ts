import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type FrameOf, type MessageT, newId, newUlid } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { type HistoryStore, openHistory } from '../src/history-store.ts'
import { createSearchService } from '../src/search/install.ts'
import { tempHome } from './helpers.ts'

const stores: HistoryStore[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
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
const msg = (text: string, over: Partial<MessageT> = {}): MessageT =>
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
    ...over,
  }) as MessageT

function setup(...texts: Array<string | MessageT>) {
  const s = openHistory(join(tempHome(), 'h.sqlite'))
  stores.push(s)
  const svc = createSearchService(s)
  for (const t of texts) s.addMessage(typeof t === 'string' ? msg(t) : t)
  while (svc.tick()) {}
  const find = async (text: string, over: Record<string, unknown> = {}) => (await svc.query(q(text, over))).hits
  const n = async (text: string) => (await find(text)).length
  return { s, svc, find, n }
}

test('CJK: a word in the middle of a Chinese or Japanese sentence is found', async () => {
  const { find, n } = setup('我们明天下午三点开会', '東京の会議は延期になりました', '東京タワー集合')
  expect(await n('下午三点')).toBe(1)
  const [hit] = await find('开会')
  expect(hit?.snippet).toBe('我们明天下午三点开会')
  expect(hit?.marks).toEqual([[8, 10]])
})

test('an emoji-only query finds the messages that contain it, and marks the emoji whole', async () => {
  const { find, n } = setup('Emoji test 👋🏽 👍🏿 👩🏻‍🔬 🏳️‍🌈 🇯🇵', 'plain words only', 'thumbs 👍🏿 again', 'love ❤️ you')
  expect(await n('👍🏿')).toBe(2)
  expect(await n('🎉')).toBe(0)
  const marked = async (e: string) => {
    const [h] = await find(e)
    return h?.marks.map(([a, b]) => h.snippet.slice(a, b))
  }
  expect(await marked('👋')).toEqual(['👋🏽'])
  expect(await marked('🔬')).toEqual(['👩🏻‍🔬'])
})

test("From: You never finds, or shows, a shared page's Chinese text or emoji", async () => {
  const shared = msg('看看这个', { share_content: { title: '预算会议 👍', text: '我们开会' } } as Partial<MessageT>)
  const { find } = setup(shared)
  const own = { filters: { ...F0, from: 'owner' } }
  const agentless = { filters: { ...F0, from: 'any' } }
  for (const w of ['开会', '👍']) {
    expect(await find(w, agentless)).toHaveLength(1)
    expect(await find(w, own)).toHaveLength(0)
  }
})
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
  const p1 = await svc.query(q('zebra', { limit: 2 }))
  // the voice note's transcript lands (or a text file's contents get indexed) while the owner reads page 1
  s.updateTranscript(voice.id, { text: 'zebra zebra zebra zebra zebra zebra' } as never)
  const seen = [...p1.hits.map((h) => h.message_id)]
  let cursor = p1.next_cursor
  while (cursor && seen.length <= 5) {
    const p = await svc.query(q('zebra', { limit: 2, cursor }))
    seen.push(...p.hits.map((h) => h.message_id))
    cursor = p.next_cursor
  }
  expect(new Set(seen).size).toBe(seen.length)
  expect(seen).toContain(voice.id)
  expect(seen.length).toBe(5)
})
