// Re-check of PR #45 at edecc01: the chunked reindex racing the live indexer, the anchor-first byte fit, and fresh
// attempts on the surrogate sanitiser. Real stores (two connections = two processes' worth of state), the real bridge
// with FakeRelay/FakeApp. "(holds)" = probe passed; the rest FAIL on edecc01.
import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type FrameOf, MAX_FRAME_BYTES, type MessageT, newId, newUlid } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { type HistoryStore, openHistory } from '../src/history-store.ts'
import { createSearchService, indexerFor } from '../src/search/install.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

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
const q = (text: string) =>
  ({
    ...mkFrame('search.query'),
    request_id: newUlid(),
    q: text,
    filters: F0,
    sort: 'relevance',
    cursor: null,
    limit: 50,
  }) as unknown as FrameOf<'search.query'>
const open = (path: string) => {
  const s = openHistory(path)
  stores.push(s)
  return s
}
const ftsCount = (s: HistoryStore) =>
  (s.db.query('SELECT COUNT(DISTINCT rowid) AS n FROM msg_fts_v2').get() as { n: number }).n

describe('the chunked reindex next to the live indexer', () => {
  test('FAILS: a reindex that starts while the live bridge is mid-pass loses rows for good (stale mark written after the drop)', async () => {
    const path = join(tempHome(), 'history.sqlite')
    const live = open(path)
    createSearchService(live) // the live bridge's indexer (ticks driven by hand below)
    live.db.transaction(() => {
      for (let i = 0; i < 6000; i++) live.addMessage(msg({ text: `row ${i} lemur` }))
    })()
    const A = indexerFor(live)
    if (!A) throw new Error('no indexer')
    // the live bridge is catching up (e.g. a dirty rebuild after an upgrade) and has reached ord 5000
    live.kvSet('search_dirty_v2', '1')
    for (let i = 0; i < 10; i++) A.reconcile()
    expect(A.hwm()).toBe(5000)
    // `talos-app search reindex` runs in another process (its own connection and indexer)
    const cli = open(path)
    const B = indexerFor(cli)
    if (!B) throw new Error('no indexer')
    // Interleave at one statement boundary of A's pass: A has selected rows 5001..5500 (autocommit read, no txn open),
    // then the CLI's first reindex pass lands (rebuildAll's own first two steps: dirty=1, reconcile -> drop + rows 1..500).
    const orig = live.db.query.bind(live.db)
    let armed = true
    ;(live.db as unknown as { query: (sql: string) => unknown }).query = (sql: string) => {
      const st = orig(sql)
      if (!armed || !sql.startsWith('SELECT ord, json FROM messages WHERE ord > ? ORDER BY ord LIMIT ?')) return st
      return {
        all: (...a: unknown[]) => {
          const rows = (st.all as (...x: unknown[]) => unknown[])(...a)
          armed = false
          cli.kvSet('search_dirty_v2', '1')
          B.reconcile()
          return rows
        },
      }
    }
    A.reconcile() // writes 5001..5500 into the NEW table, then hwm = 5500
    ;(live.db as unknown as { query: unknown }).query = orig
    while (B.reconcile()); // the CLI's rebuildAll carries on with its remaining passes (the loop after its first pass)
    while (A.reconcile());
    expect(A.dirty()).toBe('') // everything says "ready"...
    expect(ftsCount(live)).toBe(6000) // ...but 501..5000 were never indexed again
  })
})

describe('anchor-first byte fit', () => {
  test('FAILS: an anchor bigger than the frame cap is sent anyway (the real relay closes the bridge socket at maxPayload)', async () => {
    h = await startHarness()
    const before = msg({ text: 'before' })
    h.bridge.ctx.store.addMessage(before)
    // a long voice note: the bridge stores the transcript in BOTH text and transcript.text (inbound.ts onVoiceNote)
    const long = 'and then I said we should really think about the launch plan again '.repeat(2100) // ~140 KB
    const anchor = msg({ kind: 'voice_note', text: long, transcript: { text: long, engine: 'stt', status: 'done' } })
    h.bridge.ctx.store.addMessage(anchor)
    h.bridge.ctx.store.addMessage(msg({ text: 'after' }))
    const rid = newUlid()
    await h.app.sendHistoryRequest('general', { request_id: rid, around_id: anchor.id, limit: 50 })
    const page = await h.relay
      .expectFrame('history.page', (x) => x.request_id === rid, {
        answerTo: rid,
        direction: 'from_bridge',
        timeoutMs: 3000,
      })
      .catch(() => null)
    const hellos = h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'hello').length
    // FakeRelay (like the real relay, maxPayload = MAX_FRAME_BYTES) drops the bridge socket: the bridge reconnects and
    // the page is lost, so the context view spins until the app's 15 s timeout
    expect({ page: page !== null, bridgeReconnected: hellos > 1 }).toEqual({ page: true, bridgeReconnected: false })
    const rec = h.relay.frames.find(
      (r) => r.direction === 'from_bridge' && r.raw.type === 'history.page' && r.raw.request_id === rid,
    )
    expect(Buffer.byteLength(rec?.text ?? JSON.stringify(rec?.raw))).toBeLessThanOrEqual(MAX_FRAME_BYTES)
  })
})

describe('poison rows, fresh attempt', () => {
  test('FAILS: a row that parses but has an odd shape (attachments: [null]) still empties the index forever', async () => {
    const s = open(join(tempHome(), 'h.sqlite'))
    const svc = createSearchService(s, { budgetMs: 30_000 })
    const good = msg({ text: 'pineapple upside down cake' })
    s.addMessage(good)
    const odd = msg({ text: 'odd' })
    s.db
      .query('INSERT INTO messages (id, thread_id, seq, created_at, author, json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(odd.id, odd.thread_id, null, odd.created_at, odd.author, JSON.stringify({ ...odd, attachments: [null] }))
    for (let i = 0; i < 6; i++) svc.tick()
    const r = await svc.query(q('pineapple')).catch(() => ({ hits: [] as Array<{ message_id: string }> }))
    expect(r.hits.map((x) => x.message_id)).toEqual([good.id])
  })
})
