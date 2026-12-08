import { NormalizedEvent } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { assertPublicFeedUrl, getIntegration, moduleExtras } from '../../src/index.ts'
import type { PollContext } from '../../src/types.ts'
import { conn, fixture, NOW, raw, stable } from './helpers.ts'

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
  const feed = fixture('rss/fixtures/feed.xml')
  const feedNew = fixture('rss/fixtures/feed-new.xml')
  const extra = { feed_url: 'https://example.com/feed.xml' }

  it('the first poll marks everything seen and delivers nothing', async () => {
    const { f } = fakeFetch([{ body: feed, headers: { etag: '"v1"' } }])
    const res = await rss.poll?.(ctx({ extra, fetch: f }))
    expect(res?.deliveries).toEqual([])
    expect(res?.nextInS).toBe(1800)
    expect(JSON.parse(res?.cursor ?? '{}').seen).toHaveLength(2)
  })

  it('later polls deliver only new items, oldest first, using the guid or link+title hash', async () => {
    const first = fakeFetch([
      { body: feed, headers: { etag: '"v1"', 'last-modified': 'Wed, 28 Oct 2026 12:00:00 GMT' } },
    ])
    const c1 = (await rss.poll?.(ctx({ extra, fetch: first.f })))?.cursor ?? null
    const second = fakeFetch([{ body: feedNew }])
    const res = await rss.poll?.(ctx({ extra, cursor: c1, fetch: second.f }))
    expect(second.calls[0]?.headers['if-none-match']).toBe('"v1"')
    expect(second.calls[0]?.headers['if-modified-since']).toBe('Wed, 28 Oct 2026 12:00:00 GMT')
    expect(res?.deliveries).toHaveLength(1)
    const events = await rss.normalize(res?.deliveries[0] ?? raw('{}'), conn({ integration: 'rss' }))
    expect(stable(events)).toMatchSnapshot()
    expect(NormalizedEvent.safeParse(events[0]).success).toBe(true)
    expect(events[0]?.dedup_key).toMatch(/^rss:[0-9a-f]{64}$/) // no guid -> sha256(link + title)
  })

  it('a 304 changes nothing', async () => {
    const first = fakeFetch([{ body: feed }])
    const c1 = (await rss.poll?.(ctx({ extra, fetch: first.f })))?.cursor ?? null
    const res = await rss.poll?.(ctx({ extra, cursor: c1, fetch: fakeFetch([{ status: 304 }]).f }))
    expect(res).toMatchObject({ deliveries: [], cursor: c1 })
  })

  it('fails loudly on HTTP errors, junk and oversized feeds', async () => {
    await expect(rss.poll?.(ctx({ extra, fetch: fakeFetch([{ status: 503 }]).f }))).rejects.toThrow(/503/)
    await expect(rss.poll?.(ctx({ extra, fetch: fakeFetch([{ body: 'not xml' }]).f }))).rejects.toThrow()
    await expect(rss.poll?.(ctx({ extra, fetch: fakeFetch([{ body: 'x'.repeat(2_100_000) }]).f }))).rejects.toThrow(
      /2 MB/,
    )
    await expect(rss.poll?.(ctx({ extra: {}, fetch: fakeFetch([]).f }))).rejects.toThrow(/no feed/)
  })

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
    const { f } = fakeFetch([{ status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }])
    await expect(rss.poll?.(ctx({ extra, fetch: f }))).rejects.toThrow(/private/)
  })

  it('never accepts a POST', async () => {
    expect(
      await rss.verify({ headers: {}, rawBody: new Uint8Array(), url: 'x', now: NOW }, { secrets: [], extra: {} }),
    ).toEqual({ ok: false, reason: 'poll_only' })
  })
})

describe('github notifications poller', () => {
  const gh = getIntegration('github')
  const list = fixture('github/fixtures/notifications.json')
  const secrets = { token: 'ghp_exampletoken0000000000000000000000' }

  it('sends the token and conditional headers, and keeps Last-Modified', async () => {
    const { f, calls } = fakeFetch([
      { body: list, headers: { 'last-modified': 'Wed, 28 Oct 2026 14:53:00 GMT', 'x-poll-interval': '60' } },
      { status: 304, headers: { 'x-poll-interval': '120' } },
    ])
    const a = await gh.poll?.(ctx({ secrets, fetch: f }))
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${secrets.token}`)
    expect(a?.deliveries).toHaveLength(4)
    expect(calls[0]?.url).toContain('since=2026-10-28T14%3A00%3A00.000Z') // first poll: last hour only
    const b = await gh.poll?.(ctx({ secrets, cursor: a?.cursor ?? null, fetch: f }))
    expect(calls[1]?.headers['if-modified-since']).toBe('Wed, 28 Oct 2026 14:53:00 GMT')
    expect(b?.deliveries).toEqual([])
    expect(b?.cursor).toBe(a?.cursor)
  })

  it('a 304 is free and X-Poll-Interval is honoured (never below 60 s)', async () => {
    const hi = await gh.poll?.(
      ctx({ secrets, fetch: fakeFetch([{ status: 304, headers: { 'x-poll-interval': '300' } }]).f }),
    )
    const lo = await gh.poll?.(
      ctx({ secrets, fetch: fakeFetch([{ status: 304, headers: { 'x-poll-interval': '5' } }]).f }),
    )
    const none = await gh.poll?.(ctx({ secrets, fetch: fakeFetch([{ status: 304 }]).f }))
    expect(hi?.nextInS).toBe(300)
    expect(lo?.nextInS).toBe(60)
    expect(none?.nextInS).toBe(60)
  })

  it('errors name the status but never the token', async () => {
    await expect(gh.poll?.(ctx({ secrets, fetch: fakeFetch([{ status: 401 }]).f }))).rejects.toThrow(
      'GitHub answered 401',
    )
    await expect(gh.poll?.(ctx({ secrets: {}, fetch: fakeFetch([]).f }))).rejects.toThrow(/no token/)
  })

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

  it('reads every page before moving the cursor, from the newest notification over all of them', async () => {
    const { f, calls } = fakeFetch([
      { body: notes(0), headers: { ...nextTo(2), 'last-modified': 'Wed, 28 Oct 2026 14:53:00 GMT' } },
      { body: notes(1), headers: nextTo(3) },
      { body: notes(2, 10) },
    ])
    const res = await gh.poll?.(
      ctx({ secrets, cursor: JSON.stringify({ since: '2026-10-28T10:00:00.000Z' }), fetch: f }),
    )
    expect(calls.map((c) => c.url.replace(/^.*\?/, ''))).toEqual([
      'per_page=50&since=2026-10-28T10%3A00%3A00.000Z',
      'page=2&per_page=50',
      'page=3&per_page=50',
    ])
    expect(res?.deliveries).toHaveLength(110)
    expect(res?.truncated).toBe(false)
    const c = JSON.parse(res?.cursor ?? '{}')
    expect(c).toEqual({
      since: new Date(NOW - 5 * 60_000).toISOString(),
      lastModified: 'Wed, 28 Oct 2026 14:53:00 GMT',
    })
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

  it('a backlog poll that gets no further back gives up the rest and says some were skipped', async () => {
    const since = '2026-10-28T10:00:00.000Z'
    const at = new Date(NOW - 10_000).toISOString()
    // every page is the same second, which `before` already allows: no progress
    const same = JSON.stringify(Array.from({ length: 50 }, (_v, i) => ({ id: `s${i}`, updated_at: at })))
    const replies = Array.from({ length: 10 }, (_v, i) => ({ body: same, headers: nextTo(i + 2) }))
    const res = await gh.poll?.(
      ctx({ secrets, cursor: JSON.stringify({ since, before: at, top: NOW }), fetch: fakeFetch(replies).f }),
    )
    expect(res?.truncated).toBe(true)
    expect(JSON.parse(res?.cursor ?? '{}')).toEqual({ since: new Date(NOW - 5 * 60_000).toISOString() })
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
    expect(stable(events)).toMatchSnapshot()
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

  it('toggles keep mentions, review requests and failed CI by default, and drop the rest', async () => {
    const toggle = moduleExtras(gh).toggle
    const events = (
      await Promise.all(
        (JSON.parse(list) as unknown[]).map((n) =>
          gh.normalize(raw(JSON.stringify(n), { 'x-talos-poll': 'github' }), conn({ integration: 'github' })),
        ),
      )
    ).flat()
    const defaults = Object.fromEntries(gh.setup.filters.map((f) => [f.key, f.default]))
    const kept = events
      .filter((e) => Object.entries(defaults).every(([k, v]) => toggle?.(k, v, e, conn())))
      .map((e) => e.kind)
    expect(kept).toEqual(['github.review_requested', 'github.mention', 'github.ci_failed'])
  })

  it('webhook deliveries go to webhooks.ts (WP3b): unsigned ones are rejected', async () => {
    const res = await gh.verify(
      { headers: { 'x-github-event': 'push' }, rawBody: new Uint8Array(), url: 'x', now: NOW },
      { secrets: ['s'], extra: {} },
    )
    expect(res).toEqual({ ok: false, reason: 'missing_header' })
    expect(
      await gh.verify({ headers: {}, rawBody: new Uint8Array(), url: 'x', now: NOW }, { secrets: ['s'], extra: {} }),
    ).toEqual({ ok: false, reason: 'poll_only' })
  })
})

it('delivers a new RSS item whose long GUID differs at the end', async () => {
  const rss = getIntegration('rss')
  const prefix = 'https://example.com/posts/' + 'a'.repeat(250)
  const feed = (id: string) => fixture('rss/fixtures/feed.xml').replace('post-2', prefix + id)
  const { f } = fakeFetch([{ body: feed('1') }, { body: feed('2') }])
  const input = ctx({ extra: { feed_url: 'https://example.com/feed' }, fetch: f })
  const first = await rss.poll!(input)
  const second = await rss.poll!({ ...input, cursor: first.cursor })
  expect(second.deliveries).toHaveLength(1)
})

it('keeps old RSS items silent when the first item leaves a long feed', async () => {
  const rss = getIntegration('rss')
  const ids = Array.from({ length: 201 }, (_, i) => i)
  const feed = (ids: number[]) =>
    '<rss version="2.0"><channel><title>Feed</title>' +
    ids.map((id) => '<item><guid>post-' + id + '</guid><title>Post ' + id + '</title></item>').join('') +
    '</channel></rss>'
  const { f } = fakeFetch([{ body: feed(ids) }, { body: feed(ids.slice(1)) }])
  const input = ctx({ extra: { feed_url: 'https://example.com/feed' }, fetch: f })
  const first = await rss.poll!(input)
  const second = await rss.poll!({ ...input, cursor: first.cursor })
  expect(second.deliveries.map((d) => d.json)).toEqual([])
})
