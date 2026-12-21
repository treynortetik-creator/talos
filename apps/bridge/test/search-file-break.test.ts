import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type FrameOf, type MessageT, newId, newUlid, sha256Hex } from '@talos-app/protocol'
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
const q = (text: string) =>
  ({
    ...mkFrame('search.query'),
    request_id: newUlid(),
    q: text,
    filters: F0,
    sort: 'relevance',
    cursor: null,
    limit: 20,
  }) as unknown as FrameOf<'search.query'>
const mediaId = (n: number) => `md_${String(n).padStart(26, '0')}`
const att = (name: string, id: string, text: string) => ({
  media_id: id,
  kind: 'file' as const,
  role: 'attachment' as const,
  mime: 'text/markdown',
  name,
  size: Buffer.byteLength(text),
  sha256: sha256Hex(text),
})

test('the word between two files never shows in a snippet or matches a search for talos', async () => {
  const home = tempHome()
  const media = join(home, 'media')
  mkdirSync(media, { recursive: true })
  const s = openHistory(join(home, 'h.sqlite'))
  stores.push(s)
  const svc = createSearchService(s, { mediaDir: media })
  const texts = ['Groceries: eggs, milk, bread.', 'Packing list: passport, charger, sunscreen.']
  texts.forEach((t, i) => {
    const f = join(media, `${mediaId(i + 1)}.md`)
    writeFileSync(f, t)
    writeFileSync(join(media, `${mediaId(i + 1)}.json`), JSON.stringify({ path: f }))
  })
  const m = {
    id: newId('m'),
    thread_id: 'general',
    author: 'owner',
    kind: 'file',
    text: '',
    format: 'plain',
    via: 'app',
    created_at: new Date().toISOString(),
    attachments: [att('groceries.md', mediaId(1), texts[0] ?? ''), att('trip.md', mediaId(2), texts[1] ?? '')],
  } as unknown as MessageT
  s.addMessage(m)
  while (svc.tick());
  while (svc.tickFiles());
  const r = await svc.query(q('passport'))
  expect(r.hits[0]?.snippet).toContain('passport')
  expect(r.hits[0]?.snippet).not.toContain('filebreak')
  // a search for the product name finds only messages that say it
  expect((await svc.query(q('talos'))).hits).toEqual([])
  expect((await svc.query(q('talosf'))).hits).toEqual([])
  // a phrase across the join still does not match
  expect((await svc.query(q('"bread passport"'))).hits).toEqual([])
})
