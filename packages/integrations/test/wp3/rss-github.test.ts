import { NormalizedEvent } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { assertPublicFeedUrl, getIntegration } from '../../src/index.ts'
import type { PollContext } from '../../src/types.ts'
import { conn, fixture, NOW, raw } from './helpers.ts'

type Reply = { status?: number; body?: string; headers?: Record<string, string> }
function fakeFetch(replies: Reply[]) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = []
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> })
    const r = replies.shift() ?? { status: 500 }
    return new Response(r.status === 304 ? null : (r.body ?? ''), { status: r.status ?? 200, headers: r.headers ?? {} })
  }) as typeof fetch
  return { f, calls }
}
const ctx = (over: Partial<PollContext>): PollContext => ({
  cursor: null,
  secrets: {},
  extra: {},
  now: NOW,
  fetch,
  ...over,
})

describe('rss poller', () => {
  const rss = getIntegration('rss')
  const extra = { feed_url: 'https://example.com/feed.xml' }

  it('will not fetch private or loopback addresses, directly or through a redirect', async () => {
    for (const u of [
      'http://localhost/feed',
      'http://127.0.0.1/x',
      'http://169.254.169.254/latest',
      'http://10.0.0.5/f',
      'http://[::1]/f',
      'http://intranet/f',
      'ftp://example.com/f',
      'https://user:pw@example.com/f',
    ])
      expect(() => assertPublicFeedUrl(u), u).toThrow()
    expect(assertPublicFeedUrl('https://example.com/feed.xml').hostname).toBe('example.com')
    const { f, calls } = fakeFetch([{ status: 302, headers: { location: 'https://other.example.net/x' } }])
    const resolve = async (host: string) => (host === 'example.com' ? ['93.184.216.34'] : ['127.0.0.1'])
    await expect(rss.poll?.(ctx({ extra, fetch: f, resolve }))).rejects.toThrow(/private/)
    expect(calls.map((c) => c.url)).toEqual([extra.feed_url])
  })
})

describe('github notifications poller', () => {
  const gh = getIntegration('github')
  const list = fixture('github/fixtures/notifications.json')
  const secrets = { token: 'ghp_exampletoken0000000000000000000000' }

  // RELAY-7: more than 50 unread since the last poll; the cursor used to move past the pages never read
  const notes = (page: number, n = 50) =>
    JSON.stringify(
      Array.from({ length: n }, (_v, i) => ({
        id: `${page}-${i}`,
        updated_at: new Date(NOW - (page * 50 + i) * 1000).toISOString(),
      })),
    )
  const nextTo = (page: number) => ({
    link: `<https://api.github.com/notifications?page=${page}&per_page=50>; rel="next"`,
  })

  it('a backlog past 10 pages is read back over the next polls (before=), then the cursor moves past all of it', async () => {
    const since = '2026-10-28T10:00:00.000Z'
    const replies = Array.from({ length: 10 }, (_v, i) => ({ body: notes(i), headers: nextTo(i + 2) }))
    const a = await gh.poll?.(
      ctx({ secrets, cursor: JSON.stringify({ since, lastModified: 'x' }), fetch: fakeFetch(replies).f }),
    )
    expect(a?.deliveries).toHaveLength(500)
    expect(a?.truncated).toBe(false) // nothing is skipped: the rest comes next poll
    const oldest = NOW - 499 * 1000
    expect(JSON.parse(a?.cursor ?? '{}')).toEqual({ since, before: new Date(oldest + 1000).toISOString(), top: NOW })
    // the next poll reads on from there, with no If-Modified-Since, and the rest fits
    const second = fakeFetch([{ body: notes(10), headers: nextTo(12) }, { body: notes(11, 20) }])
    const b = await gh.poll?.(ctx({ secrets, cursor: a?.cursor ?? null, fetch: second.f }))
    expect(second.calls[0]?.url).toContain(`&before=${encodeURIComponent(new Date(oldest + 1000).toISOString())}`)
    expect(second.calls[0]?.headers['if-modified-since']).toBeUndefined()
    expect(b?.deliveries).toHaveLength(70)
    // done: since moves to the newest of the whole backlog (the first poll's), minus the overlap; no Last-Modified, no before
    expect(JSON.parse(b?.cursor ?? '{}')).toEqual({ since: new Date(NOW - 5 * 60_000).toISOString() })
  })

  it('a next link anywhere but GitHub’s notifications endpoint is not followed', async () => {
    for (const link of [
      '<https://evil.example.com/notifications?page=2>; rel="next"',
      '<http://api.github.com/notifications?page=2>; rel="next"',
      '<https://api.github.com/user/repos?page=2>; rel="next"',
    ]) {
      const { f, calls } = fakeFetch([{ body: notes(0, 3), headers: { link } }])
      const res = await gh.poll?.(ctx({ secrets, fetch: f }))
      expect(calls, link).toHaveLength(1)
      expect(res?.deliveries).toHaveLength(3)
    }
  })

  it('normalizes the fixture: kinds, priorities, html urls, and no javascript: urls', async () => {
    const events = (
      await Promise.all(
        (JSON.parse(list) as unknown[]).map((n) =>
          gh.normalize(raw(JSON.stringify(n), { 'x-talos-poll': 'github' }), conn({ integration: 'github' })),
        ),
      )
    ).flat()
    for (const e of events) expect(NormalizedEvent.safeParse(e).success).toBe(true)
    expect(events.map((e) => e.kind)).toEqual([
      'github.review_requested',
      'github.mention',
      'github.ci_failed',
      'github.event',
    ])
    expect(events[0]?.url).toBe('https://github.com/example-org/example-repo/pull/41')
    expect(events[3]?.url).toBeUndefined()
  })
})
