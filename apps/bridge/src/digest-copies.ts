// Copies of the events a quiet-window digest listed (#2064). A digest line names each item by its id so the agent can fetch
// it with `inbox_raw`; the relay may no longer have the payload (a work passthrough row is deleted once this Mac acks the
// digest), so the bridge keeps the event itself: title, summary, full text (#2060), sender, link. Work items are kept for
// within a day while your computer is running (the cleanup runs every few hours, so a sleeping computer deletes late); your own
// connections' items for seven days. At most 1,000, oldest first out.
import { BODY_MAX_CHARS, EventId, type NormalizedEventT, sanitizeExternal } from '@talos-app/protocol'
import { z } from 'zod'
import { eventText } from './event-text.ts'

export const COPY_PREFIX = 'digest-event/'
export const COPY_TTL_MS = 7 * 24 * 3600_000 // an owner copy (work false)
// A work copy should be gone within a day while the computer is running. The bridge's own cleanup (PRUNE_EVERY_MS, 6 h, checked
// at each poll) is what deletes it, so the copy's life is 17 h: 17 h plus 6 h until the next cleanup leaves an hour for the poll
// interval.
export const WORK_TTL_MS = 17 * 3600_000
export const COPY_MAX = 1000
const SWEEP_EVERY_MS = 3600_000
const SWEEP_KEY = 'digest-event-sweep'

/** The four key-value calls of the history store; named here so this file (and a relay test) need not load the store. */
type Kv = {
  kvGet(key: string): string | undefined
  kvSet(key: string, value: string): void
  kvDelete(key: string): void
  kvKeys(prefix: string): string[]
}

const Stored = z.object({
  received_at: z.number(),
  event: z.object({
    id: z.string(),
    source: z.string(),
    connection: z.string(),
    kind: z.string(),
    title: z.string(),
    summary: z.string(),
    body: z.string().optional(),
    body_info: z.object({ full_at: z.string(), cut_at: z.number().optional() }).optional(),
    url: z.string().optional(),
    actor: z.object({ name: z.string().optional(), id: z.string().optional(), email: z.string().optional() }),
    ts: z.string(),
    thread: z.string(),
    work: z.boolean(),
    priority: z.string(),
  }),
})
export type DigestCopy = z.infer<typeof Stored>['event']

/** The relay's own notes in a digest ("+N more", "could not be read") carry fresh ids that name nothing to fetch. */
export const isSystemNote = (e: { dedup_key: string }): boolean => e.dedup_key.startsWith('system:')

const read = (raw: string | undefined) => {
  if (raw === undefined) return undefined
  try {
    const v = Stored.safeParse(JSON.parse(raw))
    return v.success ? v.data : undefined
  } catch {
    return undefined
  }
}

/** Keeps a copy of each listed event; returns the ids that are kept. Never throws: an event that cannot be kept is left out of the set. */
export function keepDigestEvents(kv: Kv, now: number, events: NormalizedEventT[]): Set<string> {
  const kept = new Set<string>()
  for (const e of events) {
    if (isSystemNote(e) || !EventId.safeParse(e.id).success) continue
    try {
      const key = `${COPY_PREFIX}${e.id}`
      const had = read(kv.kvGet(key))
      const event: DigestCopy = {
        id: e.id,
        source: e.source,
        connection: e.connection,
        kind: e.kind,
        title: e.title,
        summary: e.summary,
        ...(e.body ? { body: e.body, ...(e.body_info ? { body_info: e.body_info } : {}) } : {}),
        ...(e.url ? { url: e.url } : {}),
        actor: e.actor,
        ts: e.ts,
        thread: e.thread,
        work: e.work,
        priority: e.priority,
      }
      // a digest sent again keeps its first time: it never gives an event a longer life
      kv.kvSet(key, JSON.stringify({ received_at: had?.received_at ?? now, event }))
      kept.add(e.id)
    } catch {
      // not kept: the digest line says so
    }
  }
  try {
    prune(kv, now)
  } catch {
    // a failed sweep only leaves old copies for the next one
  }
  return kept
}

const ttlOf = (work: boolean) => (work ? WORK_TTL_MS : COPY_TTL_MS)
// A clock stepped back a little (a time sync on wake) must not lose a copy that may be the only one left; a bigger jump back
// expires it, so a copy never outlives a clock that moves.
// inbox_raw's cap for a rendered copy: the text up to its own cap, plus the header lines (a 2,000-character link at most)
export const COPY_RENDER_MAX_CHARS = BODY_MAX_CHARS + 3000
export const CLOCK_SKEW_MS = 10 * 60_000
/** Past its life, or stamped more than CLOCK_SKEW_MS in the future (the clock was set back). */
const expired = (now: number, r: { received_at: number; event: { work: boolean } }) =>
  now + CLOCK_SKEW_MS < r.received_at || now - r.received_at >= ttlOf(r.event.work)

/** Sweeps every time it is called (the bridge's cleanup calls it): copies past their own life go, then the 1,000 cap. */
export function pruneDigestCopies(
  kv: Kv,
  now: number,
  log?: { warn(msg: string, fields?: Record<string, unknown>): void },
) {
  try {
    sweep(kv, now, true)
  } catch (e) {
    // its own try: a failed sweep must not stop the rest of the bridge's cleanup
    log?.warn('digest copy prune failed', { error: (e as Error).message })
  }
}

function prune(kv: Kv, now: number) {
  sweep(kv, now, false)
}

function sweep(kv: Kv, now: number, always: boolean) {
  const keys = kv.kvKeys(COPY_PREFIX)
  const last = Number(kv.kvGet(SWEEP_KEY))
  const due = always || !Number.isFinite(last) || now - last >= SWEEP_EVERY_MS || now < last
  if (keys.length <= COPY_MAX && !due) return
  kv.kvSet(SWEEP_KEY, String(now))
  const live: Array<{ key: string; at: number }> = []
  for (const key of keys) {
    const r = read(kv.kvGet(key))
    if (!r || expired(now, r)) kv.kvDelete(key)
    else live.push({ key, at: r.received_at })
  }
  if (live.length <= COPY_MAX) return
  live.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1))
  for (const x of live.slice(0, live.length - COPY_MAX)) kv.kvDelete(x.key)
}

/** The kept copy of an event, or undefined when there is none or it is past its life (a day for work, seven days otherwise). */
export function findDigestCopy(kv: Kv, now: number, eventId: string): DigestCopy | undefined {
  if (!EventId.safeParse(eventId).success) return undefined
  const key = `${COPY_PREFIX}${eventId}`
  const r = read(kv.kvGet(key))
  if (!r) return undefined
  if (expired(now, r)) {
    kv.kvDelete(key)
    return undefined
  }
  return r.event
}

/**
 * A kept copy as plain labelled lines (not JSON, so newlines in the text stay newlines): title, sender, time, link, then the
 * text. The header and the text are cleaned and capped here, each to its own share of COPY_RENDER_MAX_CHARS, so neither can push
 * the other out. A text that was cut is said by `eventText(c).note`, which the caller gives to `wrapExternal`.
 */
export function renderDigestCopy(c: DigestCopy): string {
  // one line per label: a line break inside a field must not start a second, forged label
  const line = (v: string) => v.replace(/[\r\n\u2028\u2029]+/g, ' ')
  const who = [c.actor.name, c.actor.email ?? c.actor.id].filter(Boolean).map((v) => line(v as string))
  const header = [
    `Title: ${line(c.title)}`,
    `From: ${who.length ? who.join(' ') : 'unknown'}`,
    `When: ${line(c.ts)}`,
    ...(c.url ? [`Link: ${line(c.url)}`] : []),
  ].join('\n')
  const headerMax = COPY_RENDER_MAX_CHARS - BODY_MAX_CHARS - 2 // the blank line between them
  return `${sanitizeExternal(header, headerMax)}\n\n${sanitizeExternal(eventText(c).text, BODY_MAX_CHARS)}`
}
