// When an SDK thread that failed to start tries again by itself (runner.ts, `fail`). Only a cause that can clear on its own is retried:
// a sealed kit release that is simply not there yet (never one that is there but not sealed, linked, writable or changed), a launch
// or plan that threw, a session that did not come up, a sign-in that is missing. A refusal by policy or seal, a crash loop and a
// session that ended but left processes behind (`group_alive`) are never retried; a cause nobody listed is not retried either. A
// retryable failure whose old group will not die IS retried (a restore included): each try ends that group first, and holds while
// it lives, so there is never a second child.

import { CAP_HOLD_MS } from '@talos-app/protocol'
import type { Clock, SdkThreadPort } from './port.ts'
import { clearTimer, type Rec } from './rec.ts'
import type { NotifyResult } from './runner-util.ts'

/** Why a start failed, one name per place the runner fails a start. */
export type StartFailCause =
  | 'hook_missing' // no sealed kit release at all yet (the plan's `hookAbsent`); a release missing a file, or any seal problem, is not this
  | 'launch_threw' // the query could not be made: the launch or the spawn threw
  | 'plan_threw' // the plan, or the start after it, threw
  | 'init_timeout' // the session did not finish starting in time
  | 'init_error' // the session said it could not start (no login yet, a full disk)
  | 'ended_starting' // the child ended while it was starting
  | 'plan_refused' // the plan refused for any other reason (policy, seal, settings)
  | 'options_refused' // the options were refused (billing keys, a launch argument)
  | 'before_start_refused' // the last check before the start said no
  | 'account_refused' // the account is not the owner's paid plan
  | 'group_alive' // the session ended, some of its processes did not
  | 'crash_loop'

const RETRYABLE: ReadonlySet<StartFailCause> = new Set([
  'hook_missing',
  'launch_threw',
  'plan_threw',
  'init_timeout',
  'init_error',
  'ended_starting',
])

/** Can this cause clear without the owner doing anything the runner would see as a message or a control? */
export function startRetryable(cause: StartFailCause | undefined): boolean {
  return cause !== undefined && RETRYABLE.has(cause)
}

/** The wait before each retry, in seconds: 30 s, 2 min, 10 min, then every 30 min. Eight tries in all (about 2.5 hours). */
export const START_RETRY_DELAYS_S: readonly number[] = [30, 120, 600, 1800, 1800, 1800, 1800, 1800]
/** A retry that finds another start under way looks again after this long (it does not count as a try). */
export const START_RETRY_RECHECK_MS = 30_000

/** The wait before try number `tries + 1` (ms), or null when the tries are used up. */
export function nextStartRetryMs(tries: number): number | null {
  const s = START_RETRY_DELAYS_S[tries]
  return s === undefined ? null : s * 1000
}

/** What a retry needs from the runner's port. */
export type RetryHost = Pick<SdkThreadPort, 'clock' | 'audit' | 'runtime' | 'post' | 'notice'>

/** The way out of a failed start that works: Restart, whatever failed; the owner's message starts it only after some failures (router/start-why.ts). */
export const RESTART_IT = `open the thread's settings and press Restart under "Its own agent".`
/** The thread's line when the tries are used up. */
const GAVE_UP_LINE = `This thread's agent could not start. Talos tried several times and has stopped trying. To try again, ${RESTART_IT}`

/** A start of this thread, or null when the runner may not start it now (shutting down, draining, not an sdk thread, gone). */
export type RetryBegin = (rec: Rec) => Promise<NotifyResult> | null

/**
 * After a failed start: when the cause can clear, wait and start again, up to eight tries since the last good start; the give-up is
 * audited and told in the thread once. Every state change other than `failed` cancels the wait (`endStartRetryWait`, from runner.ts `go`).
 */
export function scheduleStartRetry(h: RetryHost, begin: RetryBegin, rec: Rec, cause: StartFailCause | undefined): void {
  clearTimer(rec, h.clock, 'retryTimer')
  if (!startRetryable(cause)) return
  const ms = nextStartRetryMs(rec.retryTries)
  if (ms === null) {
    if (rec.retryTries > START_RETRY_DELAYS_S.length) return // said already: a Restart that failed too has its own line
    h.audit('sdk_start_retry_gave_up', { thread: rec.id, tries: String(rec.retryTries++) })
    if (h.runtime(rec.id) !== 'sdk') return // archived, or no longer a session of its own, since this try began
    if (h.notice) h.notice(rec.id, 'start', GAVE_UP_LINE)
    else void h.post(rec.id, GAVE_UP_LINE).catch(() => undefined)
    return
  }
  h.audit('sdk_start_retry', { thread: rec.id, try: String(++rec.retryTries), delay_s: String(ms / 1000) })
  rec.retryTimer = h.clock.setTimeout(() => void startAgainAfterFail(h, begin, rec), ms)
}

async function startAgainAfterFail(h: RetryHost, begin: RetryBegin, rec: Rec): Promise<void> {
  rec.retryTimer = null
  if (rec.state !== 'failed') return
  // a start (from a message too) is under way: never a second one, but look again after the same wait, as that start may only be held
  if (rec.beginning) {
    rec.retryTimer = h.clock.setTimeout(() => void startAgainAfterFail(h, begin, rec), START_RETRY_RECHECK_MS)
    return
  }
  let got: NotifyResult | undefined
  try {
    got = (await begin(rec)) ?? undefined
  } catch (e) {
    // the runner's own guard fails the record; this only keeps a rejection from escaping the timer
    h.audit('sdk_start_retry_error', {
      thread: rec.id,
      error: String(e instanceof Error ? e.message : e).slice(0, 200),
    })
  }
  // a start that was only held (and let go) leaves the thread failed with no wait: ask again, as this try failed
  if (got === 'held' && rec.state === 'failed' && rec.retryTimer === null && rec.holdTimer === null)
    scheduleStartRetry(h, begin, rec, 'ended_starting')
}

/** A message came for a session that is not up: it is owed, and a wait for a free slot is timed from it (`heldFrom`). */
export function oweMessage(rec: Rec, clock: Clock): void {
  rec.owed = true
  rec.messageAt = clock.now()
}

/**
 * From when a held start's wait is timed (ms). The newest message has the whole wait, though an earlier ask began it. A wait for the
 * pane to end (a longer limit) is timed from its own start: it ends where the router's stamp does.
 */
export function heldFrom(rec: Rec, limitMs: number): number {
  const began = rec.holdSince ?? 0
  return limitMs === CAP_HOLD_MS ? Math.max(began, rec.messageAt ?? 0) : began
}

/** One start, whoever asks: `rec.beginning` is set for all of it, and a throw fails the thread (never left `starting`). */
export async function guardedBegin(
  rec: Rec,
  run: () => Promise<NotifyResult>,
  thrown: (rec: Rec, e: unknown) => Promise<NotifyResult>,
): Promise<NotifyResult> {
  const gen = rec.gen
  rec.beginGens.push(gen)
  rec.beginning = true
  try {
    return await run()
  } catch (e) {
    return await thrown(rec, e)
  } finally {
    rec.beginGens.splice(rec.beginGens.indexOf(gen), 1)
    rec.beginning = rec.beginGens.length > 0 // starts can overlap: a cancelled one that ends does not hide a newer one
  }
}

/** A park ends the wait; true when the saved retryable marker was set too (it is cleared, and the caller saves). */
export function cancelStartRetry(rec: Rec, clock: Clock): boolean {
  clearTimer(rec, clock, 'retryTimer')
  clearTimer(rec, clock, 'holdTimer') // a retry that was held waits on this one
  clearTimer(rec, clock, 'resumeTimer')
  rec.gen++ // a start already under way returns as cancelled, as it does for an owner's stop
  const was = rec.retryable
  rec.retryable = false
  return was
}

/** Called on every state move (runner.ts, `go`): any state but `failed` ends the wait and the persisted cause, and one but `starting` starts the count over. */
export function endStartRetryWait(rec: Rec, clock: Clock, to: string): void {
  if (to === 'failed') return
  clearTimer(rec, clock, 'retryTimer')
  if (to !== 'starting') rec.retryTries = 0
  if (to !== 'starting') rec.startAsked = null // the session is up, or its end was asked for
  if (to !== 'off') rec.startCancelled = false // a start came after all; a Stop keeps the park's word
  if (to !== 'failed') rec.retryable = false
}
