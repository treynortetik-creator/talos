import { describe, expect, it } from 'vitest'
import { getIntegration } from '../../src/index.ts'
import { pollJira } from '../../src/jira/poll.ts'
import type { PollContext, RawDelivery } from '../../src/types.ts'
import { conn } from '../wp3/helpers.ts'

// A fake Jira: `POST /search/jql` evaluates `updated >= -Nm ... ORDER BY updated ASC` over a fixed list of issues, with
// `nextPageToken` as an offset. The window start is floored to the minute, as Jira compares dates to the minute.
const T0 = Date.parse('2026-11-20T10:00:00.000Z')
const CLOUD = 'abcdef0123456789abcdef0123456789'

type Issue = {
  key: string
  updated: number
  /** More of the issue body (changelog, comments), as Jira returns it. */
  more?: Record<string, unknown>
  /** The search index shows it only from this time on (index lag). */
  visibleAt?: number
}

function fakeJira(issues: Issue[], clock: { now: number }): { fetch: typeof fetch; searches: () => number } {
  let searches = 0
  const f = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 })
    if (url.endsWith('/_edge/tenant_info')) return json({ cloudId: CLOUD })
    if (url.endsWith('/myself')) return json({ accountId: 'acct-me' })
    searches++
    const body = JSON.parse(String(init?.body)) as { jql: string; nextPageToken?: string; maxResults: number }
    const minutes = Number(/updated >= -(\d+)m/.exec(body.jql)?.[1])
    const start = Math.floor((clock.now - minutes * 60_000) / 60_000) * 60_000
    const hits = issues
      .filter((i) => i.updated >= start && i.updated <= clock.now && (i.visibleAt ?? 0) <= clock.now)
      .sort((a, b) => a.updated - b.updated)
    const from = body.nextPageToken ? Number(body.nextPageToken) : 0
    const page = hits.slice(from, from + body.maxResults)
    const more = from + body.maxResults < hits.length
    return json({
      issues: page.map((i) => ({
        key: i.key,
        fields: { summary: 'Example', updated: new Date(i.updated).toISOString(), ...(i.more?.fields as object) },
        ...(i.more?.changelog ? { changelog: i.more.changelog } : {}),
      })),
      ...(more ? { nextPageToken: String(from + body.maxResults) } : {}),
    })
  }
  return { fetch: f as typeof fetch, searches: () => searches }
}

/** Polls every 180 s from the first poll until `count` polls ran; returns the keys delivered, per poll. */
async function drive(
  issues: Issue[],
  polls: number,
): Promise<{ keys: string[][]; truncated: boolean[]; cursors: string[]; raws: RawDelivery[] }> {
  const clock = { now: T0 }
  const api = fakeJira(issues, clock)
  const ctx = (cursor: string | null): PollContext => ({
    cursor,
    secrets: { token: 'tok' },
    extra: { site: 'team.atlassian.net', email: 'a@example.com' },
    now: clock.now,
    fetch: api.fetch,
  })
  let r = await pollJira(ctx(null))
  const keys: string[][] = []
  const truncated: boolean[] = []
  const cursors: string[] = []
  const raws: RawDelivery[] = []
  for (let i = 0; i < polls; i++) {
    clock.now += 180_000
    r = await pollJira(ctx(r.cursor))
    keys.push(r.deliveries.map((d) => (d.json as { issue: { key: string } }).issue.key))
    truncated.push(r.truncated === true)
    raws.push(...r.deliveries)
    cursors.push(r.cursor ?? '')
  }
  return { keys, truncated, cursors, raws }
}

const burst = (n: number, spreadMs: number): Issue[] =>
  Array.from({ length: n }, (_, i) => ({ key: `ABC-${i + 1}`, updated: T0 + 1_000 + Math.floor((i * spreadMs) / n) }))

describe("jira poll: a burst over one poll's page cap is read over the next polls", () => {
  it('400 updates inside one 5 minute window are all delivered, and the cursor keeps moving', async () => {
    const issues = burst(400, 240_000)
    const { keys, cursors } = await drive(issues, 12)
    const seen = new Set(keys.flat())
    expect([...seen].sort()).toEqual(issues.map((i) => i.key).sort())
    // It finishes: later polls are quiet apart from the overlap, and the cursor stops being a drain.
    expect(JSON.parse(cursors.at(-1) ?? '{}').drain).toBeUndefined()
    const sinces = cursors.map((c) => (JSON.parse(c) as { since: number }).since)
    for (let i = 1; i < sinces.length; i++) expect(sinces[i]).toBeGreaterThanOrEqual(sinces[i - 1] ?? 0)
  })
  it('400 updates inside one minute (more than one poll can page) are all delivered too', async () => {
    const issues = burst(400, 50_000)
    const { keys } = await drive(issues, 12)
    expect([...new Set(keys.flat())].sort()).toEqual(issues.map((i) => i.key).sort())
  })
  it('a drain reaches the last issue in a bounded number of polls and then reports nothing truncated', async () => {
    const issues = burst(400, 240_000)
    const { keys, truncated } = await drive(issues, 12)
    const last = keys.findIndex((k) => k.includes('ABC-400'))
    expect(last).toBeGreaterThanOrEqual(0)
    expect(last).toBeLessThanOrEqual(4)
    expect(truncated.slice(0, 1)).toEqual([true])
    expect(truncated.at(-1)).toBe(false)
  })
  it('over 1,000 updates in one minute still moves the cursor on (reported truncated, never a loop)', async () => {
    const { cursors, truncated } = await drive(burst(1200, 50_000), 14)
    expect(truncated[0]).toBe(true)
    const sinces = cursors.map((c) => (JSON.parse(c) as { since: number }).since)
    expect(sinces[1]).toBeGreaterThan(sinces[0] ?? 0)
    expect(truncated.at(-1)).toBe(false)
  })
  it('a quiet poll after a small burst behaves as before (no drain flag, no truncation)', async () => {
    const { keys, truncated, cursors } = await drive(burst(20, 60_000), 3)
    expect(keys[0]).toHaveLength(20)
    expect(truncated).toEqual([false, false, false])
    expect(JSON.parse(cursors[0] ?? '{}').drain).toBeUndefined()
  })
  it('an issue read late in a drain still gets its earlier status change (the payload since stays back at the drain start)', async () => {
    const at = (min: number) => T0 + min * 60_000
    const iso = (ms: number) => new Date(ms).toISOString()
    const author = { accountId: 'acct-pat', displayName: 'Pat Example' }
    const x: Issue = {
      key: 'ABC-X',
      updated: at(8), // the comment is its latest update
      more: {
        fields: { comment: { comments: [{ id: '7', created: iso(at(8)), author, body: 'later comment' }] } },
        changelog: {
          histories: [
            {
              id: '5',
              created: iso(at(1)),
              author,
              items: [{ field: 'status', fromString: 'To Do', toString: 'Done' }],
            },
          ],
        },
      },
    }
    const { raws } = await drive([...burst(1000, 600_000), x], 16)
    const delivered = raws.filter((d) => (d.json as { issue: { key: string } }).issue.key === 'ABC-X')
    expect(delivered.length).toBeGreaterThan(0)
    const jira = getIntegration('jira')
    const cn = conn({ integration: 'jira', extra: { site: 'team.atlassian.net' } })
    const events = (await Promise.all(delivered.map((d) => jira.normalize(d, cn)))).flat()
    expect(events.map((e) => e.kind)).toContain('jira.status')
    expect(events.map((e) => e.kind)).toContain('jira.comment')
  })
  it('an update that shows up in the index 30 s behind the cursor mid-drain is still read (the drain keeps 1 minute of overlap)', async () => {
    const late: Issue = { key: 'ABC-LATE', updated: T0 + 58_000, visibleAt: T0 + 181_000 }
    const { keys, cursors } = await drive([...burst(1000, 600_000), late], 14)
    expect(keys.flat()).toContain('ABC-LATE')
    expect(JSON.parse(cursors[0] ?? '{}').drainFrom).toBe(T0)
  })
  it('a drain whose window re-reads 900 issues just behind the cursor keeps the cursor at the newest update it read, not a step past it', async () => {
    const S = T0 + 630_000 // the cursor, 10:10:30
    const reread: Issue[] = Array.from({ length: 900 }, (_v, i) => ({
      key: `ABC-${i + 1}`,
      updated: S - 55_000 + i * 60,
    }))
    const fresh: Issue[] = Array.from({ length: 300 }, (_v, i) => ({
      key: `ABC-${1000 + i}`,
      updated: S + 1_000 + i * 190,
    }))
    const clock = { now: S + 60_000 }
    const api = fakeJira([...reread, ...fresh], clock)
    const cursor = JSON.stringify({ since: S, cloudId: CLOUD, me: 'acct-me', drain: true, drainFrom: S - 60_000 })
    const r = await pollJira({
      cursor,
      secrets: { token: 'tok' },
      extra: { site: 'team.atlassian.net', email: 'a@example.com' },
      now: clock.now,
      fetch: api.fetch,
    })
    // 900 re-read + 100 newer fill the 1,000 the poll may read: the cursor is the 100th newer one, and the other 200 are read next
    const keys = r.deliveries.map((d) => (d.json as { issue: { key: string } }).issue.key)
    expect(keys).toHaveLength(1000)
    expect(keys).toContain('ABC-1099')
    expect(keys).not.toContain('ABC-1100')
    expect(r.truncated).toBe(true)
    expect((JSON.parse(r.cursor ?? '{}') as { since: number }).since).toBe(S + 1_000 + 99 * 190)
  })
})
