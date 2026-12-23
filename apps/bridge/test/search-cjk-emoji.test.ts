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
  expect(await n('会議')).toBe(1)
  expect(await n('タワー')).toBe(1)
  expect(await n('开会 下午')).toBe(1)
  expect(await n('开会 会議')).toBe(0)
  expect(await n('会开')).toBe(0)
  const [hit] = await find('开会')
  expect(hit?.snippet).toBe('我们明天下午三点开会')
  expect(hit?.marks).toEqual([[8, 10]])
})

test('an emoji-only query finds the messages that contain it, and marks the emoji whole', async () => {
  const { find, n } = setup('Emoji test 👋🏽 👍🏿 👩🏻‍🔬 🏳️‍🌈 🇯🇵', 'plain words only', 'thumbs 👍🏿 again', 'love ❤️ you')
  expect(await n('👍🏿')).toBe(2)
  for (const e of ['👋', '🇯🇵', '👩🏻‍🔬', '🏳️‍🌈', '❤', '❤️', '"👋🏽"', 'Emoji test 👋🏽'])
    expect([e, await n(e)]).toEqual([e, 1])
  expect(await n('🎉')).toBe(0)
  const marked = async (e: string) => {
    const [h] = await find(e)
    return h?.marks.map(([a, b]) => h.snippet.slice(a, b))
  }
  expect(await marked('👋')).toEqual(['👋🏽'])
  expect(await marked('🔬')).toEqual(['👩🏻‍🔬'])
  expect(await marked('test 👋')).toEqual(['test', '👋🏽'])
})

test("From: You never finds, or shows, a shared page's Chinese text or emoji", async () => {
  const shared = msg('看看这个', { share_content: { title: '预算会议 👍', text: '我们开会' } } as Partial<MessageT>)
  const { find } = setup(shared)
  const own = { filters: { ...F0, from: 'owner' } }
  const agentless = { filters: { ...F0, from: 'any' } }
  for (const w of ['会议', '开会', '👍', '预算会议']) {
    expect(await find(w, agentless)).toHaveLength(1)
    expect(await find(w, own)).toHaveLength(0)
  }
})
