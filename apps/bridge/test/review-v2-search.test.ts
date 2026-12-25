// Adversarial review of WP-V2 search (PR #45). Every test here goes through a real seam: a real history.sqlite opened by
// `openHistory` (the indexer every process installs), the real bridge with FakeRelay/FakeApp, or the real CLI process.
// Tests named "(holds)" are probes that passed; the rest FAIL on the PR head and describe the bug in their name.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type FrameOf, type MessageT, newId, newUlid, sha256Hex } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { type HistoryStore, openHistory } from '../src/history-store.ts'
import { createSearchService } from '../src/search/install.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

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
const open = (path = join(tempHome(), 'h.sqlite')) => {
  const s = openHistory(path)
  stores.push(s)
  return s
}
const rawInsert = (s: HistoryStore, m: MessageT, json = JSON.stringify(m)) =>
  s.db
    .query('INSERT INTO messages (id, thread_id, seq, created_at, author, json) VALUES (?, ?, ?, ?, ?, ?)')
    .run(m.id, m.thread_id, null, m.created_at, m.author, json)

// ---- FTS5 query injection ------------------------------------------------------------------------------------------

describe('query safety in the bridge runtime (bun:sqlite), not just node:sqlite', () => {
  test('FAILS: the same through the real bridge: a signed query with a split emoji answers search.results', async () => {
    h = await startHarness()
    h.bridge.ctx.store.addMessage(msg({ text: 'the launch checklist' }))
    const f = await h.app.sign(q(`launch ${'x'.repeat(192)}😀`))
    h.app.send(f)
    const answers = () =>
      h?.relay.frames.filter(
        (r) =>
          r.direction === 'from_bridge' &&
          ((r.raw.type === 'search.results' && r.raw.request_id === f.request_id) ||
            (r.raw.type === 'error' && r.raw.ref === f.id)),
      ) ?? []
    await waitFor(() => answers().length > 0, 4000, 'an answer to the query')
    const out = answers()
    expect(out.map((r) => (r.raw.type === 'error' ? `error:${r.raw.code}` : r.raw.type))).toEqual(['search.results'])
  })
})

// ---- isolation: the message write can never fail because of search -------------------------------------------------

describe('index drift and rebuilds', () => {
  test('FAILS: one row the indexer cannot parse empties the whole index forever (dirty -> drop -> fail -> dirty ...)', async () => {
    const s = open()
    const svc = createSearchService(s, { budgetMs: 30_000 })
    const good = msg({ text: 'pineapple upside down cake' })
    s.addMessage(good)
    expect(ids(await svc.query(q('pineapple')))).toEqual([good.id])
    rawInsert(s, msg({ text: 'x' }), '{"id": "m_broken", truncated') // a damaged row, written by anything but addMessage
    s.addMessage(msg({ text: 'after the bad row' }))
    for (let i = 0; i < 6; i++) svc.tick()
    expect(ids(await svc.query(q('pineapple')).catch(() => ({ hits: [] })))).toEqual([good.id])
  })

  test('FAILS: an edit that drops a text attachment keeps the old file contents searchable', async () => {
    const home = tempHome()
    const media = join(home, 'media')
    mkdirSync(media, { recursive: true })
    const s = open(join(home, 'h.sqlite'))
    const svc = createSearchService(s, { mediaDir: media, budgetMs: 30_000 })
    const mid = `md_${'0'.repeat(25)}1`
    const file = join(media, `${mid}.md`)
    writeFileSync(file, 'the quetzalcoatl itinerary')
    writeFileSync(join(media, `${mid}.json`), JSON.stringify({ path: file }))
    const m = msg({
      kind: 'file',
      text: 'see attached',
      attachments: [
        {
          media_id: mid,
          kind: 'file',
          role: 'attachment',
          mime: 'text/markdown',
          name: 'trip.md',
          size: 26,
          sha256: sha256Hex('the quetzalcoatl itinerary'),
        },
      ],
    })
    s.addMessage(m)
    while (svc.tickFiles());
    expect(ids(await svc.query(q('quetzalcoatl')))).toEqual([m.id])
    s.addMessage({ ...m, text: 'see attached (removed the file)', attachments: [] })
    expect(ids(await svc.query(q('quetzalcoatl')))).toEqual([])
  })

  test('(holds) an edit replaces the indexed text; a later transcript replaces the old one', async () => {
    const s = open()
    const svc = createSearchService(s, { budgetMs: 30_000 })
    const m = msg({ text: 'original wording' })
    s.addMessage(m)
    s.addMessage({ ...m, text: 'replacement wording' })
    expect(ids(await svc.query(q('original')))).toEqual([])
    expect(ids(await svc.query(q('replacement')))).toEqual([m.id])
    const v = msg({ kind: 'voice_note', text: '', transcript: { text: 'first pass', engine: 'x', status: 'done' } })
    s.addMessage(v)
    s.updateTranscript(v.id, { text: 'second pass', engine: 'x', status: 'done' })
    expect(ids(await svc.query(q('first')))).toEqual([])
    expect(ids(await svc.query(q('second')))).toEqual([v.id])
  })

  test('(holds) prune with HISTORY_DAYS=90 leaves no orphan rows; HISTORY_DAYS=0 prunes nothing', async () => {
    const s = open()
    createSearchService(s)
    for (let i = 0; i < 50; i++)
      s.addMessage(msg({ text: `row ${i}`, created_at: new Date(Date.now() - i * 4 * 86_400_000).toISOString() }))
    expect(s.pruneOld(Date.now(), { historyDays: 0 }).messages).toBe(0)
    s.pruneOld(Date.now(), { historyDays: 90 })
    const orphans = s.db
      .query('SELECT COUNT(*) AS n FROM msg_fts_v2 WHERE rowid NOT IN (SELECT ord FROM messages)')
      .get()
    expect(orphans).toEqual({ n: 0 })
  })
})

// ---- the context view's page through the real bridge ---------------------------------------------------------------

describe('context paging through the real bridge', () => {
  test('FAILS: around_id in a thread of long replies drops the anchor itself (the byte cut keeps the newest end)', async () => {
    h = await startHarness()
    const list: MessageT[] = []
    for (let i = 0; i < 51; i++) {
      const m = msg({
        author: i % 2 ? 'agent' : 'owner',
        text: `${i === 25 ? 'THE ANCHOR ' : ''}${'long agent answer '.repeat(700)}`,
      }) // ~12.6 KB each
      list.push(m)
      h.bridge.ctx.store.addMessage(m)
    }
    const anchor = list[25] as MessageT
    const rid = newUlid()
    await h.app.sendHistoryRequest('general', { request_id: rid, around_id: anchor.id, limit: 50 })
    const page = await h.relay.expectFrame('history.page', (x) => x.request_id === rid, {
      answerTo: rid,
      direction: 'from_bridge',
    })
    expect(page.anchor_id).toBe(anchor.id)
    expect(page.messages.map((m) => m.id)).toContain(anchor.id)
  })
})
