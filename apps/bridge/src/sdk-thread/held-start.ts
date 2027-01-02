// A start that a control asked for and that did not come up at once: which control waits (a hold's timer, a failed start's next try, or
// a try that is under way), and the park that ends that wait. What a park cancelled is reported by the park itself, never worked out from
// the state around it. A message that waits too keeps its start, except on a failed thread, where a park ends every start: the message stays
// owed (a switch to the terminal hands it over), and `startCancelled`, kept in the file, says that the next bridge must not start for it.

import type { Clock, SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'
import { forgetCut, goesOn } from './rerun.ts'
import { HOLD, type NotifyCause } from './runner-util.ts'
import { cancelStartRetry } from './start-retry.ts'

type AskedStart = Exclude<NotifyCause, 'message' | 'owed'>

/** Has the thread no session, and none that starts or ends? */
export const down = (rec: Rec): boolean => rec.state === 'off' || rec.state === 'parked' || rec.state === 'failed'
/** Does any start wait? A try that was cancelled (the generation moved on) and only winds down is none. */
const waits = (rec: Rec): boolean =>
  down(rec) && (rec.holdTimer !== null || rec.retryTimer !== null || rec.beginGens.includes(rec.gen))

/** Is a start due for a message still owed? Not when a park cancelled it: only the next ask starts the session then. */
export const owesStart = (rec: Rec): boolean => rec.owed && !rec.startCancelled

/** The control whose start waits, or null (none waits, or only a message's). A held start nobody asked for is Talos's own restart. */
function askedStart(rec: Rec): AskedStart | null {
  if (!waits(rec)) return null
  return rec.startAsked ?? (rec.state !== 'failed' && !rec.owed ? 'restart' : null)
}

/** Each ask for a session goes through here: a control's is noted, and a message finds no note of a control's start that is over. */
export function noteAsk(rec: Rec, cause: NotifyCause): void {
  rec.startCancelled = false
  if (cause !== 'message' && cause !== 'owed') rec.startAsked = cause
  else if (!waits(rec)) rec.startAsked = null
}

/** For a control's line: what waits for the running turn's end, and what held the last start. */
export function waitsOf(rec: Rec | undefined, registryUnread = false) {
  return { parkAfterTurn: rec?.parkAfterTurn ?? null, holdWhy: rec?.holdWhy ?? (registryUnread ? HOLD.registry : null) }
}

/** What a park cancelled: whose start (`start`: a message's, or not known after a bridge restart), and what became of a message that waited with a control's. */
export type CancelledStart = { what: AskedStart | 'start'; message: 'goes on' | 'cancelled' | null }

/** A park of a thread whose session is down: the start a control asked for is cancelled (a failed thread's, whoever asked). */
export function parkHeldStart(rec: Rec, clock: Clock, save: () => void, byOwner = false): CancelledStart | undefined {
  if (!down(rec)) return
  if (byOwner && ((rec.lostWork.length > 0 && !rec.owed) || goesOn(rec))) {
    if (goesOn(rec)) forgetCut(rec)
    if (!rec.owed) rec.lostWork = [] // nothing wakes it for its old work (after a park for the plan's limit, its next start still tells it)
    save()
  }
  // a failed thread's message can have no start left in this bridge (its tries are used up), but the next bridge would start for it
  const waited = waits(rec) || (rec.state === 'failed' && owesStart(rec))
  const asked = askedStart(rec)
  rec.startAsked = null
  if (rec.state !== 'failed') {
    if (asked === null) return
    if (rec.owed) return { what: asked, message: 'goes on' }
  }
  const held = rec.holdSince !== null || rec.switchingUntil !== null || rec.startCancelled !== rec.owed
  rec.startCancelled = rec.owed
  // nothing waits: the next hold is timed from its own start, and the router keeps no message for this one
  rec.holdSince = null
  rec.switchingUntil = null
  if (cancelStartRetry(rec, clock) || held) save() // saved too: a bridge restart must not wake it
  if (waited) return { what: asked ?? 'start', message: asked && rec.owed ? 'cancelled' : null }
}

/** Is there a conversation that a fresh start would set aside? An id whose transcript was never saved (its start failed) names none. */
export function hasConversation(rec: Rec | undefined, p: Pick<SdkThreadPort, 'loginEnv' | 'sessionSaved'>): boolean {
  const id = rec?.entry.session_id
  if (!rec || !id) return false
  const env = p.loginEnv()
  return !env || p.sessionSaved(rec.entry.cwd, id, env) // no login environment: where it is saved is not known, so it may be there
}

/** A conversation the terminal handed over that has not started here yet: it rests like any other, it is no new chat. */
export const handedOver = (rec: Rec, p: Pick<SdkThreadPort, 'loginEnv' | 'sessionSaved'>): boolean =>
  rec.state === 'off' && !rec.entry.started_at && hasConversation(rec, p)
