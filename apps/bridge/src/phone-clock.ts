// When did the owner press Start, on this Mac's clock (#720)? A signed Start can wait on its way here while the owner presses Stop on
// the Mac. Every receipt time is then later than the Stop; only the signed `ts` says which came first, and that is the phone's clock.
//
// A frame that arrives long after its `ts` was either held up or signed by a slow clock, and nothing in it says which. So a slow clock
// is never allowed for: the Start counts from its `ts`, and a slow phone may start Main once its clock has passed the Stop. The app
// itself corrects a clock that is 30 s or more off the relay's (`ready` in apps/web/src/lib/socket-connection.ts), so that wait is short.
//
// A frame that arrives BEFORE its `ts` proves the phone runs ahead, by at least that much: a delay can only hide a lead, never make one.
// A lead moves the press earlier. Every correction here does, so what is wrong or missing costs a retry, and never makes a Start newer.
//
// What stays open, because no clock can show it: a phone that runs ahead by more than its frames have shown in KEEP_MS (a lead up to
// DRIFT_MS is not kept). If its Start is held for about as long as the hidden part of the lead or longer, it can still undo a Stop pressed
// after the Start but before the Start's `ts` (less any lead taken off). The hidden part is under 30 s, unless this Mac's clock is wrong
// or the relay gave the app a false time.
import type { BridgeContext } from './context.ts'

/** A lead this small is ordinary drift between two clocks that are set automatically; it is taken off as measured. */
const DRIFT_MS = 2_000
/** The clock error the app leaves alone. A phone shown to be ahead may be ahead by this much, since delay hides part of a lead. */
const APP_CLOCK_ERROR_MS = 30_000
const KEEP_MS = 30 * 24 * 3_600_000
/** How often an unchanged reading is written again. */
const REFRESH_MS = 3_600_000

/** The most a device was seen ahead of this Mac; `at` is when it was last seen ahead at all. */
type Reading = { at: number; lead: number }
const key = (deviceId: string) => `phone-clock:${deviceId}`

function reading(ctx: BridgeContext, deviceId: string, now: number): Reading | undefined {
  const raw = ctx.store.kvGet(key(deviceId))
  if (!raw) return undefined
  try {
    const r = JSON.parse(raw) as Reading
    if (Number.isFinite(r.at) && Number.isFinite(r.lead)) return now - r.at < KEEP_MS ? r : undefined
  } catch {
    // falls through
  }
  return { at: 0, lead: APP_CLOCK_ERROR_MS } // something was seen and cannot be read: the careful answer
}

/** Notes a VERIFIED owner frame signed ahead of this Mac's clock. Best effort: a store that cannot be written never refuses the frame. */
export function notePhoneClock(ctx: BridgeContext, deviceId: string, ts: number, receivedAt: number): void {
  const lead = ts - receivedAt
  if (!(lead > DRIFT_MS)) return
  try {
    const last = reading(ctx, deviceId, receivedAt)
    if (last && lead <= last.lead && receivedAt - last.at < REFRESH_MS) return
    ctx.store.kvSet(key(deviceId), JSON.stringify({ at: receivedAt, lead: Math.max(lead, last?.lead ?? 0) }))
  } catch (e) {
    ctx.log.warn('phone clock not noted', { error: (e as Error).message })
  }
}

/** The latest the owner can have pressed it, on this Mac's clock: never after its arrival, never after its signed time. */
export function pressedAt(ctx: BridgeContext, deviceId: string, ts: number, receivedAt: number): number {
  const seen = Math.max(ts - receivedAt, reading(ctx, deviceId, receivedAt)?.lead ?? 0, 0)
  const lead = seen > DRIFT_MS ? Math.max(seen, APP_CLOCK_ERROR_MS) : seen
  return Math.min(receivedAt, ts - lead)
}
