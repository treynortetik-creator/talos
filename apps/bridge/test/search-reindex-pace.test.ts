// How file contents catch up after a reindex: when a pass says it is done, how soon the live timer runs the next one, and
// that the Newest sort does not score every match first.
import { afterEach, expect, jest, spyOn, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type FrameOf, type MessageT, newId, newUlid, sha256Hex } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { type HistoryStore, openHistory } from '../src/history-store.ts'
import {
  createSearchService,
  indexerFor,
  type SearchServiceHandle,
  type SearchServiceOpts,
} from '../src/search/install.ts'
import { tempHome } from './helpers.ts'

const stores: HistoryStore[] = []
const services: SearchServiceHandle[] = []
afterEach(() => {
  for (const s of services.splice(0)) s.stop()
  jest.useRealTimers()
  for (const s of stores.splice(0)) s.close()
})

const q = (text: string, over: Record<string, unknown> = {}) =>
  ({
    ...mkFrame('search.query'),
    request_id: newUlid(),
    q: text,
    filters: { thread_ids: [], from: 'any', has_file: null, after: null, before: null },
    sort: 'relevance',
    cursor: null,
    limit: 50,
    ...over,
  }) as unknown as FrameOf<'search.query'>
const msg = (text: string, attachments: unknown[] = []) =>
  ({
    id: newId('m'),
    thread_id: 'general',
    author: 'owner',
    kind: 'text',
    text,
    format: 'plain',
    attachments,
    via: 'app',
    created_at: new Date().toISOString(),
  }) as MessageT

/** Stored by another process that never told this one, so the message has no index row until a reconcile. */
const storeUnseen = (s: HistoryStore, m: MessageT) =>
  s.db
    .query('INSERT INTO messages (id, thread_id, seq, created_at, author, json) VALUES (?, ?, ?, ?, ?, ?)')
    .run(m.id, m.thread_id, null, m.created_at, m.author, JSON.stringify(m))

function setup() {
  const home = tempHome()
  const mediaDir = join(home, 'media')
  mkdirSync(mediaDir, { recursive: true })
  const s = openHistory(join(home, 'h.sqlite'))
  stores.push(s)
  let n = 0
  const put = (body: string) => {
    const media_id = `md_${String(++n).padStart(26, '0')}`
    const path = join(mediaDir, `${media_id}.md`)
    writeFileSync(path, body)
    writeFileSync(join(mediaDir, `${media_id}.json`), JSON.stringify({ path }))
    const size = Buffer.byteLength(body)
    return {
      media_id,
      kind: 'file',
      role: 'attachment',
      mime: 'text/markdown',
      name: 'a.md',
      size,
      sha256: sha256Hex(body),
    }
  }
  const service = (over: SearchServiceOpts = {}) => {
    const svc = createSearchService(s, { mediaDir, budgetMs: 30_000, ...over })
    services.push(svc)
    return svc
  }
  const done = () =>
    (s.db.query("SELECT COUNT(*) AS n FROM fts_files_v2 WHERE state = 'done'").get() as { n: number }).n
  return { home, s, put, service, done }
}

test('tickFiles stays true until an attachment past the first 200 messages is indexed', async () => {
  const { s, put, service } = setup()
  const svc = service()
  for (let i = 1; i <= 450; i++) s.addMessage(msg(`plain ${i}`))
  const late = msg('late', [put('winterberry')])
  s.addMessage(late)
  let ticks = 1
  while (svc.tickFiles() && ticks < 10) ticks++
  expect((await svc.query(q('winterberry'))).hits.map((h) => h.message_id)).toEqual([late.id])
  expect(ticks).toBe(3)
  expect(svc.tickFiles()).toBe(false)
})

// Another process on the same history.sqlite (`talos-app search reindex`, a headless writer) can get in wherever a file pass
// holds no write lock. Each test runs the whole catch-up once per such place, with the other process acting there.
const NOON = new Date(2026, 8, 1, 12) // not the weekly rebuild's hour

function interleave(act: (other: HistoryStore, first: MessageT, put: (body: string) => unknown) => void) {
  const texts: Array<{ at: number; files: string[]; queued: unknown[] }> = []
  for (let at = 0; ; at++) {
    const { home, s, put, service } = setup()
    const svc = service()
    const first = msg('first', [put('winterberry')])
    s.db.transaction(() => {
      storeUnseen(s, first)
      for (let i = 2; i <= 450; i++) storeUnseen(s, msg(`plain ${i}`, i === 250 ? [put('orchard')] : []))
    })()
    while (svc.tick());
    const other = openHistory(join(home, 'h.sqlite'))
    stores.push(other)
    let places = 0
    let acted = false
    const step = () => {
      if (s.db.inTransaction || places++ !== at) return
      acted = true
      act(other, first, put)
    }
    const query = s.db.query.bind(s.db)
    const transaction = s.db.transaction.bind(s.db)
    const spies = [
      spyOn(s.db, 'query').mockImplementation(((sql: string) => {
        step()
        return query(sql)
      }) as typeof s.db.query),
      spyOn(s.db, 'transaction').mockImplementation(((fn: () => unknown) => {
        step()
        return transaction(fn)
      }) as typeof s.db.transaction),
    ]
    for (let i = 0; i < 4; i++) svc.tickFiles()
    for (const spy of spies) spy.mockRestore()
    while (indexerFor(s)?.reconcile(NOON));
    for (let i = 0; i < 6; i++) svc.tickFiles()
    svc.stop()
    if (!acted) return texts
    texts.push({
      at,
      files: s.db
        .query('SELECT files FROM msg_fts_v2 WHERE rowid IN (1, 250) ORDER BY rowid')
        .values()
        .flat() as string[],
      queued: s.db.query("SELECT ord FROM fts_files_v2 WHERE state != 'done'").values(),
    })
    other.close()
    s.close()
    stores.splice(0)
  }
}
const wrong = (runs: ReturnType<typeof interleave>, files: string[]) => {
  expect(runs.length).toBeGreaterThan(10) // the places were found
  return runs.filter((r) => JSON.stringify([r.files, r.queued]) !== JSON.stringify([files, []]))
}

test(
  'a file taken off its message by another process at any point of a file pass is not searchable',
  () => {
    const runs = interleave((other, first) => other.addMessage({ ...first, attachments: [] }))
    expect(wrong(runs, ['', 'orchard'])).toEqual([])
  },
  t(60_000),
)
