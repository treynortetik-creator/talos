// WP-V2 acceptance, bridge part (docs/V2-FEATURES.md V3.4): the FTS5 index in history.sqlite behind the signed
// `search.query`, its isolation from message writes, ranking, filters, query safety, context paging, the probe, signatures.
// Real stores and a real bridge with FakeRelay/FakeApp; 5,000 generated messages for the volume cases.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type FrameOf, type MessageT, newId, newUlid, parseFrame, sha256Hex } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { HistoryStore, openHistory } from '../src/history-store.ts'
import { SENTINEL_CLOSE, SENTINEL_OPEN } from '../src/search/columns.ts'
import { createSearchService, indexerFor } from '../src/search/install.ts'
import { windowOf } from '../src/search/query.ts'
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

/** What a build from before #1528 leaves behind: its own msg_fts and its own marks (search_hwm, search_dirty, ...). */
function oldWriterIndexes(s: HistoryStore, m: MessageT): number {
  s.db
    .query('INSERT INTO messages (id, thread_id, seq, created_at, author, json) VALUES (?, ?, ?, ?, ?, ?)')
    .run(m.id, m.thread_id, null, m.created_at, m.author, JSON.stringify(m))
  const ord = (s.db.query('SELECT ord FROM messages WHERE id = ?').get(m.id) as { ord: number }).ord
  s.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(
    text, share, transcript, names, files, card, share_names, share_files, tokenize = 'unicode61 remove_diacritics 2')`)
  s.db.query('INSERT INTO msg_fts (rowid, text) VALUES (?, ?)').run(ord, m.text ?? '')
  s.kvSet('search_hwm', String(ord)) // the old build advances ITS mark
  return ord
}

describe('mixed versions: an older writer on the same history.sqlite', () => {
  test('a message an older build indexed into msg_fts is still found through msg_fts_v2', async () => {
    const s = open()
    const svc = createSearchService(s)
    s.addMessage(msg({ text: 'before the old writer' }))
    while (svc.tick());
    const m = msg({ text: 'zebrafish from the older build' })
    oldWriterIndexes(s, m)
    while (svc.tick());
    expect(ids(await svc.query(q('zebrafish')))).toEqual([m.id])
  })

  test('an older build that marks or deletes fts_files rows and advances search_files_hwm cannot hide file text from v2', async () => {
    const home = tempHome()
    const media = join(home, 'media')
    mkdirSync(media, { recursive: true })
    const s = openHistory(join(home, 'h.sqlite'))
    stores.push(s)
    const svc = createSearchService(s, { mediaDir: media })
    const file = join(media, `${mediaId(1)}.md`)
    writeFileSync(file, 'marmalade schedule')
    writeFileSync(join(media, `${mediaId(1)}.json`), JSON.stringify({ path: file }))
    const m = msg({
      kind: 'file',
      text: '',
      attachments: [att('plan.md', { media_id: mediaId(1), size: 18, sha256: sha256Hex('marmalade schedule') })],
    })
    s.addMessage(m)
    // The older build owns these: its own list of files, its own marks. It reads the file into ITS table and marks it done,
    // advances its mark past everything, and clears rows.
    s.db.exec(`CREATE TABLE IF NOT EXISTS fts_files (media_id TEXT NOT NULL, ord INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY (ord, media_id));
      INSERT OR REPLACE INTO fts_files SELECT media_id, ord, 'done' FROM fts_files_v2;
      DELETE FROM fts_files WHERE ord < 0`)
    s.kvSet('search_files_hwm', '999')
    s.db.exec("UPDATE fts_files SET state = 'skipped'")
    s.db.exec('DELETE FROM fts_files')
    while (svc.tickFiles());
    expect(ids(await svc.query(q('marmalade')))).toEqual([m.id])
    // and what v2 keeps is untouched by that
    expect(s.db.query('SELECT state FROM fts_files_v2').values()).toEqual([['done']])
  })

  test('a persistent older writer does not make this build rebuild on every tick', async () => {
    const s = open()
    const svc = createSearchService(s)
    s.addMessage(msg({ text: 'steady state' }))
    while (svc.tick());
    for (let i = 0; i < 4; i++) {
      oldWriterIndexes(s, msg({ text: `old write ${i}` })) // it recreates msg_fts and moves its marks each time
      s.kvSet('search_dirty', '1') // and its own failure marker
      while (svc.tick());
      expect(s.kvGet('search_dirty_v2')).toBeUndefined()
    }
    const rebuilt = s.db.query('SELECT COUNT(*) AS n FROM msg_fts_v2').get() as { n: number }
    expect(rebuilt.n).toBe(5)
    expect(ids(await svc.query(q('old')))).toHaveLength(4)
  })
})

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

  test('a headless process opening the store with no FTS table creates it; one that fails goes quietly dirty', () => {
    const path = join(tempHome(), 'h.sqlite')
    const live = openHistory(path)
    stores.push(live)
    live.db.exec('DROP TABLE msg_fts_v2')
    const headless = openHistory(path) // second opener: installSearchIndex recreates the table
    stores.push(headless)
    const m = msg({ text: 'written by a headless process' })
    expect(() => headless.addMessage(m)).not.toThrow()
    expect(headless.db.query("SELECT 1 FROM sqlite_master WHERE name='msg_fts_v2'").get()).not.toBeNull()
    expect(headless.db.query('SELECT rowid FROM msg_fts_v2 WHERE msg_fts_v2 MATCH ?').all('"headless"')).toHaveLength(1)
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

  test('HISTORY_DAYS=0 keeps old text searchable forever', async () => {
    const s = open()
    const svc = createSearchService(s)
    const old = msg({ text: 'year old walnut', created_at: ago(400 * DAY) })
    s.addMessage(old)
    s.pruneOld(Date.now(), { historyDays: 0 })
    expect(ids(await svc.query(q('walnut')))).toEqual([old.id])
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

  test('the same word in an old and a new message: the new one first', async () => {
    const s = open()
    const svc = createSearchService(s)
    const old = msg({ text: 'we should talk about the budget today', created_at: ago(120 * DAY) })
    const fresh = msg({ text: 'we should talk about the budget today', created_at: ago(2 * DAY) })
    s.addMessage(old)
    s.addMessage(fresh)
    expect(ids(await svc.query(q('budget')))[0]).toBe(fresh.id)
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

  test('marks are offsets into the plain snippet; a sentinel typed into the source cannot forge one', async () => {
    const s = open()
    const svc = createSearchService(s)
    const long = `${'lorem ipsum '.repeat(40)}the Release notes are ready ${'dolor sit '.repeat(40)}`
    const a = msg({ text: long })
    const b = msg({ text: 'forged release mark' })
    s.addMessage(a)
    s.addMessage(b)
    const r = await svc.query(q('release'))
    expect(r.hits).toHaveLength(2)
    for (const hit of r.hits) {
      expect(hit.snippet.length).toBeLessThanOrEqual(320)
      expect(hit.snippet).not.toMatch(/[]/)
      expect(hit.marks.length).toBeGreaterThan(0)
      for (const [x, y] of hit.marks) expect(hit.snippet.slice(x, y).toLowerCase()).toBe('release')
    }
  })

  test('a transcript that arrives later is searchable', async () => {
    const s = open()
    const svc = createSearchService(s)
    const v = msg({ kind: 'voice_note', text: '', attachments: [att('v.m4a', { kind: 'voice_note' })] })
    s.addMessage(v)
    expect(ids(await svc.query(q('thermostat')))).toEqual([])
    s.updateTranscript(v.id, { text: 'turn the thermostat down', engine: 't', status: 'done' })
    const r = await svc.query(q('thermostat'))
    expect(ids(r)).toEqual([v.id])
    expect(r.hits[0]?.match_in).toBe('transcript')
  })

  test('a share is findable', async () => {
    const s = open()
    const svc = createSearchService(s)
    const share = msg({
      thread_id: 'inbox',
      via: 'share',
      text: 'saved for later',
      share_content: { title: 'Sourdough starter guide', url: 'https://example.com/bread' },
    })
    s.addMessage(share)
    expect(ids(await svc.query(q('sourdough')))).toEqual([share.id])
    expect(ids(await svc.query(q('sourdough', { filters: { ...F0, from: 'owner' } })))).toEqual([]) // shares: only under any
  })
})

describe('filters and query safety', () => {
  test('has_file excludes a message whose only attachment is a voice reply (or a voice note)', async () => {
    const s = open()
    const svc = createSearchService(s)
    const spoken = msg({
      author: 'agent',
      text: 'tomato soup recipe',
      attachments: [att('reply.mp3', { role: 'voice_reply', kind: 'audio' })],
    })
    const real = msg({
      text: 'tomato soup photo',
      attachments: [att('soup.png', { kind: 'image', mime: 'image/png' })],
    })
    const note = msg({ kind: 'voice_note', text: 'tomato note', attachments: [att('n.m4a', { kind: 'voice_note' })] })
    for (const m of [spoken, real, note]) s.addMessage(m)
    const withFile = await svc.query(q('tomato', { filters: { ...F0, has_file: true } }))
    expect(ids(withFile)).toEqual([real.id])
    const none = await svc.query(q('tomato', { filters: { ...F0, has_file: false } }))
    expect(ids(none).sort()).toEqual([spoken.id, note.id].sort())
  })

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

  test('a cursor from another query is bad_query', async () => {
    const s = open()
    const svc = createSearchService(s)
    for (let i = 0; i < 5; i++) s.addMessage(msg({ text: `pear ${i}` }))
    const first = await svc.query(q('pear', { limit: 2 }))
    expect(first.next_cursor).not.toBeNull()
    await expect(svc.query(q('apple', { limit: 2, cursor: first.next_cursor }))).rejects.toMatchObject({
      code: 'bad_query',
    })
  })
})

const QUERY_VS_SCAN = 30 // a query may cost this many LIKE scans of the table; see the volume test

describe('volume: 5,000 generated messages', () => {
  test('answers for a small multiple of a scan of the same table, pages relevance (cap 200) and newest', async () => {
    const s = open()
    const svc = createSearchService(s)
    const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel']
    const all: MessageT[] = []
    s.db.transaction(() => {
      for (let i = 0; i < 5000; i++) {
        const m = msg({
          thread_id: i % 3 === 0 ? 'projects' : 'general',
          text: `${words[i % 8]} ${words[(i * 7) % 8]} note number ${i} about the ${i % 50 === 0 ? 'launch' : 'weekly'} plan`,
          created_at: ago((5000 - i) * 3600_000),
        })
        all.push(m)
        s.addMessage(m)
      }
    })()
    // No millisecond limit. The figure is the CPU time of one query, and the limit is a ratio to a plain LIKE scan of the
    // same 5,000 rows taken in the same run (the dumbest answer there is), so a busy machine moves both together. A query
    // that does extra work per hit or per row, or ranks every match before it pages, costs hundreds of scans; a good one costs
    // under ten (about nine measured, since it ranks and builds the page) and 30 is the limit. The lowest of several runs is used, and a miss is measured once more.
    const cpuOf = async (fn: () => unknown) => {
      let best = Number.POSITIVE_INFINITY
      for (let i = 0; i < 5; i++) {
        const a = process.cpuUsage()
        await fn()
        const d = process.cpuUsage(a)
        best = Math.min(best, (d.user + d.system) / 1000)
      }
      return best
    }
    const scan = () =>
      s.db.query("SELECT count(*) FROM messages WHERE json LIKE '%launch%' AND json LIKE '%plan%'").get()
    const ratio = async () => {
      const ref = Math.max(await cpuOf(scan), 0.05)
      const mine = await cpuOf(() => svc.query(q('launch plan', { limit: 50 })))
      return { ok: mine <= ref * QUERY_VS_SCAN, why: `query ${mine.toFixed(2)} ms, scan ${ref.toFixed(2)} ms` }
    }
    const first = await ratio()
    const verdict = first.ok ? first : await ratio()
    expect(verdict.ok, verdict.why).toBe(true)
    const r = await svc.query(q('launch plan', { limit: 50 }))
    expect(r.hits).toHaveLength(50)
    expect(r.total_estimate).toBeLessThanOrEqual(1000)
    expect(r.total_estimate).toBe(100)
    expect(r.index).toBe('ready')
    // every page of a relevance search is a distinct slice of the same ranking
    const seen = new Set(ids(r))
    const p2 = await svc.query(q('launch plan', { limit: 50, cursor: r.next_cursor }))
    for (const id of ids(p2)) expect(seen.has(id)).toBe(false)
    expect(p2.next_cursor).toBeNull()
    // newest: keyset on ord, newest first
    const n1 = await svc.query(q('weekly', { sort: 'newest', limit: 50 }))
    expect(n1.hits[0]?.message_id).toBe(all[4999]?.id)
    const n2 = await svc.query(q('weekly', { sort: 'newest', limit: 50, cursor: n1.next_cursor }))
    expect(n2.hits[0]?.created_at < (n1.hits[49]?.created_at ?? '')).toBe(true)
    expect(n1.total_estimate).toBe(1000)
    // frames parse
    expect(parseFrame({ ...mkFrame('search.results'), request_id: newUlid(), ...r }).ok).toBe(true)
  })

  test('the 1.5 s budget answers search_unavailable', async () => {
    const s = open()
    const svc = createSearchService(s, { budgetMs: -1 })
    s.addMessage(msg({ text: 'slow thing' }))
    await expect(svc.query(q('slow'))).rejects.toMatchObject({ code: 'search_unavailable' })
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
  test('no FTS5 (a shim fails the probe): not available, search/1 is not advertised, history stays fully working', async () => {
    const s = new HistoryStore(join(tempHome(), 'h.sqlite'))
    stores.push(s)
    const svc = createSearchService(s, { probe: () => false })
    expect(svc.available).toBe(false)
    expect(indexerFor(s)).toBeNull()
    expect(() => s.addMessage(msg())).not.toThrow()
    const { bridgeFeatures } = await import('../src/handshake.ts')
    expect(bridgeFeatures({ search: svc })).not.toContain('search/1')
    await expect(svc.query(q('x'))).rejects.toMatchObject({ code: 'search_unavailable' })
  })

  test('a real bridge advertises search/1 and answers a signed query from its own history', async () => {
    h = await startHarness()
    const hello = await h.relay.expectFrame('hello', (f) => f.role === 'bridge', { direction: 'from_bridge' })
    expect((hello.client as { features?: string[] }).features).toContain('search/1')
    const m = msg({ text: 'the launch checklist' })
    h.bridge.ctx.store.addMessage(m)
    const f = await h.app.sign(q('launch'))
    h.app.send(f)
    const res = await h.app.expectFrame('search.results', (x) => x.request_id === f.request_id, { direction: 'in' })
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
    const page = await h.relay.expectFrame('history.page', (x) => x.request_id === rid, { direction: 'from_bridge' })
    expect(page.messages.map((m) => m.text)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5'])
    expect(page.anchor_id).toBe(list[3]?.id)
    expect(page.has_newer).toBe(false)
    expect(page.has_more).toBe(true)
  })
})

describe('talos-app search reindex', () => {
  test('rebuilds the whole index and says how many messages', async () => {
    const { runCli } = await import('../src/cli.ts')
    const home = tempHome()
    const s = openHistory(join(home, 'history.sqlite'))
    for (let i = 0; i < 12; i++) s.addMessage(msg({ text: `reindex me ${i}` }))
    s.db.exec('DELETE FROM msg_fts_v2') // a damaged index
    s.close()
    const lines: string[] = []
    const io = {
      out: (l: string) => lines.push(l),
      err: (l: string) => lines.push(l),
      prompt: async () => '',
      sleep: async () => {},
      now: () => Date.now(),
    }
    const code = await runCli(['search', 'reindex'], io, { TALOS_APP_HOME: home })
    expect(lines.join('\n')).not.toContain('talos-app')
    expect(code).toBe(0)
    expect(lines.join('\n')).toMatch(/12/)
    const again = openHistory(join(home, 'history.sqlite'))
    stores.push(again)
    expect(again.db.query('SELECT COUNT(*) AS n FROM msg_fts_v2').get()).toEqual({ n: 12 })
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

  test('a file changed after it was sent is skipped for good, not left pending, and its new text is never indexed', async () => {
    const { s, svc, put, media } = setup()
    const file = put(1, 'plan.txt', 'original words', { mime: 'text/plain' })
    writeFileSync(join(media, `${mediaId(1)}.txt`), 'swapped words') // same size, other bytes
    const m = msg({ attachments: [file] })
    s.addMessage(m)
    while (svc.tickFiles());
    expect(s.db.query('SELECT state FROM fts_files_v2').values()).toEqual([['skipped']])
    expect(ids(await svc.query(q('swapped')))).toEqual([])
  })

  test('search finds words in a UTF-16 text file with a byte-order mark', async () => {
    const { s, svc, put } = setup()
    const file = put(1, 'minutes.txt', Buffer.from('\uFEFForchard meeting', 'utf16le'), { mime: 'text/plain' })
    const m = msg({ attachments: [file] })
    s.addMessage(m)
    while (svc.tickFiles());
    expect(ids(await svc.query(q('minutes')))).toEqual([m.id])
    expect(ids(await svc.query(q('orchard')))).toEqual([m.id])
  })

  test('search reports indexing while a local text attachment is pending', async () => {
    const { s, svc, put } = setup()
    for (let i = 1; i <= 21; i++) {
      s.addMessage(msg({ attachments: [put(i, 'notes.txt', i === 21 ? 'orchard' : 'cedar')] }))
    }
    expect(svc.tickFiles()).toBe(true)
    const pending = await svc.query(q('orchard'))
    expect(ids(pending)).toEqual([])
    svc.tickFiles()
    expect(ids(await svc.query(q('orchard')))).toHaveLength(1)
    expect(pending.index).toBe('indexing')
  })

  test('an attachment added after file discovery is searchable by its contents', async () => {
    const { s, svc, put } = setup()
    const m = msg({ text: 'caption' })
    s.addMessage(m)
    svc.tickFiles()
    s.addMessage({ ...m, attachments: [put(1, 'notes.md', 'winterberry')] })
    indexerFor(s)?.reconcile(new Date(2026, 8, 1, 12))
    svc.tickFiles()
    expect(ids(await svc.query(q('notes')))).toEqual([m.id])
    expect(ids(await svc.query(q('winterberry')))).toEqual([m.id])
  })

  test('a quoted file-content phrase must occur within one file', async () => {
    const { s, svc, put } = setup()
    const split = msg({ attachments: [put(1, 'one.txt', 'red'), put(2, 'two.txt', 'panda')] })
    const exact = msg({ attachments: [put(3, 'both.txt', 'red panda')] })
    s.addMessage(split)
    s.addMessage(exact)
    svc.tickFiles()
    expect(ids(await svc.query(q('"red panda"')))).toEqual([exact.id])
  })

  test('adding a second file preserves the indexed contents of the first', async () => {
    const { s, svc, put } = setup()
    const first = put(1, 'first.md', 'marmalade')
    const m = msg({ attachments: [first] })
    s.addMessage(m)
    svc.tickFiles()
    const second = put(2, 'second.md', 'persimmon')
    s.addMessage({ ...m, attachments: [first, second] })
    expect(ids(await svc.query(q('marmalade')))).toEqual([m.id])
    svc.tickFiles()
    expect(ids(await svc.query(q('persimmon')))).toEqual([m.id])
    expect(ids(await svc.query(q('marmalade')))).toEqual([m.id])
  })

  test('removing a newly added attachment before the next tick cancels its read', async () => {
    const { s, svc, put } = setup()
    const m = msg({ text: 'caption' })
    s.addMessage(m)
    svc.tickFiles()
    s.addMessage({ ...m, attachments: [put(1, 'notes.md', 'persimmon')] })
    s.addMessage(m)
    svc.tickFiles()
    expect(ids(await svc.query(q('persimmon')))).toEqual([])
  })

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

  test('20 files per pass', async () => {
    const { s, svc, put } = setup()
    for (let i = 0; i < 45; i++)
      s.addMessage(
        msg({
          kind: 'file',
          text: '',
          attachments: [put(100 + i, `f${i}.txt`, `uniqueword${i}`, { mime: 'text/plain' })],
        }),
      )
    expect(svc.tickFiles()).toBe(true)
    const done = () =>
      (s.db.query("SELECT COUNT(*) AS n FROM fts_files_v2 WHERE state = 'done'").get() as { n: number }).n
    expect(done()).toBe(20)
    expect(svc.tickFiles()).toBe(true)
    expect(done()).toBe(40)
    expect(svc.tickFiles()).toBe(false)
    expect(done()).toBe(45)
  })

  test('a full reindex finds the file text again', async () => {
    const { s, svc, put } = setup()
    const m = msg({ kind: 'file', text: '', attachments: [put(7, 'again.md', 'persimmon harvest')] })
    s.addMessage(m)
    while (svc.tickFiles());
    await indexerFor(s)?.rebuildAll()
    expect(ids(await svc.query(q('persimmon')))).toEqual([])
    while (svc.tickFiles());
    expect(ids(await svc.query(q('persimmon')))).toEqual([m.id])
  })

  test('file discovery skips an unreadable attachment and indexes the next message', async () => {
    const { s, svc, put } = setup()
    const old = msg()
    s.addMessage(old)
    s.db
      .query('UPDATE messages SET json = ? WHERE id = ?')
      .run(JSON.stringify({ ...old, attachments: [{ role: 'attachment', name: 'old.txt' }] }), old.id)
    const good = msg({ attachments: [put(1, 'notes.md', 'winterberry')] })
    s.addMessage(good)
    // The live timer catches each failed tick and schedules another.
    for (let i = 0; i < 3; i++) {
      try {
        svc.tickFiles()
      } catch {}
    }
    expect(ids(await svc.query(q('notes')))).toEqual([good.id])
    expect(ids(await svc.query(q('winterberry')))).toEqual([good.id])
  })
})

describe('buildFtsQuery under bun:sqlite (the bridge runtime, not Node)', () => {
  test('random input, lone surrogates included, never errors in a real MATCH and never escapes its literals', async () => {
    const { buildFtsQuery } = await import('@talos-app/protocol')
    const s = open()
    s.addMessage(msg({ text: 'alpha bravo' }))
    const alphabet = [
      'a',
      ' ',
      '"',
      '-',
      '*',
      '(',
      ')',
      ':',
      '^',
      'NEAR',
      'OR',
      'NOT',
      '😀',
      '\ud800',
      '\udc00',
      'card:x',
    ]
    let seed = 7
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    for (let n = 0; n < 3000; n++) {
      let t = ''
      for (let k = 0, len = 1 + Math.floor(rnd() * 16); k < len; k++) t += alphabet[Math.floor(rnd() * alphabet.length)]
      const { match } = buildFtsQuery(t)
      if (match)
        expect(() => s.db.query('SELECT rowid FROM msg_fts_v2 WHERE msg_fts_v2 MATCH ?').all(match), t).not.toThrow()
    }
    // a cut at 200 never lands inside an emoji
    const cut = buildFtsQuery(`${'x'.repeat(199)}😀tail`)
    expect(cut.match).not.toMatch(/[\ud800-\udbff]"/)
  })
})

test('A text attachment stays absent from search after its download succeeds', async () => {
  let down = true
  h = await startHarness({
    bridge: {
      fetchFn: (url, init) =>
        down && url.includes('/bridge/media/')
          ? Promise.resolve(new Response('busy', { status: 503 }))
          : fetch(url, init),
    },
  })
  const upload = await fetch(h.relay.httpUrl + '/api/media', {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'x-talos-name': 'agenda.txt' },
    body: 'saxophone',
  })
  const ref = { ...(await upload.json()), role: 'attachment' }
  const sent = await h.app.sendMessage('general', 'see attached', { attachments: [ref] })
  await h.waitNotes(1)
  const svc = createSearchService(h.bridge.ctx.store, { mediaDir: join(h.home, 'media') })
  svc.tickFiles()
  down = false
  const retry = await h.bridge.callTool('retry_attachment', { media_id: ref.media_id })
  expect(retry.isError, retry.content[0]?.text).toBeFalsy()
  expect(retry.content[0]?.text).toContain('Downloaded')
  svc.tickFiles()
  expect(ids(await svc.query(q('saxophone')))).toEqual([sent.client_msg_id])
})

test('File-content search omits later messages that reference the same media', async () => {
  h = await startHarness()
  const upload = await fetch(h.relay.httpUrl + '/api/media', {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'x-talos-name': 'agenda.txt' },
    body: 'saxophone',
  })
  const ref = { ...(await upload.json()), role: 'attachment' }
  const first = await h.app.sendMessage('general', 'first copy', { attachments: [ref] })
  await h.waitNotes(1)
  const second = await h.app.sendMessage('general', 'second copy', { attachments: [ref] })
  await h.waitNotes(2)
  const svc = createSearchService(h.bridge.ctx.store, { mediaDir: join(h.home, 'media') })
  svc.tickFiles()
  expect(ids(await svc.query(q('second copy')))).toContain(second.client_msg_id)
  const found = ids(await svc.query(q('saxophone')))
  expect(found).toContain(first.client_msg_id)
  expect(found).toContain(second.client_msg_id)
})

test('File-name search labels the result with an attachment that did not match', async () => {
  const s = open()
  const svc = createSearchService(s)
  s.addMessage(msg({ attachments: [att('carpet.md'), att('pet.md')] }))
  const [hit] = (await svc.query(q('pet'))).hits
  expect(hit?.match_in).toBe('attachment_name')
  expect(hit?.marks.map(([a, b]) => hit.snippet.slice(a, b))).toEqual(['pet'])
  expect(hit?.attachment?.name).toBe('pet.md')
})

test('the Agent filter returns the same authors after switching to cached messages', async () => {
  const { searchCached } = await import('../../web/src/features/search/logic.ts')
  const s = open()
  const svc = createSearchService(s)
  const hook = msg({ author: 'hook', kind: 'event', via: 'hook', text: 'orchard' })
  const agent = msg({ author: 'agent', text: 'orchard' })
  for (const m of [hook, agent]) s.addMessage(m)
  const request = q('orchard', { filters: { ...F0, from: 'agent' } })
  expect(ids(await svc.query(request))).toEqual([agent.id])
  const cached = searchCached({ general: [hook, agent] }, request.q, request.filters, request.sort)
  expect(cached.map((hit) => hit.message_id)).toEqual([agent.id])
})

test('the file filter accepts a stored attachment with its default role', async () => {
  const { Message } = await import('@talos-app/protocol')
  const s = open()
  const svc = createSearchService(s)
  const m = msg({ text: 'orchard', attachments: [att('notes.md')] })
  s.addMessage(m)
  const { role, ...oldRef } = m.attachments[0]!
  const stored = { ...m, attachments: [oldRef] }
  expect(Message.parse(stored).attachments[0]?.role).toBe(role)
  s.db.query('UPDATE messages SET json = ? WHERE id = ?').run(JSON.stringify(stored), m.id)
  expect(ids(await svc.query(q('orchard')))).toEqual([m.id])
  expect(ids(await svc.query(q('orchard', { filters: { ...F0, has_file: true } })))).toEqual([m.id])
  expect(ids(await svc.query(q('orchard', { filters: { ...F0, has_file: false } })))).toEqual([])
})

test('a trailing emoji stays whole at the snippet limit', async () => {
  const s = open()
  s.addMessage(msg({ text: 'pear ' + 'a'.repeat(294) + '😀 tail' }))
  const [hit] = (await createSearchService(s).query(q('pear'))).hits
  expect(hit?.snippet).toBe('pear ' + 'a'.repeat(294) + '…')
  expect(hit?.marks).toEqual([[0, 4]])
})

const CLUSTERS = ['🇺🇸', '👨‍👩‍👧', '👍🏽']

test.each(CLUSTERS)('a multi-code-point character (%s) is never split at the end of a snippet', async (cluster) => {
  for (let k = 1; k < cluster.length; k++) {
    const s = open()
    // `cluster` straddles the 300-unit limit by k units
    s.addMessage(msg({ text: 'pear ' + 'a'.repeat(300 - 5 - k) + cluster + ' tail' }))
    const [hit] = (await createSearchService(s).query(q('pear'))).hits
    expect(hit?.snippet).toBe('pear ' + 'a'.repeat(300 - 5 - k) + '…')
    expect(hit?.marks).toEqual([[0, 4]])
  }
})

test.each(CLUSTERS)('a multi-code-point character (%s) is never split at the start of a snippet', async (cluster) => {
  for (let k = 1; k < cluster.length; k++) {
    const s = open()
    // the 60-unit lead-in begins k units into `cluster`
    const m = 59 + k - cluster.length
    s.addMessage(msg({ text: `${'a'.repeat(40)}${cluster}${'a'.repeat(m)}.pear tail` }))
    const [hit] = (await createSearchService(s).query(q('pear'))).hits
    expect(hit?.snippet.startsWith(`…${cluster}`)).toBe(true)
    const [x, y] = hit?.marks[0] ?? [0, 0]
    expect(hit?.snippet.slice(x, y)).toBe('pear')
  }
})

test('a snippet with many highlights never ends in a lone surrogate or half a character', () => {
  const marked = Array.from({ length: 98 }, () => `${SENTINEL_OPEN}go${SENTINEL_CLOSE}`).join(' ')
  for (const pad of [0, 1, 2, 3, 4, 5, 6, 7]) {
    const { snippet } = windowOf(`${marked} ${'x'.repeat(pad)}${'👍🏽🇺🇸👨‍👩‍👧'.repeat(10)}`)
    expect(/[\ud800-\udbff]$/.test(snippet.replace(/…$/, ''))).toBe(false)
  }
})

test('a window start inside a character that began over 32 units earlier keeps that character whole', () => {
  // a family joined by ZWJs, then a long run of combining marks on its last member: one character far wider than 32 units
  const wide = `👨‍👩‍👧${'\u0301'.repeat(80)}`
  const text = `${'a'.repeat(10)} ${wide}${'b'.repeat(12)}${SENTINEL_OPEN}pear${SENTINEL_CLOSE} tail`
  const { snippet, marks } = windowOf(text)
  expect(snippet.startsWith(`…${wide}`)).toBe(true)
  const [x, y] = marks[0] ?? [0, 0]
  expect(snippet.slice(x, y)).toBe('pear')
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

test('a failed recovery marker write leaves table recreation retryable', async () => {
  const path = join(tempHome(), 'history.sqlite')
  const first = openHistory(path)
  const m = msg({ text: 'saxophone' })
  first.addMessage(m)
  first.db.exec(`DROP TABLE msg_fts_v2;
    CREATE TRIGGER fail_marker BEFORE INSERT ON kv WHEN NEW.key = 'search_dirty_v2'
    BEGIN SELECT RAISE(ABORT, 'marker write failed'); END`)
  first.close()

  const interrupted = openHistory(path)
  expect(interrupted.getMessage(m.id)?.text).toBe('saxophone')
  const newer = msg({ text: 'piano' })
  interrupted.addMessage(newer)
  expect(interrupted.db.query("SELECT 1 FROM sqlite_master WHERE name = 'msg_fts_v2'").get()).toBeNull()
  interrupted.db.exec('DROP TRIGGER fail_marker')
  interrupted.close()

  const reopened = openHistory(path)
  stores.push(reopened)
  const svc = createSearchService(reopened)
  svc.tick()
  expect(ids(await svc.query(q('saxophone')))).toEqual([m.id])
  expect(ids(await svc.query(q('piano')))).toEqual([newer.id])
})

test('a queued search rebuild starts even if rewriting its marker would fail', async () => {
  const path = join(tempHome(), 'history.sqlite')
  const first = openHistory(path)
  stores.push(first)
  const m = msg({ text: 'saxophone' })
  first.addMessage(m)
  first.kvSet('search_dirty_v2', '1')
  first.db.exec(`DROP TABLE msg_fts_v2;
    CREATE TRIGGER fail_duplicate_marker BEFORE INSERT ON kv
    WHEN NEW.key = 'search_dirty_v2' AND NEW.value = '1'
    BEGIN SELECT RAISE(ABORT, 'marker write failed'); END`)

  const reopened = openHistory(path)
  stores.push(reopened)
  const svc = createSearchService(reopened, { now: () => Date.UTC(2026, 0, 7, 12) })
  expect(svc.available).toBe(true)
  svc.tick()
  const result = await svc.query(q('saxophone'))
  expect(result.index).toBe('ready')
  expect(ids(result)).toEqual([m.id])
})

test('losing the attachment index bookkeeping queues recovery without losing history writes', async () => {
  const dir = tempHome()
  const path = join(dir, 'history.sqlite')
  const first = openHistory(path)
  stores.push(first)
  const attachment = att('notes.md', { size: 5, sha256: sha256Hex('waltz') })
  const file = join(dir, attachment.name)
  writeFileSync(file, 'waltz')
  writeFileSync(join(dir, `${attachment.media_id}.json`), JSON.stringify({ path: file }))
  const m = msg({ text: 'saxophone', attachments: [attachment] })
  first.addMessage(m)
  const original = createSearchService(first, { mediaDir: dir })
  original.tickFiles()
  expect(ids(await original.query(q('waltz')))).toEqual([m.id])
  first.db.exec(`DROP TABLE fts_files_v2;
    CREATE TRIGGER fail_file_marker BEFORE INSERT ON kv WHEN NEW.key = 'search_dirty_v2'
    BEGIN SELECT RAISE(ABORT, 'marker write failed'); END`)

  const interrupted = openHistory(path)
  stores.push(interrupted)
  interrupted.addMessage({ ...m, attachments: [] })
  expect(interrupted.getMessage(m.id)?.attachments).toEqual([])
  expect(createSearchService(interrupted).available).toBe(false)
  expect(interrupted.db.query("SELECT 1 FROM sqlite_master WHERE name = 'fts_files_v2'").get()).toBeNull()
  interrupted.db.exec('DROP TRIGGER fail_file_marker')

  const reopened = openHistory(path)
  stores.push(reopened)
  const svc = createSearchService(reopened, { mediaDir: dir })
  svc.tick()
  svc.tickFiles()
  const result = await svc.query(q('waltz'))
  expect(result.index).toBe('ready')
  expect(ids(result)).toEqual([])
  expect(ids(await svc.query(q('saxophone')))).toEqual([m.id])
})

test.each(['"orchard meeting"', 'orchard -cancelled'])('cached search honors query syntax for %s', async (query) => {
  const { searchCached } = await import('../../web/src/features/search/logic.ts')
  const s = open()
  const keep = msg({ text: 'orchard meeting' })
  const skip = msg({ text: 'orchard planning meeting cancelled' })
  for (const m of [keep, skip]) s.addMessage(m)
  const request = q(query)
  expect(ids(await createSearchService(s).query(request))).toEqual([keep.id])
  expect(ids({ hits: searchCached({ general: [keep, skip] }, query, request.filters, request.sort) })).toEqual([
    keep.id,
  ])
})

test('Owner-only search excludes text from a shared web page', async () => {
  h = await startHarness()
  const sent = await h.app.sendMessage('general', '', {
    share_content: { title: 'saxophone', url: 'https://example.com/article' },
  })
  await h.waitNotes(1)
  const svc = createSearchService(h.bridge.ctx.store)
  expect(ids(await svc.query(q('saxophone')))).toContain(sent.client_msg_id)
  const filtered = await svc.query(q('saxophone', { filters: { ...F0, from: 'owner' } }))
  expect(ids(filtered)).not.toContain(sent.client_msg_id)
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

test('reopening a combined search index rebuilds separate note and page text from history', async () => {
  const path = join(tempHome(), 'history.sqlite')
  const first = openHistory(path)
  const m = msg({ text: 'Practice tonight', share_content: { title: 'Saxophone' } })
  first.addMessage(m)
  first.db.exec(`DROP TABLE msg_fts_v2;
    CREATE VIRTUAL TABLE msg_fts_v2 USING fts5(text, transcript, names, files, card);
    INSERT INTO msg_fts_v2(rowid, text) SELECT ord, 'Practice tonight Saxophone' FROM messages`)
  first.close()

  const reopened = openHistory(path)
  stores.push(reopened)
  const svc = createSearchService(reopened, { now: () => Date.UTC(2026, 0, 7, 12) })
  svc.tick()
  const owner = { filters: { ...F0, from: 'owner' } }
  expect(ids(await svc.query(q('saxophone', owner)))).toEqual([])
  expect(ids(await svc.query(q('practice', owner)))).toEqual([m.id])
  expect(ids(await svc.query(q('saxophone')))).toEqual([m.id])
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

  test('the same holds after a full reindex', async () => {
    const m = setup()
    await indexerFor(m.s)?.rebuildAll(async () => {})
    m.svc.tickFiles()
    await check(m.svc, m)
  })
})

test('reopening a #1519-era index (no share_files column) rebuilds so shared file names leave owner search', async () => {
  const path = join(tempHome(), 'history.sqlite')
  const first = openHistory(path)
  const m = msg({ text: '', share_content: { title: 'Reading' }, attachments: [att('saxophone-article.md')] })
  first.addMessage(m)
  first.db.exec(`DROP TABLE msg_fts_v2;
    CREATE VIRTUAL TABLE msg_fts USING fts5(text, share, transcript, names, files, card);
    INSERT INTO msg_fts(rowid, names) SELECT ord, 'saxophone-article.md' FROM messages`)
  first.close()

  const reopened = openHistory(path)
  stores.push(reopened)
  const svc = createSearchService(reopened, { now: () => Date.UTC(2026, 0, 7, 12) })
  svc.tick()
  expect(ids(await svc.query(q('saxophone', { filters: { ...F0, from: 'owner' } })))).toEqual([])
  expect(ids(await svc.query(q('saxophone')))).toEqual([m.id])
})

test('a delayed write callback indexes the latest committed transcript', async () => {
  const path = join(tempHome(), 'h.sqlite')
  const first = new HistoryStore(path)
  const second = openHistory(path)
  stores.push(first, second)
  const m = msg({ text: 'voice memo', kind: 'voice_note' })
  // Run the other connection between the first commit and its search callback.
  first.onWrite(() => second.updateTranscript(m.id, { text: 'winterberry', engine: 't', status: 'done' }))
  const svc = createSearchService(first, { now: () => new Date(2026, 8, 1, 12).getTime() })
  first.addMessage(m)
  expect(first.getMessage(m.id)?.transcript?.text).toBe('winterberry')
  svc.tick()
  const result = await svc.query(q('winterberry'))
  expect(result.index).toBe('ready')
  expect(ids(result)).toEqual([m.id])
})

test('a relevance cursor does not repeat a hit after a new match arrives', async () => {
  const s = open()
  const svc = createSearchService(s, { now: () => Date.UTC(2026, 8, 5) })
  for (const day of [1, 2, 3])
    s.addMessage(msg({ text: 'orchard', created_at: new Date(Date.UTC(2026, 8, day)).toISOString() }))
  const first = await svc.query(q('orchard', { limit: 2 }))
  expect(first.hits).toHaveLength(2)
  expect(first.next_cursor).not.toBeNull()
  s.addMessage(msg({ text: 'orchard', created_at: new Date(Date.UTC(2026, 8, 4)).toISOString() }))
  const second = await svc.query(q('orchard', { limit: 2, cursor: first.next_cursor }))
  expect(ids(second).filter((id) => ids(first).includes(id))).toEqual([])
})

test('an older build rewriting msg_fts (6 columns, share names in `names`) cannot leak shares into owner search (#1528 R1-1)', async () => {
  const path = join(tempHome(), 'history.sqlite')
  const s = openHistory(path)
  stores.push(s)
  const svc = createSearchService(s, { now: () => Date.UTC(2026, 0, 7, 12) })
  const m = msg({ text: '', share_content: { title: 'Reading' }, attachments: [att('saxophone-article.md')] })
  s.addMessage(m)
  svc.tick()
  // What a bridge still running the #1519 build does: its startRebuild drops and recreates the old layout, then indexes.
  s.db.exec(`DROP TABLE IF EXISTS msg_fts;
    CREATE VIRTUAL TABLE msg_fts USING fts5(text, share, transcript, names, files, card);
    INSERT INTO msg_fts(rowid, names) SELECT ord, 'saxophone-article.md' FROM messages`)
  expect(ids(await svc.query(q('saxophone', { filters: { ...F0, from: 'owner' } })))).toEqual([])
  expect(ids(await svc.query(q('saxophone')))).toEqual([m.id])
})

describe('upsert pools read text by whether the message is a share now (#1528 R1-3)', () => {
  const setup = () => {
    const home = tempHome()
    const media = join(home, 'media')
    mkdirSync(media, { recursive: true })
    const s = openHistory(join(home, 'h.sqlite'))
    stores.push(s)
    const svc = createSearchService(s, { mediaDir: media, budgetMs: 30_000 })
    const path = join(media, `${mediaId(1)}.md`)
    writeFileSync(path, 'altissimo fingering charts')
    writeFileSync(join(media, `${mediaId(1)}.json`), JSON.stringify({ path }))
    const file = att('notes.md', { media_id: mediaId(1), size: 26, sha256: sha256Hex('altissimo fingering charts') })
    return { s, svc, file }
  }
  const owner = { filters: { ...F0, from: 'owner' } }

  test('an edit that turns a message into a share moves its file text out of owner search, and back', async () => {
    const { s, svc, file } = setup()
    const m = msg({ text: 'my file', attachments: [file] })
    s.addMessage(m)
    svc.tickFiles()
    expect(ids(await svc.query(q('altissimo', owner)))).toEqual([m.id])
    const ord = (s.db.query('SELECT ord FROM messages WHERE id = ?').get(m.id) as { ord: number }).ord
    const idx = indexerFor(s)
    const shared = { ...m, share_content: { title: 'Page' } }
    idx?.upsert(ord, shared, false)
    expect(ids(await svc.query(q('altissimo', owner)))).toEqual([])
    expect(ids(await svc.query(q('altissimo')))).toEqual([m.id])
    idx?.upsert(ord, m, false)
    expect(ids(await svc.query(q('altissimo', owner)))).toEqual([m.id])
  })
})

test('migrating from the old table: file text is read again, shared file text stays out of owner search, the old table is gone (#1528 R1-3)', async () => {
  const dir = tempHome()
  const media = join(dir, 'media')
  mkdirSync(media, { recursive: true })
  const path = join(dir, 'history.sqlite')
  const file = join(media, `${mediaId(1)}.md`)
  writeFileSync(file, 'altissimo fingering charts')
  writeFileSync(join(media, `${mediaId(1)}.json`), JSON.stringify({ path: file }))
  const first = openHistory(path)
  const m = msg({
    text: '',
    share_content: { title: 'Reading' },
    attachments: [
      att('article.md', { media_id: mediaId(1), size: 26, sha256: sha256Hex('altissimo fingering charts') }),
    ],
  })
  first.addMessage(m)
  first.db.exec(`DROP TABLE IF EXISTS msg_fts_v2;
    CREATE VIRTUAL TABLE msg_fts USING fts5(text, share, transcript, names, files, card);
    INSERT INTO msg_fts(rowid, names, files) SELECT ord, 'article.md', 'altissimo fingering' FROM messages`)
  first.close()
  const reopened = openHistory(path)
  stores.push(reopened)
  // once, at the first open of this layout: the old table is dropped and a rebuild is queued
  expect(reopened.db.query("SELECT 1 FROM sqlite_master WHERE name = 'msg_fts'").get()).toBeNull()
  expect(reopened.kvGet('search_dirty_v2')).toBe('1')
  const svc = createSearchService(reopened, { mediaDir: media, now: () => Date.UTC(2026, 0, 7, 12) })
  while (svc.tick());
  while (svc.tickFiles());
  expect(reopened.kvGet('search_dirty_v2')).toBeUndefined()
  expect(Number(reopened.kvGet('search_hwm_v2'))).toBeGreaterThan(0)
  expect(ids(await svc.query(q('altissimo')))).toEqual([m.id])
  expect(ids(await svc.query(q('altissimo', { filters: { ...F0, from: 'owner' } })))).toEqual([])
})

test('cached search can find the displayed app label', async () => {
  const { searchCached } = await import('../../web/src/features/search/logic.ts')
  const { Message } = await import('@talos-app/protocol')
  const fixture = await Bun.file(
    new URL('../../../packages/protocol/fixtures/frames/reply.app_view.json', import.meta.url),
  ).json()
  const m = Message.parse(fixture.message)
  expect(m.app?.label).toBe('Notes')
  const s = open()
  s.addMessage(m)
  const request = q('Notes')
  expect(ids(await createSearchService(s).query(request))).toEqual([m.id])
  expect(ids({ hits: searchCached({ general: [m] }, request.q, request.filters, request.sort) })).toEqual([m.id])
})

test('cached hook event keeps its card match badge', async () => {
  const { searchCached } = await import('../../web/src/features/search/logic.ts')
  const { MATCH_IN_LABEL } = await import('@talos-app/protocol')
  const m = msg({ author: 'hook', kind: 'event', via: 'hook', text: 'Orchard sensor offline' })
  const s = open()
  s.addMessage(m)
  const request = q('orchard')
  const remote = (await createSearchService(s).query(request)).hits[0]!
  const local = searchCached({ general: [m] }, request.q, request.filters, request.sort)[0]!
  expect(local.message_id).toBe(remote.message_id)
  expect(MATCH_IN_LABEL[remote.match_in]).toBe('in card')
  expect(MATCH_IN_LABEL[local.match_in]).toBe('in card')
})

test('a cached shared page can be found by its title', async () => {
  const { searchCached } = await import('../../web/src/features/search/logic.ts')
  const s = open()
  const svc = createSearchService(s)
  const share = msg({ text: '', via: 'share', share_content: { title: 'Orchard', url: 'https://example.com' } })
  s.addMessage(share)
  const request = q('orchard')
  expect(ids(await svc.query(request))).toEqual([share.id])
  const cached = searchCached({ general: [share] }, request.q, request.filters, request.sort)
  expect(ids({ hits: cached })).toEqual([share.id])
})

test('Newest search offers another page after the 1,000-result limit', async () => {
  const s = open()
  const svc = createSearchService(s)
  s.db.transaction(() => {
    for (let i = 0; i < 1001; i++) s.addMessage(msg({ text: 'saxophone' }))
  })()
  let cursor: string | null = null
  let seen = 0
  for (let i = 0; i < 20; i++) {
    const page = await svc.query(q('saxophone', { sort: 'newest', limit: 50, cursor }))
    expect(page.hits).toHaveLength(50)
    seen += page.hits.length
    cursor = page.next_cursor
  }
  expect(seen).toBe(1000)
  expect(cursor).toBeNull()
})

test('Date-filtered search drops messages with valid UTC offsets', async () => {
  const s = open()
  const svc = createSearchService(s)
  const m = msg({ text: 'saxophone', created_at: '2026-01-02T00:15:00+02:00' })
  s.addMessage(m)
  const query = q('saxophone', { filters: { ...F0, before: '2026-01-01T23:00:00.000Z' } })
  const { Message, SearchFilters } = await import('@talos-app/protocol')
  expect(Message.safeParse(m).success).toBe(true)
  expect(SearchFilters.safeParse(query.filters).success).toBe(true)
  expect(Date.parse(m.created_at)).toBeLessThan(Date.parse(query.filters.before as string))
  expect(ids(await svc.query(query))).toEqual([m.id])
})

test('context paging preserves the hit when a neighboring stored row is unreadable', async () => {
  const s = open()
  const svc = createSearchService(s)
  const broken = msg()
  const anchor = msg({ text: 'orchard' })
  s.addMessage(broken)
  s.addMessage(anchor)
  s.db.query('UPDATE messages SET json = ? WHERE id = ?').run('{', broken.id)
  expect(ids(await svc.query(q('orchard')))).toEqual([anchor.id])
  const page = svc.history?.({
    ...mkFrame('history.request'),
    request_id: newUlid(),
    thread_id: 'general',
    limit: 50,
    around_id: anchor.id,
  })
  expect(page?.messages.map((m) => m.id)).toEqual([anchor.id])
})

test('a damaged matching row does not hide the other search hits', async () => {
  const s = open()
  const svc = createSearchService(s)
  const broken = msg({ text: 'orchard' })
  const healthy = msg({ text: 'orchard' })
  s.addMessage(broken)
  s.addMessage(healthy)
  s.db.query('UPDATE messages SET json = ? WHERE id = ?').run('{', broken.id)
  await expect(svc.query(q('orchard')).then(ids)).resolves.toEqual([healthy.id])
})

test('cached search matches words split between a caption and a filename', async () => {
  const { searchCached } = await import('../../web/src/features/search/logic.ts')
  const s = open()
  const m = msg({ text: 'orchard', attachments: [att('budget.txt')] })
  s.addMessage(m)
  const request = q('orchard budget')
  expect(ids(await createSearchService(s).query(request))).toEqual([m.id])
  const cached = searchCached({ general: [m] }, request.q, request.filters, request.sort)
  expect(ids({ hits: cached })).toEqual([m.id])
})

test('best match includes the latest message when 201 rows tie on text relevance', async () => {
  const s = open()
  const today = Date.UTC(2026, 0, 10)
  const svc = createSearchService(s, { now: () => today })
  const old = new Date(today - 30 * DAY).toISOString()
  s.db.transaction(() => {
    for (let i = 0; i < 200; i++) s.addMessage(msg({ text: 'orchard', created_at: old }))
  })()
  const latest = msg({ text: 'orchard', created_at: new Date(today).toISOString() })
  s.addMessage(latest)
  expect(ids(await svc.query(q('orchard', { sort: 'newest', limit: 1 })))).toEqual([latest.id])
  const ranked: string[] = []
  let cursor: string | null = null
  do {
    const page = await svc.query(q('orchard', { limit: 50, cursor }))
    ranked.push(...ids(page))
    cursor = page.next_cursor
  } while (cursor)
  expect(ranked).toHaveLength(200)
  expect(ranked).toContain(latest.id)
})
