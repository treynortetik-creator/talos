// An owner message for a thread whose session is restarting (a `restart` stop) or whose screen the Mac flagged as one it will not type
// into is not parked at once: it waits up to HOLD_MS from its arrival, as an ordinary routed message (a stored route row, named in the
// thread's wake, so the session's pointer is typed once if it comes back), and is parked and offered then if the session still cannot
// take it. Both reasons clear by themselves most of the time (measured: 2 of 2 early cards were false). Anything else is as before.
//
// A held row is told by its own times, with no new column: its deadline is HOLD_MS after it was woken (no other route has that gap).
// A session that came back but has not read the message by then is given the usual claim deadline, counted from then.
import { CLAIM_DEADLINE_COLD_MS, CLAIM_DEADLINE_MS } from '@talos-app/protocol'
import type { Notification } from '../notify.ts'
import { offerReason } from '../worker/busy-line.ts'
import type { RouteRow } from '../worker/store.ts'
import type { Decision } from './reach.ts'
import { failureReason } from './reasons.ts'
import type { ThreadRouter } from './router.ts'
import { codeReason } from './thread-offer-words.ts'
import { WORKER_KINDS } from './thread-offers.ts'

/** How long an owner message waits for a restarting or flagged session before it is parked. */
export const HOLD_MS = 60_000
/** Held messages of one thread whose time ends within this much of each other are parked together, so the owner gets one card. */
export const HOLD_GROUP_MS = 10_000
/** The causes (reach.ts `why`) that hold an owner message: a flagged screen, and a restart stop. */
const HOLD_WHY = new Set(['deaf_thread_flagged', 'stopping_restart'])

/** Is this a plain owner message (text or file), held for one of those causes? A card tap, a run, a wake or a hand-off is not. */
const holdsFor = (n: Notification, why: string): boolean =>
  HOLD_WHY.has(why) && n.meta.trust === 'owner' && WORKER_KINDS.has(n.meta.kind ?? '')

/** The router's own look at a message it cannot hand to the thread's session: true when it was stored to wait (see the header). */
export function tryHold(
  r: Host,
  n: Notification,
  d: Extract<Decision, { to: 'fallback' }>,
  messageId: string,
  supersedes?: string,
): boolean {
  if (!messageId || !holdsFor(n, d.why)) return false
  // an older build's leftover (Main's claim, no route row): the router still hands it to Main
  if (r.store.claimedBy(messageId) === 'main' && !r.store.route(messageId)) return false
  return holdNew(r, n, d.thread, messageId, supersedes)
}

/** A route row the hold made (see the header). */
export const isHeld = (row: RouteRow): boolean => row.deadline_at - row.woke_at === HOLD_MS

/** A held row still inside its time, whose thread is still held for one of the causes: the dead-session sweep leaves it alone. */
export const holding = (row: RouteRow, now: number, why: string | undefined): boolean =>
  isHeld(row) && row.deadline_at > now && HOLD_WHY.has(why ?? '')

/** What the hold needs of the router. */
type Host = Pick<
  ThreadRouter,
  'ctx' | 'store' | 'offers' | 'workers' | 'reach' | 'place' | 'wake' | 'arm' | 'syncLines' | 'replaySeen'
>

/**
 * An owner message for a session that is restarting or whose screen is flagged: stored as an ordinary route, named in the thread's wake
 * (one pointer, if the session comes back), with HOLD_MS to its deadline instead of the claim deadline. False when its files cannot go to
 * the thread's inbox: waiting cannot help it, so the router parks it at once for that reason (`parkNew`).
 */
function holdNew(r: Host, n: Notification, lead: string, messageId: string, supersedes?: string): boolean {
  if (r.store.route(messageId)) {
    r.replaySeen(n, messageId)
    return true
  }
  let held = n
  try {
    held = r.place(n, lead)
  } catch (e) {
    r.ctx.log.warn('files not placed in the thread inbox', { thread: lead, error: (e as Error).message })
    return false
  }
  r.ctx.seen.routerOwns(messageId)
  const now = r.ctx.clock.now()
  const row: RouteRow = {
    message_id: messageId,
    thread_id: lead,
    notification: held,
    woke_at: now,
    deadline_at: now + HOLD_MS,
    cold: false,
  }
  if (!r.store.addRoute(row, supersedes)) {
    r.replaySeen(n, messageId)
    return true
  }
  r.ctx.log.info('owner message held for a restarting or flagged session', { thread: lead })
  r.wake(lead, 'message')
  r.arm(row)
  r.syncLines()
  return true
}

/**
 * The end of a held message's time. A session that can take it now keeps it with the usual claim deadline, counted from now; `woke_at`
 * stays, because messages are read in its order (a later message must not come first). Otherwise
 * it is parked and offered with the reason it would have had at once, together with the thread's other held messages ending within
 * HOLD_GROUP_MS (one card for them, not one each). Never given to Main.
 */
export function heldDeadline(r: Host, row: RouteRow): boolean {
  if (!isHeld(row)) return false
  const d = r.reach(row.thread_id)
  const now = r.ctx.clock.now()
  if (d.to === 'worker') {
    const deadline = now + (d.cold ? CLAIM_DEADLINE_COLD_MS : CLAIM_DEADLINE_MS)
    if (r.store.rekey(row.message_id, row.thread_id, row.woke_at, deadline, d.cold))
      r.arm({ ...row, deadline_at: deadline, cold: d.cold })
    return true
  }
  const file = r.workers.read()
  const entry = file?.threads[row.thread_id]
  const reason =
    entry?.state === 'failed'
      ? codeReason(failureReason(entry))
      : offerReason(file, row.thread_id, codeReason(d.to === 'fallback' ? d.reason : 'worker_unavailable'))
  for (const w of r.store.waiting(row.thread_id))
    if (w.message_id === row.message_id || (isHeld(w) && w.deadline_at <= now + HOLD_GROUP_MS)) r.offers.park(w, reason)
  return true
}
