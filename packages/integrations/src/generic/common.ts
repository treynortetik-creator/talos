// Helpers shared by the WP3 normalizers: text cleaning, URL safety, event construction, JSON pointers.
import {
  BODY_MAX_CHARS,
  bodyCutLine,
  HttpsUrl,
  type IntegrationIdT,
  type NormalizedEventT,
  newId,
} from '@talos-app/protocol'
import type { NormalizeConnection, RawDelivery } from '../types.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩]/g

/** Plain text, no control or bidi characters, whitespace collapsed, at most `max` characters. */
export function clean(input: unknown, max: number): string {
  const s = typeof input === 'string' ? input : input == null ? '' : String(input)
  const t = s.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/** Plain text like `clean`, but the line breaks stay (a run of blank lines becomes one), for text the agent reads whole. */
function cleanBody(input: unknown): string {
  const s = typeof input === 'string' ? input : input == null ? '' : String(input)
  return s
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(CONTROL, ' ')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** How much message text an event keeps in `body`. */
export const BODY_TEXT_CHARS = 4000
const SUMMARY_CHARS = 280

/**
 * The event's `body` (#2060): the whole message text up to 4,000 characters, when the 280-character summary cannot hold it. A
 * text that was cut, here or by its source (`sourceCut`: the source's own limit, when the text reached it), ends with a plain
 * marker that says so and where the rest is (`fullAt`). `body_info` carries the same two facts as fields: the bridge cleans the
 * text, which can make it longer, and then writes the marker itself (#2063). Nothing when the summary already says it all.
 */
function bodyOf(p: EventParts): Pick<NormalizedEventT, 'body' | 'body_info'> {
  if (p.body === undefined) return {}
  const full = cleanBody(p.body)
  const over = full.length > BODY_TEXT_CHARS
  const cutAt = over ? BODY_TEXT_CHARS : p.sourceCut
  if (cutAt === undefined && full.replace(/\s+/g, ' ').length <= SUMMARY_CHARS) return {}
  let text = full
  if (over) {
    let end = BODY_TEXT_CHARS
    const last = full.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end-- // not half of a surrogate pair
    text = `${full.slice(0, end).trimEnd()}…`
  }
  const fullAt = clean(p.fullAt, 160) || 'the source'
  if (cutAt !== undefined) text += `\n${bodyCutLine(cutAt, fullAt)}`
  return {
    body: text.slice(0, BODY_MAX_CHARS),
    body_info: { full_at: fullAt, ...(cutAt === undefined ? {} : { cut_at: cutAt }) },
  }
}

/** Only http(s) URLs survive (javascript:, data:, etc. are dropped); the same check the protocol applies. */
export function safeUrl(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined
  const r = HttpsUrl.safeParse(input.trim())
  return r.success ? r.data : undefined
}

export function decodeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

export function parseJson(raw: RawDelivery): unknown {
  if (raw.json !== undefined) return raw.json
  try {
    return JSON.parse(decodeText(raw.rawBody))
  } catch {
    return undefined
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** RFC 6901 pointer lookup. Returns undefined for anything missing or malformed. */
export function getPointer(doc: unknown, pointer: string): unknown {
  if (pointer === '') return doc
  if (!pointer.startsWith('/')) return undefined
  let cur: unknown = doc
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(key)) return undefined
      cur = cur[Number(key)]
    } else if (isRecord(cur) && Object.hasOwn(cur, key)) cur = cur[key]
    else return undefined
  }
  return cur
}

const MAX_ISO_MS = 253_402_300_799_999

/** ISO timestamp from an ISO string, epoch seconds or epoch milliseconds; `fallbackMs` otherwise. */
export function toIso(v: unknown, fallbackMs: number): string {
  let ms: number | undefined
  if (typeof v === 'number' && Number.isFinite(v)) ms = v < 1e12 ? v * 1000 : v
  else if (typeof v === 'string' && v.trim()) {
    const p = Date.parse(v)
    if (!Number.isNaN(p)) ms = p
  }
  // 9999-12-31T23:59:59.999Z: past it `toISOString()` prints a `+YYYYYY` year the protocol's IsoTs refuses.
  if (ms === undefined || ms < 0 || ms > MAX_ISO_MS) ms = fallbackMs
  return new Date(ms).toISOString()
}

export type EventParts = {
  kind: string
  title: string
  summary: string
  /** The whole message or comment text, when the summary holds only its start. See `bodyOf`. */
  body?: unknown
  /** Set when the source already cut `body` at this many characters. */
  sourceCut?: number
  /** Where the full text lives, for the "message cut" line: "Slack, channel C1, ts 1.2". */
  fullAt?: string
  url?: unknown
  actor?: NormalizedEventT['actor']
  ts: string
  priority: NormalizedEventT['priority']
  dedup_key: string
}

/** Builds a NormalizedEvent from a connection and the source-specific parts, clamping every string to its limit. */
export function makeEvent(conn: NormalizeConnection, source: IntegrationIdT, p: EventParts): NormalizedEventT {
  const title = clean(p.title, 200) || '(untitled)'
  const url = safeUrl(p.url)
  const actor: NormalizedEventT['actor'] = {}
  if (p.actor?.name) actor.name = clean(p.actor.name, 120)
  if (p.actor?.id) actor.id = clean(p.actor.id, 120)
  if (p.actor?.email) actor.email = clean(p.actor.email, 200)
  return {
    id: newId('e'),
    source,
    connection: conn.id,
    kind: p.kind,
    title,
    summary: clean(p.summary, 280) || title,
    ...bodyOf(p),
    ...(url ? { url } : {}),
    actor,
    ts: p.ts,
    thread: conn.thread,
    work: conn.work,
    priority: p.priority,
    dedup_key: p.dedup_key.slice(0, 300),
  }
}

/** "Alex Example <alex@example.com>" -> { name, email }. */
export function parseAddress(from: string): { name?: string; email?: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(from)
  if (m) {
    const name = (m[1] ?? '').trim()
    const email = (m[2] ?? '').trim()
    return { ...(name ? { name } : {}), ...(email ? { email } : {}) }
  }
  const bare = from.trim()
  return /^[^\s@]+@[^\s@]+$/.test(bare) ? { email: bare } : bare ? { name: bare } : {}
}

/**
 * Optional extras a module may carry beyond `IntegrationModule` (the interface is a frozen seam). The relay reads them
 * through `moduleExtras()` and works without them.
 */
/** A sibling connection as `siblingExtra` sees it: when it was made (Unix ms). */
export type SiblingConnection = NormalizeConnection & { createdAt: number }

export interface ModuleExtras {
  /** Per-connection toggle (a `setup.filters` key). Return false to drop `event` while that toggle is `enabled`/disabled. */
  toggle?(key: string, enabled: boolean, event: NormalizedEventT, conn: NormalizeConnection): boolean
  /** A JSON body for the connection "Test" button. Only for push-style modules the relay can sign for. */
  sample?(conn: NormalizeConnection): Record<string, unknown>
  /**
   * Runs after verification, before the pre-filter: what this delivery teaches the connection about itself (`extra` keys,
   * merged into the stored extra before the pre-filter runs), or a refusal with its own reason (`refuse`, recorded as the
   * delivery's reason in Recent deliveries; 200, nothing stored), or a hold with its own reason (`hold`: the relay stores the
   * delivery unprocessed and replays it once the module no longer asks to hold it; bounded in count and age by the relay).
   * Slack: a bot connection learns its bot user id from its first event and refuses another bot's events after that.
   */
  learn?(
    raw: RawDelivery,
    conn: NormalizeConnection,
  ): { extra: Record<string, string> } | { refuse: string } | { hold: string } | null
  /**
   * Values from the connection's siblings (the other connections of the same integration) that it needs to see, merged
   * into its `extra` whenever the relay hands it to `prefilter`/`normalize`. Slack: the owner's connection gets the bot
   * user ids of the bot connections, so it drops what the agents' bots say.
   */
  siblingExtra?(conn: NormalizeConnection, siblings: SiblingConnection[], now: number): Record<string, string>
  /** A non-JSON acknowledgement (Salesforce wants a SOAP `<Ack>true</Ack>`). */
  ack?(): { contentType: string; body: string }
  /**
   * Name of the secret wizard field (`setup.connect` key, stored encrypted in creds) that holds the VENDOR's signing
   * secret. When set, the relay verifies with that value instead of its own generated `whsec_` (Slack, Zoom, Stripe).
   */
  verifySecretField?: string
  /**
   * One-time provisioning at the end of setup (Linear, Calendly): registers the webhook with the vendor using the key the
   * owner pasted, then the relay forgets the key (`forget` lists the secret fields to delete from the stored credentials).
   * `secret` is the connection's own signing secret; `hookUrl` is the public endpoint. `extra` in the answer
   * is what the vendor told about the owner (Linear: whose key it is), stored with the plain settings. Never throws.
   */
  provision?(args: {
    fetch: typeof fetch
    hookUrl: string
    secret: string
    secrets: Record<string, string>
    extra: Record<string, string>
  }): Promise<{ ok: boolean; error?: string; forget: string[]; extra?: Record<string, string> }>
  /** True when the module's Apps Script trades a one-time claim code for the signing secret (`POST .../claim`). */
  claim?: boolean
}
