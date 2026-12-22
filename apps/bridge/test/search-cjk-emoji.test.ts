import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type FrameOf, type MessageT, newId, newUlid, sha256Hex } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { type HistoryStore, openHistory } from '../src/history-store.ts'
import { createSearchService, indexerFor } from '../src/search/install.ts'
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

test('words, excluded words and phrases work beside Chinese and emoji', async () => {
  const { n } = setup(
    'Meetings 👍 today 我们开会',
    'Meetings today',
    'report done✅ 我们开会',
    'great job',
    '100%会 a_b会',
  )
  expect(await n('meet 👍')).toBe(1)
  expect(await n('👍 meet')).toBe(1)
  expect(await n('meet -👍')).toBe(1)
  expect(await n('meet -开会')).toBe(1)
  expect(await n('开会 -meetings')).toBe(1)
  expect(await n('开会 -done -nothing')).toBe(1)
  expect(await n('开会 -👍')).toBe(1)
  expect(await n('-开会')).toBe(0) // only excluded: nothing is asked for
  expect(await n('"—" 开会')).toBe(2)
  expect(await n('开会👍')).toBe(1)
  expect(await n('"0%会"')).toBe(1) // LIKE's own signs are plain text
  expect(await n('"0_会"')).toBe(0)
  expect(await n('"们开"')).toBe(2)
})

test('what the index alone found for such a term is still found', async () => {
  const { find, n } = setup('会議 東京タワー', 'great job', 'call 2026 now', 'Meetings today', 'café会議')
  expect((await find('会議、東京'))[0]?.marks.length).toBeGreaterThan(0)
  expect(await n('"great 👍 job"')).toBe(1)
  expect(await n('2026👍')).toBe(1)
  expect(await n('2026\u200b')).toBe(1)
  expect(await n('meet👍')).toBe(1)
  expect(await n('CAFE会')).toBe(1)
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

test('newest and relevance page through every hit once', async () => {
  const { svc } = setup(...Array.from({ length: 25 }, (_, i) => `我们开会 ${i}`))
  for (const sort of ['newest', 'relevance']) {
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const r = await svc.query(q('开会', { sort, cursor, limit: 10 }))
      expect(r.total_estimate).toBe(25)
      seen.push(...r.hits.map((h) => h.message_id))
      cursor = r.next_cursor
    } while (cursor)
    expect([seen.length, new Set(seen).size]).toEqual([25, 25])
  }
})

test('an index that an earlier version built needs no rebuild: its text is searched as it is', async () => {
  const path = join(tempHome(), 'h.sqlite')
  const old = openHistory(path, () => {}) // no search index installed: only what the earlier version left
  old.addMessage(msg('我们明天下午三点开会 👍🏿'))
  old.db.exec(`CREATE VIRTUAL TABLE msg_fts_v2 USING fts5(text, share, transcript, names, files, card, share_names, share_files,
      tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
    INSERT INTO msg_fts_v2 SELECT json_extract(json, '$.text'), '', '', '', '', '', '', '' FROM messages;
    CREATE TABLE fts_files_v2 (media_id TEXT NOT NULL, ord INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY (ord, media_id))`)
  old.kvSet('search_hwm_v2', '1')
  old.close()
  const s = openHistory(path)
  stores.push(s)
  const svc = createSearchService(s) // no tick: nothing has been indexed again
  for (const w of ['开会', '👍🏿']) {
    const r = await svc.query(q(w))
    expect([r.hits.length, r.index]).toEqual([1, 'ready'])
  }
})

function fileSetup(bodies: string[]) {
  const home = tempHome()
  const media = join(home, 'media')
  mkdirSync(media, { recursive: true })
  const s = openHistory(join(home, 'h.sqlite'))
  stores.push(s)
  const svc = createSearchService(s, { mediaDir: media })
  bodies.forEach((body, i) => {
    const media_id = `md_${String(i + 1).padStart(26, '0')}`
    const file = join(media, `${media_id}.md`)
    writeFileSync(file, body)
    writeFileSync(join(media, `${media_id}.json`), JSON.stringify({ path: file }))
    const size = Buffer.byteLength(body)
    const ref = { media_id, kind: 'file', role: 'attachment', mime: 'text/markdown', name: `f${i}.md`, size }
    s.addMessage(msg('', { kind: 'file', attachments: [{ ...ref, sha256: sha256Hex(body) }] } as Partial<MessageT>))
  })
  while (svc.tick()) {}
  while (svc.tickFiles()) {}
  return { s, svc }
}

test('file text is stored and shown as written, however often its message is indexed', async () => {
  const body = 'icon \u{100194} nerd \u{f02a2} zero\u200bwidth 会議の予定 👍🏿 開会'
  const { s, svc } = fileSetup([body])
  const row = s.db.query('SELECT ord, json FROM messages').get() as { ord: number; json: string }
  for (let i = 0; i < 5; i++) indexerFor(s)?.upsert(row.ord, JSON.parse(row.json), false)
  for (const w of ['開会', '予定', '👍🏿']) {
    const [hit] = (await svc.query(q(w))).hits
    expect([hit?.snippet, hit?.match_in]).toEqual([body, 'attachment_text'])
  }
})

test('a page of large files is searched to the end of each, inside the time budget', async () => {
  const zh = '我们明天下午三点讨论，'.repeat(6000) // about 200 KB, the most the index reads of a file
  const en = '✅ the quick brown fox jumps over the lazy dog\n'.repeat(4000)
  const { svc } = fileSetup([
    ...Array.from({ length: 25 }, (_, i) => `${zh}开会${i}`),
    ...Array.from({ length: 25 }, () => `${en}zebrafish`),
  ])
  for (const [w, n] of [
    ['开会', 25],
    ['我', 25],
    ['✅', 25],
    ['zebrafish', 25],
  ] as const) {
    const r = await svc.query(q(w)) // "took too long" when a page costs more than the budget
    expect([w, r.hits.length, r.hits.every((h) => h.marks.length > 0)]).toEqual([w, n, true])
  }
})

test('any mix of signs, Chinese and emoji is a valid query', async () => {
  const { svc } = setup('开会 meet 👍')
  const bits = ['开会', '会', 'a', 'NOT', 'OR', '"', '"', '-', ' ', ' ', '(', ')', '*', '%', '\\', '👍', '🇯🇵', '\u2014']
  bits.push('\u200b', '\ufe0f', '\u200d', '\u{f02a2}', '\ue002', ':', '\ud83d')
  let seed = 0x2f6b
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return Math.floor((seed / 0x7fffffff) * n) % n
  }
  for (let i = 0; i < 3000; i++) {
    const typed = Array.from({ length: 1 + rnd(14) }, () => bits[rnd(bits.length)]).join('')
    const from = i % 2 ? 'any' : 'owner'
    await svc.query(q(typed, { filters: { ...F0, from } })).catch((e) => {
      throw new Error(`${JSON.stringify(typed)}: ${e}`)
    })
  }
})
