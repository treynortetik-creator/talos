// WP-V2 acceptance, bridge part (docs/V2-FEATURES.md V3.4): the FTS5 index in history.sqlite behind the signed
// `search.query`, its isolation from message writes, ranking, filters, query safety, context paging, the probe, signatures.
// Real stores and a real bridge with FakeRelay/FakeApp; 5,000 generated messages for the volume cases.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type FrameOf, type MessageT, newId, newUlid, parseFrame, sha256Hex } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { type HistoryStore, openHistory } from '../src/history-store.ts'
import { createSearchService } from '../src/search/install.ts'
import { ReadError } from '../src/v2-seams.ts'
import { type Harness, sleep, startHarness, tempHome } from './helpers.ts'

let h: Harness | undefined
const stores: HistoryStore[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const s of stores.splice(0)) {
    try {
      s.close()
    } catch {}
  }
})

const DAY = 24 * 3600_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const mediaId = (n: number) => `md_${String(n).padStart(26, '0')}`
const msg = (over: Partial<MessageT> = {}): MessageT => ({
  id: newId('m'),
  thread_id: 'general',
  author: 'owner',
  kind: 'text',
  text: 'hello',
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: new Date().toISOString(),
  ...over,
})
const att = (name: string, over: Record<string, unknown> = {}) => ({
  media_id: newId('md'),
  kind: 'file' as const,
  role: 'attachment' as const,
  mime: 'text/markdown',
  name,
  size: 10,
  sha256: 'a'.repeat(64),
  ...over,
})
const open = () => {
  const s = openHistory(join(tempHome(), 'h.sqlite'))
  stores.push(s)
  return s
}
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
const ids = (r: { hits: Array<{ message_id: string }> }) => r.hits.map((x) => x.message_id)

// ---- isolation -------------------------------------------------------------------------------------------------

// ---- mixed versions (#1528 review R1-1): an older build next to this one shares history.sqlite -----------------------

describe('isolation: a message write never fails because of search', () => {
  test('msg_fts_v2 dropped behind our back, then a write: the message is stored, search_dirty_v2=1, reconcile rebuilds', async () => {
    const s = open()
    const svc = createSearchService(s)
    const a = msg({ text: 'alpha release' })
    s.addMessage(a)
    s.db.exec('DROP TABLE msg_fts_v2')
    const b = msg({ text: 'beta release' })
    expect(() => s.addMessage(b)).not.toThrow()
    expect(s.page({ thread_id: 'general', limit: 10 }).messages.map((m) => m.id)).toEqual([a.id, b.id])
    expect(s.kvGet('search_dirty_v2')).toBe('1')
    expect((await svc.query(q('release')).catch((e: ReadError) => e)) instanceof ReadError).toBe(true) // table gone
    while (svc.tick());
    expect(s.kvGet('search_dirty_v2')).toBeUndefined()
    expect(ids(await svc.query(q('release')))).toEqual(expect.arrayContaining([a.id, b.id]))
  })

  test('a crash between commit and index: reconcile indexes the message by the high-water mark', async () => {
    const s = open()
    const svc = createSearchService(s)
    const lost = msg({ text: 'committed but never indexed' })
    s.db
      .query('INSERT INTO messages (id, thread_id, seq, created_at, author, json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(lost.id, lost.thread_id, null, lost.created_at, lost.author, JSON.stringify(lost)) // no listener ran
    const next = msg({ text: 'indexed normally afterwards' })
    s.addMessage(next)
    expect(ids(await svc.query(q('committed')))).toEqual([])
    while (svc.tick());
    expect(ids(await svc.query(q('committed')))).toEqual([lost.id])
    expect(ids(await svc.query(q('afterwards')))).toEqual([next.id])
  })

  test('prune removes the pruned rows from the index', async () => {
    const s = open()
    const svc = createSearchService(s)
    const old = msg({ text: 'ancient pineapple', created_at: ago(100 * DAY) })
    const fresh = msg({ text: 'fresh pineapple' })
    s.addMessage(old)
    s.addMessage(fresh)
    s.pruneOld(Date.now())
    expect(ids(await svc.query(q('pineapple')))).toEqual([fresh.id])
  })
})

// ---- ranking, matching, filters, safety --------------------------------------------------------------------------

describe('ranking and match_in', () => {
  test('equal relevance: the newer hit first (relevance and newest)', async () => {
    const s = open()
    const svc = createSearchService(s)
    const old = msg({ text: 'quarterly roadmap', created_at: ago(40 * DAY) })
    const fresh = msg({ text: 'quarterly roadmap', created_at: ago(1 * DAY) })
    s.addMessage(old)
    s.addMessage(fresh)
    expect(ids(await svc.query(q('roadmap')))).toEqual([fresh.id, old.id])
    expect(ids(await svc.query(q('roadmap', { sort: 'newest' })))).toEqual([fresh.id, old.id])
  })

  test('match_in: transcript for a voice note, attachment_name for a file name, text otherwise, card for an event row', async () => {
    const s = open()
    const svc = createSearchService(s)
    const voice = msg({
      kind: 'voice_note',
      text: '',
      attachments: [att('note.m4a', { kind: 'voice_note', mime: 'audio/mp4' })],
      transcript: { text: 'remind me about the garden party', engine: 't', status: 'done' },
    })
    const file = msg({ kind: 'file', text: '', attachments: [att('garden-plan.md')] })
    const plain = msg({ text: 'the garden needs water' })
    const ev = msg({ author: 'hook', kind: 'event', via: 'hook', text: 'Garden sensor offline' })
    for (const m of [voice, file, plain, ev]) s.addMessage(m)
    const r = await svc.query(q('garden', { sort: 'newest' }))
    const by = Object.fromEntries(r.hits.map((x) => [x.message_id, x.match_in]))
    expect(by[voice.id]).toBe('transcript')
    expect(by[file.id]).toBe('attachment_name')
    expect(by[plain.id]).toBe('text')
    expect(by[ev.id]).toBe('card')
    const fileHit = r.hits.find((x) => x.message_id === file.id)
    expect(fileHit?.attachment?.name).toBe('garden-plan.md')
  })
})

describe('filters and query safety', () => {
  test('thread, author and date filters', async () => {
    const s = open()
    const svc = createSearchService(s)
    const a = msg({ thread_id: 'general', text: 'cedar fence', created_at: ago(10 * DAY) })
    const b = msg({ thread_id: 'projects', author: 'agent', text: 'cedar fence', created_at: ago(2 * DAY) })
    const c = msg({ thread_id: 'projects', author: 'system', text: 'cedar fence', created_at: ago(1 * DAY) })
    for (const m of [a, b, c]) s.addMessage(m)
    const f = (over: Record<string, unknown>) => svc.query(q('cedar', { filters: { ...F0, ...over } })).then(ids)
    expect(await f({ thread_ids: ['projects'] })).toHaveLength(2)
    expect(await f({ from: 'owner' })).toEqual([a.id])
    expect((await f({ from: 'agent' })).sort()).toEqual([b.id, c.id].sort())
    expect((await f({ after: ago(3 * DAY) })).sort()).toEqual([b.id, c.id].sort())
    expect(await f({ before: ago(5 * DAY) })).toEqual([a.id])
  })

  test('a quote, NEAR( or a lone -x is literal or dropped, never a syntax error', async () => {
    const s = open()
    const svc = createSearchService(s)
    s.addMessage(msg({ text: 'say "hello" to NEAR( the door and -x marks' }))
    for (const text of [
      '"',
      'NEAR(',
      '-x',
      'a AND OR NOT',
      '"unclosed',
      'col:val',
      '*',
      '^x',
      'x"y',
      '()',
      '{a b}',
      '\u0000x',
      'x'.repeat(200),
    ])
      await expect(svc.query(q(text))).resolves.toBeDefined()
    expect((await svc.query(q('-x'))).hits).toEqual([]) // a NOT-only query is dropped, not an FTS5 error
    expect((await svc.query(q('door -zebra'))).hits).toHaveLength(1)
    expect((await svc.query(q('door -hello'))).hits).toHaveLength(0)
  })
})

describe('context paging by ord', () => {
  test('around_id, before_id and after_id page correctly and stay in the thread', async () => {
    const s = open()
    const svc = createSearchService(s)
    const list: MessageT[] = []
    for (let i = 0; i < 100; i++) {
      s.addMessage(msg({ thread_id: 'other', text: `noise ${i}` })) // interleaved: paging is by thread
      const m = msg({ text: `m${i}` })
      list.push(m)
      s.addMessage(m)
    }
    const hist = (extra: Record<string, unknown>) =>
      svc.history?.({ type: 'history.request', request_id: 'r', thread_id: 'general', limit: 50, ...extra } as never)
    const around = hist({ around_id: list[50]?.id })
    expect(around?.messages.map((m) => m.text)).toEqual(list.slice(25, 76).map((m) => m.text))
    expect(around?.hasMore).toBe(true)
    expect(around?.hasNewer).toBe(true)
    const older = hist({ before_id: around?.messages[0]?.id })
    expect(older?.messages.map((m) => m.text)).toEqual(list.slice(0, 25).map((m) => m.text))
    expect(older?.hasMore).toBe(false)
    const newer = hist({ after_id: around?.messages.at(-1)?.id, limit: 100 })
    expect(newer?.messages.map((m) => m.text)).toEqual(list.slice(76).map((m) => m.text))
    expect(newer?.hasNewer).toBe(false)
    expect(hist({ around_id: newId('m') })?.messages).toEqual([])
    const first = hist({ around_id: list[0]?.id })
    expect(first?.messages[0]?.text).toBe('m0')
    expect(first?.hasMore).toBe(false)
  })
})

// ---- the probe, the CLI, and the real bridge ------------------------------------------------------------------------

describe('probe and features', () => {
  test('a real bridge advertises search/1 and answers a signed query from its own history', async () => {
    h = await startHarness()
    const hello = await h.relay.expectFrame('hello', (f) => f.role === 'bridge', { direction: 'from_bridge' })
    expect((hello.client as { features?: string[] }).features).toContain('search/1')
    const m = msg({ text: 'the launch checklist' })
    h.bridge.ctx.store.addMessage(m)
    const f = await h.app.sign(q('launch'))
    h.app.send(f)
    const res = await h.app.expectFrame('search.results', (x) => x.request_id === f.request_id, {
      answerTo: f,
      direction: 'in',
    })
    expect(res.hits.map((x) => x.message_id)).toEqual([m.id])
    expect(parseFrame(res).ok).toBe(true)
  })

  test('a bad signature is sig_invalid and returns no results', async () => {
    h = await startHarness()
    h.bridge.ctx.store.addMessage(msg({ text: 'secret launch plan' }))
    const f = { ...q('launch'), device_id: h.app.device.deviceId, osig: 'A'.repeat(86) }
    h.relay.sendToBridge(f as never, { durable: false })
    await sleep(200)
    const err = h.relay.frames.find(
      (r) => r.direction === 'from_bridge' && r.raw.type === 'error' && r.raw.ref === f.id,
    )
    expect(err?.raw.code).toBe('sig_invalid')
    expect(h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'search.results')).toHaveLength(
      0,
    )
  })

  test('context paging through the relay: history.request around_id', async () => {
    h = await startHarness()
    const list: MessageT[] = []
    for (let i = 0; i < 6; i++) {
      const m = msg({ text: `c${i}` })
      list.push(m)
      h.bridge.ctx.store.addMessage(m)
    }
    const rid = newUlid()
    await h.app.sendHistoryRequest('general', { request_id: rid, around_id: list[3]?.id, limit: 4 })
    const page = await h.relay.expectFrame('history.page', (x) => x.request_id === rid, {
      answerTo: rid,
      direction: 'from_bridge',
    })
    expect(page.messages.map((m) => m.text)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5'])
    expect(page.anchor_id).toBe(list[3]?.id)
    expect(page.has_newer).toBe(false)
    expect(page.has_more).toBe(true)
  })
})

describe('file contents (P1)', () => {
  test('removing a queued attachment prevents its contents from being indexed (#605)', async () => {
    const { s, svc, put } = setup()
    for (let i = 1; i <= 20; i++) s.addMessage(msg({ attachments: [put(i, 'other.md', 'background')] }))
    const m = msg({ text: 'caption', attachments: [put(21, 'notes.md', 'winterberry')] })
    s.addMessage(m)
    expect(svc.tickFiles()).toBe(true)
    expect(ids(await svc.query(q('winterberry')))).toEqual([])
    s.addMessage({ ...m, attachments: [] })
    svc.tickFiles()
    expect(ids(await svc.query(q('winterberry')))).toEqual([])
  })
  test('removing an attachment after its contents were indexed takes them out of search (#605)', async () => {
    const { s, svc, put } = setup()
    const m = msg({ text: 'caption', attachments: [put(1, 'notes.md', 'winterberry')] })
    s.addMessage(m)
    while (svc.tickFiles()) {}
    expect(ids(await svc.query(q('winterberry')))).toEqual([m.id])
    s.addMessage({ ...m, attachments: [] })
    while (svc.tickFiles()) {}
    expect(ids(await svc.query(q('winterberry')))).toEqual([])
  })
  const setup = () => {
    const home = tempHome()
    const media = join(home, 'media')
    mkdirSync(media, { recursive: true })
    const s = openHistory(join(home, 'h.sqlite'))
    stores.push(s)
    const svc = createSearchService(s, { mediaDir: media, budgetMs: 30_000 })
    const put = (n: number, name: string, body: string | Buffer, over: Record<string, unknown> = {}) => {
      const path = join(media, `${mediaId(n)}${name.slice(name.lastIndexOf('.'))}`)
      writeFileSync(path, body)
      writeFileSync(join(media, `${mediaId(n)}.json`), JSON.stringify({ path }))
      return att(name, { media_id: mediaId(n), size: Buffer.byteLength(body), sha256: sha256Hex(body), ...over })
    }
    return { home, media, s, svc, put }
  }

  test('a text file is findable by its contents, as attachment_text', async () => {
    const { s, svc, put } = setup()
    const m = msg({
      kind: 'file',
      text: '',
      attachments: [put(1, 'notes.md', '# Plan\nthe marmalade schedule is final')],
    })
    s.addMessage(m)
    expect(ids(await svc.query(q('marmalade')))).toEqual([])
    while (svc.tickFiles());
    const r = await svc.query(q('marmalade'))
    expect(ids(r)).toEqual([m.id])
    expect(r.hits[0]?.match_in).toBe('attachment_text')
    // a later message update keeps the file text in the index
    s.addMessage({ ...m, text: 'edited caption' })
    expect(ids(await svc.query(q('marmalade')))).toEqual([m.id])
  })

  test('only the first 200 KB, only small text files, never binary, never outside the media folder', async () => {
    const { home, s, svc, put } = setup()
    const big = `${'filler '.repeat(40_000)}lategroup`
    const outside = join(home, 'elsewhere.txt')
    writeFileSync(outside, 'outsideword lives here')
    const outsideRef = att('elsewhere.txt', {
      media_id: mediaId(5),
      size: 22,
      sha256: sha256Hex('outsideword lives here'),
      mime: 'text/plain',
    })
    writeFileSync(join(home, 'media', `${mediaId(5)}.json`), JSON.stringify({ path: outside }))
    const link = join(home, 'media', 'link.txt')
    symlinkSync(outside, link)
    writeFileSync(join(home, 'media', `${mediaId(6)}.json`), JSON.stringify({ path: link }))
    const linkRef = att('link.txt', {
      media_id: mediaId(6),
      size: 22,
      sha256: sha256Hex('outsideword lives here'),
      mime: 'text/plain',
    })
    const m = msg({
      kind: 'file',
      text: '',
      attachments: [
        put(2, 'big.txt', big.slice(0, 900_000), { mime: 'text/plain' }),
        put(3, 'bin.txt', Buffer.concat([Buffer.from('binaryword'), Buffer.from([0, 1, 2])]), { mime: 'text/plain' }),
        put(4, 'huge.log', 'hugeword', { mime: 'text/plain', size: 2 * 1024 * 1024 }),
        outsideRef,
        linkRef,
      ],
    })
    s.addMessage(m)
    while (svc.tickFiles());
    expect(ids(await svc.query(q('filler')))).toEqual([m.id])
    expect(ids(await svc.query(q('lategroup')))).toEqual([]) // past the first 200 KB
    expect(ids(await svc.query(q('binaryword')))).toEqual([])
    expect(ids(await svc.query(q('hugeword')))).toEqual([])
    expect(ids(await svc.query(q('outsideword')))).toEqual([]) // outside the media folder, even via a symlink
  })
})

test('a second restart after search table loss recovers message and file contents', async () => {
  const dir = tempHome()
  const path = join(dir, 'history.sqlite')
  const first = openHistory(path)
  const attachment = att('notes.md', { size: 5, sha256: sha256Hex('waltz') })
  const file = join(dir, attachment.name)
  writeFileSync(file, 'waltz')
  writeFileSync(join(dir, attachment.media_id + '.json'), JSON.stringify({ path: file }))
  const m = msg({ text: 'saxophone', attachments: [attachment] })
  first.addMessage(m)
  const original = createSearchService(first, { mediaDir: dir })
  original.tickFiles()
  expect(ids(await original.query(q('waltz')))).toEqual([m.id])
  first.db.exec('DROP TABLE msg_fts_v2')
  first.close()
  openHistory(path).close() // restart before the first reconcile tick
  const reopened = openHistory(path)
  stores.push(reopened)
  const svc = createSearchService(reopened, { mediaDir: dir, now: () => Date.UTC(2026, 0, 7, 12) })
  svc.tick()
  svc.tickFiles()
  expect(ids(await svc.query(q('saxophone')))).toEqual([m.id])
  expect(ids(await svc.query(q('waltz')))).toEqual([m.id])
})

test('a signed share keeps the owner note searchable separately from the page', async () => {
  h = await startHarness()
  const sent = await h.app.sendMessage('general', 'Practice tonight', {
    share_content: { title: 'Saxophone', text: 'Jazz scales', url: 'https://example.com/lessons' },
  })
  await h.waitNotes(1)
  const svc = createSearchService(h.bridge.ctx.store)
  const owner = { filters: { ...F0, from: 'owner' }, sort: 'newest' }
  for (const term of ['saxophone', 'scales', 'lessons', 'practice saxophone']) {
    const all = await svc.query(q(term))
    expect(ids(all)).toEqual([sent.client_msg_id])
    expect(all.hits[0]?.match_in).toBe('text')
    const filtered = await svc.query(q(term, owner))
    expect(filtered.hits).toEqual([])
    expect(filtered.total_estimate).toBe(0)
  }
  const note = await svc.query(q('practice -saxophone', owner))
  expect(ids(note)).toEqual([sent.client_msg_id])
  expect(note.hits[0]?.snippet).toBe('Practice tonight')
  expect(note.hits[0]?.marks).toEqual([[0, 8]])
})

describe('shared page attachments stay out of owner-only search (#1527)', () => {
  const setup = () => {
    const home = tempHome()
    const media = join(home, 'media')
    mkdirSync(media, { recursive: true })
    const s = openHistory(join(home, 'h.sqlite'))
    stores.push(s)
    const svc = createSearchService(s, { mediaDir: media, budgetMs: 30_000 })
    const put = (n: number, name: string, body: string) => {
      const path = join(media, `${mediaId(n)}.md`)
      writeFileSync(path, body)
      writeFileSync(join(media, `${mediaId(n)}.json`), JSON.stringify({ path }))
      return att(name, { media_id: mediaId(n), size: Buffer.byteLength(body), sha256: sha256Hex(body) })
    }
    const shared = msg({
      text: '',
      share_content: { title: 'Reading list' },
      attachments: [put(1, 'saxophone-article.md', 'altissimo fingering charts')],
    })
    const plain = msg({ text: 'my own file', attachments: [put(2, 'clarinet-notes.md', 'chalumeau register tips')] })
    const signed = msg({
      text: 'Practice tonight',
      share_content: { title: 'Lessons' },
      attachments: [put(3, 'oboe-reeds.md', 'cane scraping')],
    })
    for (const m of [shared, plain, signed]) s.addMessage(m)
    svc.tickFiles()
    return { s, svc, shared, plain, signed }
  }
  const owner = { filters: { ...F0, from: 'owner' } }
  const check = async (svc: ReturnType<typeof createSearchService>, m: ReturnType<typeof setup>) => {
    // (a) the shared file's name, (b) its contents
    for (const term of ['saxophone', 'altissimo', 'oboe', 'scraping']) {
      expect(ids(await svc.query(q(term, owner)))).toEqual([])
    }
    expect(ids(await svc.query(q('saxophone')))).toEqual([m.shared.id])
    expect(ids(await svc.query(q('altissimo')))).toEqual([m.shared.id])
    expect(ids(await svc.query(q('oboe')))).toEqual([m.signed.id])
    expect(ids(await svc.query(q('scraping')))).toEqual([m.signed.id])
    // (c) a plain owner message with a file keeps matching
    expect(ids(await svc.query(q('clarinet', owner)))).toEqual([m.plain.id])
    expect(ids(await svc.query(q('chalumeau', owner)))).toEqual([m.plain.id])
    // (d) the signed note stays findable
    expect(ids(await svc.query(q('practice', owner)))).toEqual([m.signed.id])
  }

  test('shared file names and contents match only under any; plain owner files and notes still match', async () => {
    const m = setup()
    await check(m.svc, m)
  })
})
