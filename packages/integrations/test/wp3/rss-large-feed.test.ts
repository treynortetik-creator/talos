// Feeds bigger than one poll delivers (200) or than the saved list holds (1,000).
import { describe, expect, it } from 'vitest'
import { getIntegration } from '../../src/index.ts'
import type { PollResult } from '../../src/types.ts'
import { NOW } from './helpers.ts'

type Post = { id: string; at?: number }
const rss = getIntegration('rss')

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

async function poll(list: Post[], cursor: string | null): Promise<PollResult> {
  const res = await rss.poll?.({
    cursor,
    secrets: {},
    extra: { feed_url: 'https://example.com/feed.xml' },
    now: NOW,
    fetch: (async () => new Response(xml(list), { headers: { etag: '"v"' } })) as typeof fetch,
  })
  if (!res) throw new Error('rss has no poller')
  return res
}
const ids = (r: PollResult) => r.deliveries.map((d) => (d.json as { guid: string }).guid)
const saved = (r: PollResult) => JSON.parse(r.cursor ?? '{}') as { seen: string[]; older?: string; etag?: string }
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_v, i) => `p${from + i}`)

describe('more than 200 new posts at once', () => {
  it('says that some are held back, sends the oldest first, and stops saying so once all are sent', async () => {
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

  it('a burst larger than the saved list arrives whole, each post once', async () => {
    let r = await poll(posts(1500, 1500), null)
    const feed = posts(2750, 2750)
    const got: string[] = []
    for (let i = 0; i < 8; i++) {
      r = await poll(feed, r.cursor)
      got.push(...ids(r))
      expect(r.truncated ?? false).toBe(i < 6)
      expect(saved(r).seen.length).toBeLessThanOrEqual(1000)
    }
    expect(got).toEqual(range(1501, 2750))
  })

  for (const dated of [true, false]) {
  }

  it('whatever the feed does, each added post arrives once and no first-check post ever does', async () => {
    for (let seed = 1; seed <= 6; seed++) {
      let state = seed * 7919
      const rand = (n: number) => {
        state = (state * 48271) % 2147483647
        return state % n
      }
      const make = (id: string): Post => (rand(3) === 0 ? { id } : { id, at: NOW + (rand(200_000) - 100_000) * 60_000 })
      let feed = Array.from({ length: 700 + rand(900) }, (_v, i) => make(`old${i}`))
      const added: string[] = []
      const got: string[] = []
      let r = await poll(feed, null)
      const step = async () => {
        r = await poll(feed, r.cursor)
        got.push(...ids(r))
        expect(saved(r).seen.length).toBeLessThanOrEqual(1000)
        expect(r.truncated ?? false).toBe(got.length < added.length)
      }
      for (let round = 0; round < 6; round++) {
        const block = Array.from({ length: rand(450) }, (_v, i) => make(`new${round}-${i}`))
        added.push(...block.map((p) => p.id))
        const where = [0, feed.length, rand(feed.length)][rand(3)] ?? 0
        feed = [...feed.slice(0, where), ...block, ...feed.slice(where)]
        if (rand(2)) feed = feed.map((p) => (rand(10) === 0 ? make(p.id) : p))
        if (rand(3) === 0) feed.reverse()
        await step()
      }
      while (r.truncated) await step()
      expect([...got].sort(), `seed ${seed}`).toEqual([...added].sort())
    }
  })
})
