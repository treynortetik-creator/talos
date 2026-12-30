// Jira poller (spec 7.5): the owner's own API token, no admin needed. `GET https://<site>/_edge/tenant_info` -> cloudId,
// then the API gateway `https://api.atlassian.com/ex/jira/<cloudId>` with Basic auth `email:token`:
//   GET  /rest/api/3/myself
//   POST /rest/api/3/search/jql   (enhanced search; `nextPageToken` paging, `expand: "changelog"`)
// The JQL window is relative (`updated >= -Nm`), so no timezone is involved. The first poll only records the cursor.
import { type PollContext, PollNeedsOwner, type PollResult, type RawDelivery } from '../types.ts'

const GATEWAY = 'https://api.atlassian.com/ex/jira'
export const POLL_EVERY_S = 180
const OVERLAP_MS = 5 * 60_000
const PAGE = 50
const MAX_PAGES = 3
// A burst of updates can fill a whole poll (MAX_PAGES x PAGE) without the cursor moving past what the window re-reads.
// Then the poll pages deeper, up to this many pages (1,000 updates) of work, until it reaches something new.
const HARD_MAX_PAGES = 20
// A drain's window keeps this much overlap (clock skew between us and Jira, search-index lag); event dedup absorbs the repeats.
const DRAIN_OVERLAP_MS = 60_000
// wider than what normalize.ts reads: the raw issue is what an agent sees through inbox_raw
const FIELDS = [
  'summary',
  'status',
  'assignee',
  'creator',
  'reporter',
  'issuetype',
  'priority',
  'updated',
  'created',
  'comment',
]

// `drain` is set after a poll that stopped at its page cap with more waiting: the next window starts 1 minute before `since`
// instead of 5, so the cap's worth of updates is not read over and over and the rest is read from where it stopped.
// `drainFrom` is the `since` the drain began at: an issue read late in a drain still gets its changelog and comments from
// the whole drain (the payload's `since`, which normalize.ts filters by, stays back there until a poll ends the drain).
type Cursor = { since: number; cloudId: string; me: string; drain?: true; drainFrom?: number }

/** A typed site as the lower-case host: no spaces, no `https://`, no trailing slash. */
export function cleanSite(raw: string | undefined): string {
  return (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/+$/, '')
}

export function validSite(site: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,60}\.atlassian\.net$/.test(site)
}

function parseCursor(c: string | null): Cursor | null {
  if (!c) return null
  try {
    const j = JSON.parse(c) as Partial<Cursor>
    return typeof j.since === 'number' && typeof j.cloudId === 'string' && typeof j.me === 'string'
      ? (j as Cursor)
      : null
  } catch {
    return null
  }
}

export function jqlFor(sinceMs: number, nowMs: number, overlapMs = OVERLAP_MS): string {
  const minutes = Math.max(1, Math.ceil((nowMs - sinceMs + overlapMs) / 60_000))
  return `(assignee = currentUser() OR watcher = currentUser()) AND updated >= -${minutes}m ORDER BY updated ASC`
}

export async function pollJira(ctx: PollContext): Promise<PollResult> {
  const site = cleanSite(ctx.extra.site)
  const email = (ctx.extra.email ?? '').trim()
  const token = ctx.secrets.token
  if (!validSite(site)) throw new PollNeedsOwner('site must look like yourteam.atlassian.net')
  if (!email || !token) throw new PollNeedsOwner('email or token missing')
  const auth = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`
  const headers = { authorization: auth, accept: 'application/json', 'user-agent': 'talos-app-jira/1' }
  const get = async <T>(url: string, init?: RequestInit): Promise<T> => {
    const res = await ctx.fetch(url, { ...init, signal: AbortSignal.timeout(20_000) })
    if (res.status === 401 || res.status === 403) throw new PollNeedsOwner(`Jira answered ${res.status}`)
    if (!res.ok) throw new Error(`Jira answered ${res.status}`)
    return (await res.json()) as T
  }

  let cur = parseCursor(ctx.cursor)
  if (!cur) {
    // First poll: prove the credentials, learn the ids, and start from now (no backlog).
    const t = await get<{ cloudId?: string }>(`https://${site}/_edge/tenant_info`, {
      headers: { accept: 'application/json' },
    })
    if (typeof t.cloudId !== 'string' || !/^[0-9a-f-]{16,64}$/i.test(t.cloudId))
      throw new Error('could not find the Jira site')
    const me = await get<{ accountId?: string }>(`${GATEWAY}/${t.cloudId}/rest/api/3/myself`, { headers })
    if (typeof me.accountId !== 'string') throw new Error('could not read your Jira account')
    cur = { since: ctx.now, cloudId: t.cloudId, me: me.accountId }
    return { deliveries: [], cursor: JSON.stringify(cur), nextInS: POLL_EVERY_S }
  }

  const deliveries: RawDelivery[] = []
  const enc = new TextEncoder()
  let newest = cur.since
  let pageToken: string | undefined
  let truncated = false
  let fresh = 0 // updates read that are newer than the cursor
  const payloadSince = Math.min(cur.drainFrom ?? cur.since, cur.since) - OVERLAP_MS
  const jql = jqlFor(cur.since, ctx.now, cur.drain ? DRAIN_OVERLAP_MS : OVERLAP_MS)
  for (let page = 0; page < HARD_MAX_PAGES; page++) {
    const body: Record<string, unknown> = {
      jql,
      fields: FIELDS,
      expand: 'changelog',
      maxResults: PAGE,
    }
    if (pageToken) body.nextPageToken = pageToken
    const r = await get<{ issues?: unknown[]; nextPageToken?: string }>(
      `${GATEWAY}/${cur.cloudId}/rest/api/3/search/jql`,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    )
    for (const issue of r.issues ?? []) {
      const payload = { talos: { source: 'poll', site, me: cur.me, since: payloadSince }, issue }
      const upd = Date.parse((issue as { fields?: { updated?: string } }).fields?.updated ?? '')
      if (Number.isFinite(upd) && upd > newest) newest = Math.min(upd, ctx.now)
      if (Number.isFinite(upd) && upd > cur.since) fresh++
      deliveries.push({
        headers: { 'x-talos-poll': 'jira' },
        rawBody: enc.encode(JSON.stringify(payload)),
        json: payload,
        receivedAt: ctx.now,
      })
    }
    pageToken = r.nextPageToken
    if (!pageToken) break
    // Results come oldest first, so what was read is a prefix. At the cap, stop once a cap's worth of updates newer than the
    // cursor was read (the next poll resumes from the newest); if not, the cap was mostly re-read ground, so keep paging.
    if (page >= MAX_PAGES - 1 && fresh >= MAX_PAGES * PAGE) {
      truncated = true
      break
    }
    if (page === HARD_MAX_PAGES - 1) {
      truncated = true
      // Over 1,000 updates in the minute or two the window re-reads. If any newer update was read, the cursor sits at the
      // newest of them and the next poll goes on from there. Only when the whole poll was re-read ground is the cursor stepped
      // past that stretch (and past the overlap) rather than looping forever.
      if (fresh === 0) newest = Math.min(ctx.now, cur.since + DRAIN_OVERLAP_MS + 60_000)
    }
  }
  // Normally the window keeps a 5 minute overlap (event dedup absorbs it). After a truncated poll the next one drains from
  // the cursor with a short overlap. The cursor never moves backward.
  const next: Cursor = { since: Math.max(cur.since, newest), cloudId: cur.cloudId, me: cur.me }
  if (truncated) {
    next.drain = true
    next.drainFrom = Math.min(cur.drainFrom ?? cur.since, cur.since)
  }
  return {
    deliveries,
    cursor: JSON.stringify(next),
    nextInS: POLL_EVERY_S,
    ...(truncated ? { truncated } : {}),
  }
}
