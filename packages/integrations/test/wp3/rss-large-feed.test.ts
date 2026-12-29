// Feeds bigger than one poll delivers (200) or than the saved list holds (1,000).
import { describe, expect, it } from 'vitest'
import { catalog } from '../../src/index.ts'
import { sha256Hex } from '../../src/standard-webhooks.ts'
import type { PollResult } from '../../src/types.ts'
import { NOW } from './helpers.ts'

type Post = { id: string; at?: number }
const rss = catalog.rss

/** `n` posts, newest first, numbered down from `top`; one minute apart when dated. */
const posts = (top: number, n: number, dated = true): Post[] =>
  Array.from({ length: n }, (_v, i) => ({ id: `p${top - i}`, ...(dated ? { at: NOW + (top - i) * 60_000 } : {}) }))

const xml = (list: Post[]) =>
  `<rss version="2.0"><channel><title>Busy</title>${list
    .map(
      (p) =>
        `<item><guid>${p.id}</guid><title>${p.id}</title>${p.at ? `<pubDate>${new Date(p.at).toUTCString()}</pubDate>` : ''}</item>`,
    )
    .join('')}</channel></rss>`

async function poll(list: Post[] | string, cursor: string | null): Promise<PollResult> {
  const res = await rss.poll?.({
    cursor,
    secrets: {},
    extra: { feed_url: 'https://example.com/feed.xml' },
    now: NOW,
    fetch: (async () =>
      new Response(typeof list === 'string' ? list : xml(list), { headers: { etag: '"v"' } })) as typeof fetch,
  })
  if (!res) throw new Error('rss has no poller')
  return res
}
const ids = (r: PollResult) => r.deliveries.map((d) => (d.json as { guid: string }).guid)
const saved = (r: PollResult) => JSON.parse(r.cursor ?? '{}') as { seen: string[]; older?: string; etag?: string }
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_v, i) => `p${from + i}`)

it('more than 200 new posts at once: says that some are held back, sends the oldest first, and stops saying so once all are sent', async () => {
  const base = await poll(posts(10, 10), null)
  expect(base.truncated ?? false).toBe(false)
  const feed = posts(460, 460)
  const a = await poll(feed, base.cursor)
  expect(a.truncated).toBe(true)
  expect(ids(a)).toEqual(range(11, 210))
  expect(saved(a).etag).toBeUndefined() // the next poll must read the whole feed again
  const b = await poll(feed, a.cursor)
  expect(b.truncated).toBe(true)
  expect(ids(b)).toEqual(range(211, 410))
  const c = await poll(feed, b.cursor)
  expect(c.truncated ?? false).toBe(false)
  expect(ids(c)).toEqual(range(411, 460))
  expect(saved(c).etag).toBe('"v"')
  expect(ids(await poll(feed, c.cursor))).toEqual([])
})

it('an Atom post whose title is corrected does not come again, nor does one known from before by its title', async () => {
  const atom = (title: string, id = 'tag:a') =>
    `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>${id}</id><title>${title}</title></entry></feed>`
  const old = JSON.stringify({ version: 2, seen: [`rss:${sha256Hex('Teh news')}`] })
  for (const first of ['<feed xmlns="http://www.w3.org/2005/Atom"></feed>', atom('Other', 'tag:b')])
    expect(ids(await poll(atom('Teh news'), (await poll(first, old)).cursor))).toEqual([])
  const a = await poll(atom('Teh news'), old)
  expect(ids(a)).toEqual([])
  expect(ids(await poll(atom('The news'), a.cursor))).toEqual([])
  expect(ids(await poll(atom('The news', 'tag:b'), a.cursor))).toEqual(['tag:b'])
})

describe('a feed with more than 1,000 posts', () => {
  for (const [name, dated, flip] of [
    ['dated', true, false],
    ['undated', false, false],
    ['dated, oldest first', true, true],
    ['undated, oldest first', false, true],
  ] as const) {
    it(`${name}: the saved list stops at 1,000, old posts never arrive as new, new ones still do`, async () => {
      const feed = (top: number) => (flip ? posts(top, top, dated).reverse() : posts(top, top, dated))
      let r = await poll(feed(3000), null)
      expect(r.deliveries).toEqual([])
      expect(saved(r).seen).toHaveLength(1000)
      r = await poll(feed(3000), r.cursor)
      expect(ids(r)).toEqual([])
      expect(r.truncated ?? false).toBe(false)
      r = await poll(feed(3003), r.cursor)
      // A feed with no dates is read as newest first, so only the set is promised when it is not.
      expect(dated || !flip ? ids(r) : ids(r).sort()).toEqual(range(3001, 3003))
      r = await poll(feed(3003), r.cursor)
      expect(ids(r)).toEqual([])
      expect(saved(r).seen).toHaveLength(1000)
    })
  }
})
