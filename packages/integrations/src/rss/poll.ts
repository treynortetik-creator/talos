// RSS poller: conditional GET (ETag / Last-Modified), first poll marks everything seen (spec 7.5).
import { isBlockedHost, isBlockedHostname, normalizeHost } from '@talos-app/protocol'
import { sha256Hex } from '../standard-webhooks.ts'
import { type PollContext, PollNeedsOwner, type PollResult, type RawDelivery } from '../types.ts'
import { itemKey, type RssItem } from './normalize.ts'
import { assertPublicAddresses, guardedFetch } from './ssrf.ts'

const MAX_FEED_BYTES = 2_000_000
const MAX_REDIRECTS = 3
const MAX_DELIVERIES = 200
const MAX_SEEN = 1000
const EVERY_S = 1800

/** Characters kept of a key's SHA-256 in `Cursor.older`: 48 bits, so a chance match is out of reach for any 2 MB feed. */
const MARK_CHARS = 12

/**
 * `seen`: the keys of known items, at most MAX_SEEN. `older`: the feed's other known items, as one string of fixed-width marks.
 * Nothing known may be dropped while the feed still lists it: it would come back as a new post.
 * Before `version` 3 an Atom post was known by its link and title, not by its `id`.
 */
type Cursor = { version?: 2 | 3; etag?: string; lastModified?: string; seen: string[]; older?: string }
type Entry = { key: string; item: RssItem }

const mark = (key: string) => sha256Hex(key).slice(0, MARK_CHARS)

/** The relay fetches a URL the owner typed. Refuse loopback, private and metadata hosts (literal IPs and obvious names). */
export function assertPublicFeedUrl(raw: string): URL {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error('feed address is not a URL')
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('feed address must be http(s)')
  if (u.username || u.password) throw new Error('feed address must not contain credentials')
  // normalizeHost drops brackets and trailing dots, so `localhost.` and `127.0.0.1.` are judged as what they are
  const host = normalizeHost(u.hostname)
  if (isBlockedHostname(host) || isBlockedHost(host)) throw new Error('feed address points at a private host')
  return u
}

function parseCursor(c: string | null): Cursor | null {
  if (!c) return null
  try {
    const j = JSON.parse(c) as Cursor
    return Array.isArray(j.seen) ? j : null
  } catch {
    return null
  }
}

/** Production uses the guarded fetch (addresses checked at connect time). An injected fetch is a test double: resolve first. */
async function fetchFeed(ctx: PollContext, url: URL, cursor: Cursor | null): Promise<Response> {
  const doFetch = ctx.fetch === globalThis.fetch ? guardedFetch : ctx.fetch
  let target = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (ctx.resolve) {
      const host = target.hostname.replace(/^\[|\]$/g, '')
      assertPublicAddresses(await ctx.resolve(host))
    }
    const headers: Record<string, string> = {
      accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5',
      'user-agent': 'talos-app-rss/1',
    }
    if (cursor?.etag) headers['if-none-match'] = cursor.etag
    if (cursor?.lastModified) headers['if-modified-since'] = cursor.lastModified
    const res = await doFetch(target.toString(), { headers, redirect: 'manual', signal: AbortSignal.timeout(15_000) })
    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      const loc = res.headers.get('location')
      if (!loc) throw new Error(`feed redirected without a location (${res.status})`)
      target = assertPublicFeedUrl(new URL(loc, target).toString())
      continue
    }
    return res
  }
  throw new Error('feed redirected too many times')
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) return await res.text()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_FEED_BYTES) {
      await reader.cancel()
      throw new Error('feed is larger than 2 MB')
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

/**
 * Each item once, newest first by date. An item without a date stays next to its neighbour in the feed; a feed with no dates
 * at all keeps its own order (newest first by custom). Only the sending order depends on this, never what counts as new.
 */
function newestFirst(items: RssItem[]): Entry[] {
  const byKey = new Map<string, Entry>()
  for (const item of items) {
    const key = itemKey(item)
    if (!byKey.has(key)) byKey.set(key, { key, item })
  }
  const entries = [...byKey.values()]
  let at = Date.parse(entries.find((e) => e.item.isoDate)?.item.isoDate ?? '') || 0
  const dated = entries.map((entry) => {
    if (entry.item.isoDate) at = Date.parse(entry.item.isoDate)
    return { entry, at }
  })
  return dated.sort((a, b) => b.at - a.at).map((d) => d.entry)
}

function unseen(entries: Entry[], prev: Cursor): Entry[] {
  const seen = new Set(prev.seen)
  const older = new Set<string>()
  for (let i = 0; i < (prev.older?.length ?? 0); i += MARK_CHARS) older.add(prev.older?.slice(i, i + MARK_CHARS) ?? '')
  const known = (key: string) => seen.has(key) || (older.size > 0 && older.has(mark(key)))
  return entries.filter(({ key, item }) => {
    if (known(key)) return false
    if (known(itemKey({ ...item, guid: '' }))) return false
    // Old cursors stored only the first 250 characters. Recognize that baseline once.
    return prev.version !== undefined || !item.guid || !seen.has(`rss:${item.guid.slice(0, 250)}`)
  })
}

export async function pollRss(ctx: PollContext): Promise<PollResult> {
  const feedUrl = ctx.extra.feed_url
  if (!feedUrl) throw new PollNeedsOwner('no feed address set')
  const url = assertPublicFeedUrl(feedUrl)
  const prev = parseCursor(ctx.cursor)
  const res = await fetchFeed(ctx, url, prev)
  if (res.status === 304 && prev) return { deliveries: [], cursor: ctx.cursor, nextInS: EVERY_S }
  if (res.status === 401 || res.status === 403) throw new PollNeedsOwner(`feed answered ${res.status}`)
  if (!res.ok) throw new Error(`feed answered ${res.status}`)
  const xml = await readCapped(res)
  const { default: Parser } = await import('rss-parser')
  const feed = await new Parser().parseString(xml)
  const items: RssItem[] = (feed.items ?? []).map((i) => ({
    ...(i.guid ? { guid: i.guid } : typeof i.id === 'string' && i.id ? { guid: i.id } : {}),
    ...(i.title ? { title: i.title } : {}),
    ...(i.link ? { link: i.link } : {}),
    ...((i.contentSnippet ?? i.content) ? { summary: i.contentSnippet ?? i.content } : {}),
    ...(i.isoDate ? { isoDate: i.isoDate } : {}),
    ...((i.creator ?? i.author) ? { author: i.creator ?? i.author } : {}),
    ...(feed.title ? { feed: feed.title } : {}),
  }))
  const entries = newestFirst(items)
  const fresh = prev ? unseen(entries, prev) : []
  // The oldest go out first; the rest stay unknown and wait for the next poll.
  const batch = fresh.slice(-MAX_DELIVERIES)
  const held = new Set(fresh.slice(0, -MAX_DELIVERIES))
  const pending = held.size > 0
  const known = entries.filter((e) => !held.has(e)).map((e) => e.key)
  // Keep the entire current baseline, plus recent history when space permits.
  const seen = new Set(known.slice(0, MAX_SEEN))
  for (const key of prev?.seen ?? []) {
    if (seen.size >= MAX_SEEN) break
    seen.add(key)
  }
  const older = known.slice(MAX_SEEN).map(mark).join('')
  const cursor: Cursor = {
    version: 3,
    seen: [...seen],
    ...(older ? { older } : {}),
    // Fetch the full feed again if the delivery limit left unseen items behind.
    ...(!pending && res.headers.get('etag') ? { etag: res.headers.get('etag') as string } : {}),
    ...(!pending && res.headers.get('last-modified')
      ? { lastModified: res.headers.get('last-modified') as string }
      : {}),
  }
  const enc = new TextEncoder()
  const deliveries: RawDelivery[] = batch.reverse().map(({ item: i }) => ({
    headers: { 'x-talos-poll': 'rss' },
    rawBody: enc.encode(JSON.stringify(i)),
    json: i,
    receivedAt: ctx.now,
  }))
  return { deliveries, cursor: JSON.stringify(cursor), nextInS: EVERY_S, ...(pending ? { truncated: true } : {}) }
}
