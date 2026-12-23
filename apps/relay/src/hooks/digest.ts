// Quiet-window digest (spec 7.4): events collected during the window go to the Mac as one `hook.digest` (one
// notification) and the phone gets one "Overnight: n items" push for those that would ring by day.
// `GET /bridge/digest` serves the same list on demand.
import type { IntegrationIdT, NormalizedEventT } from '@talos-app/protocol'
import { newId } from '@talos-app/protocol'
import { frame, quietNow, ringsByDay } from './route.ts'
import { DAY_MS, type EventRow, type HooksRuntime, eventOf as openEventRow, passthroughHoldMs } from './types.ts'

const MAX_DIGEST_EVENTS = 200
/** Serialized bytes of events in one digest: well under the 256 KiB frame limit, leaving room for the thread counts. */
const DIGEST_EVENT_BYTES = 180 * 1024

/** The stored event with the row's current priority: the app may have promoted or demoted it since it was stored. */
const eventOf = (rt: HooksRuntime, row: EventRow, withBody = false): NormalizedEventT => {
  // The digest lists one line an event (the title): the whole message text would only use up its byte budget. A passthrough
  // (work) row is the exception in a frame for the Mac: the relay deletes it once the Mac acks, so the Mac keeps the text (#2064).
  // An owner row can still be fetched from the relay, so it stays off. `GET /bridge/digest` never asks for it.
  const { body, body_info, ...event } = openEventRow(rt, row)
  const text = withBody && row.passthrough === 1 && body ? { body, ...(body_info ? { body_info } : {}) } : {}
  return { ...event, ...text, priority: row.priority }
}

const BAND: Record<string, number> = { high: 0, normal: 1, low: 2 }

/**
 * Priority first, never dropping a high-priority item: high, then normal, then low, newest first within a band, up to
 * the frame's 200 cap (one slot is kept for the "+N more" line when anything is left out). Output is chronological.
 * `rows` are the rows the events came from (the left-out ones are not among them).
 */
function pickDigestEvents(
  rt: HooksRuntime,
  rows: EventRow[],
  max: number,
  withBody: boolean,
): { events: NormalizedEventT[]; rows: EventRow[] } {
  const sizes = rows.map((r) => Buffer.byteLength(JSON.stringify(eventOf(rt, r, withBody))) + 1)
  if (rows.length <= max && sizes.reduce((a, b) => a + b, 0) <= DIGEST_EVENT_BYTES)
    return { events: rows.map((r) => eventOf(rt, r, withBody)), rows }
  const ranked = rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (BAND[a.r.priority] ?? 2) - (BAND[b.r.priority] ?? 2) || b.i - a.i)
  // Fill by priority until the count or the byte budget is reached. The budget keeps the whole frame under the Mac's
  // 256 KiB limit; a frame over it is refused unparseable (no id to ack) and would be resent forever.
  let used = 0
  let n = 0
  while (n < ranked.length && n < max - 1) {
    const size = sizes[(ranked[n] as { i: number }).i] as number
    if (used + size > DIGEST_EVENT_BYTES) break
    used += size
    n++
  }
  const take = ranked.slice(0, n).sort((a, b) => a.i - b.i)
  const left = ranked.slice(n)
  const chosen = take.map((x) => eventOf(rt, x.r, withBody))
  const first = eventOf(rt, left[0]?.r as EventRow)
  const count = left.length
  // Name the band only when every left-out row is in it: a deferred high-priority row must not be called low priority.
  const bands = new Set(left.map((x) => x.r.priority))
  const only = bands.size === 1 ? [...bands][0] : undefined
  const more: NormalizedEventT = {
    id: newId('e'),
    source: first.source,
    connection: first.connection,
    kind: 'generic.event',
    title: `+${count} more ${only ? `${only}-priority ` : ''}items`,
    summary: `${count} more items arrived during the quiet window and are not listed here. They are in the Inbox and come in the next digest.`,
    actor: { name: 'Talos' },
    ts: rt.iso(rt.now()),
    thread: first.thread,
    work: left.some((x) => x.r.work === 1),
    priority: 'low',
    dedup_key: `system:digest_more:${rt.now()}`,
  }
  return { events: [...chosen, more], rows: take.map((x) => x.r) }
}

function unreadableNote(rt: HooksRuntime, bad: EventRow, count: number): NormalizedEventT {
  const items = count === 1 ? '1 item' : `${count} items`
  return {
    id: newId('e'),
    source: bad.integration,
    connection: bad.conn_id,
    kind: 'generic.event',
    title: `${items} could not be read`,
    summary: `${items} from the quiet window could not be read and ${count === 1 ? 'is' : 'are'} not listed here.`,
    actor: { name: 'Talos' },
    ts: rt.iso(rt.now()),
    thread: bad.thread,
    work: false,
    priority: 'low',
    dedup_key: `system:digest_unreadable:${rt.now()}`,
  }
}

type DigestBody = {
  window: { start: string; end: string }
  threads: Array<{ thread_id: string; counts: Partial<Record<IntegrationIdT, number>> }>
  events: NormalizedEventT[]
}

/** The digest body for a list of rows (`GET /bridge/digest`): thread counts cover every row, listed or not. */
export function buildDigestBody(
  rt: HooksRuntime,
  rows: EventRow[],
  window: { start: number; end: number },
): DigestBody {
  return planDigest(rt, rows, window, 'all').body
}

/**
 * The body plus the rows it accounts for: those it lists and the unreadable ones its note reports. Rows left out for the
 * count or byte cap are not covered: they stay pending and go in the next digest. With `counts: 'covered'` the thread
 * counts cover only those rows, so the next digest does not count the left-out ones twice.
 */
export function planDigest(
  rt: HooksRuntime,
  rows: EventRow[],
  window: { start: number; end: number },
  counts: 'all' | 'covered',
  withBody = false,
): { body: DigestBody; covered: EventRow[] } {
  // A row that no longer opens is reported and left out; it must not stop the digest the other rows ride in. The digest
  // says how many were left out, in one more event (a slot is kept for it), so the Mac and the owner can tell.
  const total = rows.length
  let firstBad: EventRow | undefined
  const bad: EventRow[] = []
  rows = rows.filter((r) => {
    try {
      eventOf(rt, r)
      return true
    } catch (err) {
      firstBad ??= r
      bad.push(r)
      rt.services.log.error(
        { event: r.event_id, err: err instanceof Error ? err.name : 'error' },
        'hook event unreadable; left out of the digest',
      )
      return false
    }
  })
  const unreadable = total - rows.length
  const picked = pickDigestEvents(rt, rows, unreadable > 0 ? MAX_DIGEST_EVENTS - 1 : MAX_DIGEST_EVENTS, withBody)
  const events = picked.events
  if (firstBad) events.push(unreadableNote(rt, firstBad, unreadable))
  const byThread = new Map<string, Partial<Record<IntegrationIdT, number>>>()
  for (const r of counts === 'all' ? rows : picked.rows) {
    const c = byThread.get(r.thread) ?? {}
    c[r.integration] = (c[r.integration] ?? 0) + 1
    byThread.set(r.thread, c)
  }
  return {
    body: {
      window: { start: rt.iso(window.start), end: rt.iso(window.end) },
      threads: [...byThread].map(([thread_id, c]) => ({ thread_id, counts: c })),
      events,
    },
    // An unreadable row is reported in the note; leaving it pending would send that note again on every tick.
    covered: [...picked.rows, ...bad],
  }
}

export function eventsSince(rt: HooksRuntime, sinceMs: number): EventRow[] {
  return rt.services.db
    .prepare('select * from hooks_events where created_at >= ? order by created_at, rowid')
    .all(sinceMs) as EventRow[]
}

/**
 * If the quiet window is over and events were collected, send the digest. Returns the number of items sent.
 * A batch keeps its frame id until it is stamped: rows an earlier attempt already tagged go out again as that same
 * frame (the hub knows it, so it is not stored or sent twice), and rows collected since go out as a new one.
 */
export async function flushDigest(rt: HooksRuntime): Promise<number> {
  if (quietNow(rt)) return 0
  const rows = rt.services.db
    .prepare('select * from hooks_events where collected = 1 and digested_at is null order by created_at, rowid')
    .all() as EventRow[]
  const batches = new Map<string | null, EventRow[]>()
  for (const r of rows) {
    const batch = batches.get(r.bridge_frame_id)
    if (batch) batch.push(r)
    else batches.set(r.bridge_frame_id, [r])
  }
  let sent = 0
  let failure: { err: unknown } | undefined
  for (const [tag, batch] of batches) {
    // A batch that fails stays unstamped for the next tick; the batches behind it still go. The first failure surfaces.
    try {
      sent += await sendDigest(rt, batch, tag)
    } catch (err) {
      failure ??= { err }
    }
  }
  if (failure) throw failure.err
  return sent
}

async function sendDigest(rt: HooksRuntime, batch: EventRow[], tag: string | null): Promise<number> {
  const { db, bus, push, env } = rt.services
  let rows = batch
  const now = rt.now()
  const start = rows[0]?.created_at ?? now
  // Frame id first (an ack may race us), digested_at only AFTER the send: a failed send leaves the rows for the next tick.
  // Only the rows the frame accounts for are stamped: the Mac's ack marks every row with this frame id delivered (and
  // deletes passthrough ones), so a row left out for the size caps must keep no frame id. It goes in the next digest.
  // A tagged batch is a frame already planned and stamped, which carried all of its rows; it is sent again as it is.
  if (!rows.every((r) => r.delivered_at !== null)) {
    // (If the Mac already acked this frame and only the stamp below was lost, there is nothing to send again.)
    const plan = planDigest(rt, rows, { start, end: now }, 'covered', true)
    const f = frame(rt, 'hook.digest', plan.body)
    if (tag) {
      f.id = tag
      // Only a batch stamped by an older build (before this rule) can leave rows out here: one-off, on an upgrade.
      if (plan.covered.length !== rows.length)
        rt.services.log.warn(
          { frame: tag, rows: rows.length, covered: plan.covered.length },
          'resent digest leaves out rows it was stamped with',
        )
    } else {
      rows = plan.covered
      const set = db.prepare('update hooks_events set bridge_frame_id = ? where event_id = ?')
      db.transaction(() => {
        for (const r of rows) set.run(f.id, r.event_id)
      })()
    }
    const passthrough = rows.every((r) => r.passthrough === 1)
    await bus.toBridge(f, {
      durable: true,
      resume: true,
      ttl_s: (passthrough ? passthroughHoldMs(env.BUFFER_DAYS) : env.BUFFER_DAYS * DAY_MS) / 1000,
    })
  }
  const mark = db.prepare('update hooks_events set digested_at = ?, sent_at = ? where event_id = ?')
  db.transaction(() => {
    for (const r of rows) mark.run(now, now, r.event_id)
  })()
  // Delivered is stamped when the Mac acks the frame, not when it was written to a socket (review #22).
  // The digest lists every event; the phone is told only about those that would have rung by day.
  const count = rows.filter((r) => ringsByDay(rt, r)).length
  if (count > 0) await push.notify({ template: 'overnight', count })
  return rows.length
}
