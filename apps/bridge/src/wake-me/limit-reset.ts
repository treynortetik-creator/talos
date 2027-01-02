// A turn on the SDK that ends at the plan's limit: Talos sets one wake a minute after the reset (wake-me/service.ts), so the agent
// goes on by itself. The runners only write the reset down (a thread: `limit_reset` in its sdk-workers.json entry; Main: the file
// below) and take it away when a turn runs again; the bridge's schedule tick looks here. Claude Code in a terminal waits by itself.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { writeFileAtomic } from '../fsutil.ts'
import { LIMIT_WAKE_NOTE, wakeMessageId } from '../notify.ts'
import type { ScheduleService } from '../schedules/service.ts'
import { fileSdkStore, sdkThreadIds } from '../sdk-thread/store.ts'
import { MAIN_LANE } from '../session-lane.ts'
import { laneKey, type WakeLane } from './service.ts'
import type { WakeRow } from './store.ts'

export const LIMIT_WAKE_LINE = 'Talos goes on by itself then.'
const MIN = 60_000
const DAY = 24 * 60 * MIN
const mainFile = (home: string) => join(home, 'main-limit-reset.json')

/** The wake's time for a reset: a minute after it, on a whole minute. */
const wakeAt = (resetMs: number) => Math.ceil(resetMs / MIN) * MIN + MIN

/** When to wake a session cut off by a limit that resets at `reset`, or null for no wake. */
export function limitWakeAt(reset: string | undefined, now: number, on: boolean, stopped: boolean): number | null {
  const ms = Date.parse(reset ?? '')
  return on && !stopped && ms > now && ms - now <= DAY ? wakeAt(ms) : null
}

/** Main's reset, kept over a restart of Talos; none takes the file away. */
export function keepMainReset(home: string, reset: string | undefined): void {
  try {
    if (reset) writeFileAtomic(mainFile(home), `${JSON.stringify({ reset })}\n`, 0o600)
    else rmSync(mainFile(home), { force: true })
  } catch {
    // no wake for this limit; never a fault of the turn
  }
}

/** Main stopped at a limit and no turn has run since, also before a restart. */
export const mainResetKept = (home: string): boolean => existsSync(mainFile(home))

/** Main's Stop: the kept reset goes. True: there was one. */
export function dropMainReset(home: string): boolean {
  const had = mainResetKept(home)
  keepMainReset(home, undefined)
  return had
}

type Seen = { reset: string | undefined; stopped: boolean }

/** What a session's file says now; null when it cannot be read (nothing is set or cancelled on a guess). */
function seen(home: string, lane: WakeLane): Seen | null {
  if (lane.kind === 'thread') {
    const s = fileSdkStore(home).read?.(lane.thread) ?? 'unreadable'
    if (s === 'unreadable') return null
    if (s === 'absent') return { reset: undefined, stopped: false }
    return { reset: s.entry.limit_reset ?? undefined, stopped: s.entry.state === 'off' }
  }
  try {
    const { reset } = JSON.parse(readFileSync(mainFile(home), 'utf8')) as { reset?: string }
    return { reset, stopped: false }
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { reset: undefined, stopped: false } : null
  }
}

/**
 * Asked as a wake is about to go out, which can be before the next look: a limit wake goes only while the reset it was set for still
 * stands (a new conversation, a move to a terminal or a turn that ran again took it away). Null: the file cannot be read now.
 */
export function limitWakeStands(svc: ScheduleService, row: WakeRow): boolean | null {
  if (row.note !== LIMIT_WAKE_NOTE) return true
  const lane: WakeLane = row.lane === MAIN_LANE ? { kind: 'main' } : { kind: 'thread', thread: row.thread_id }
  const s = seen(svc.ctx.paths.home, lane)
  if (!s) return null
  if (!svc.ctx.config.config.auto_continue_at_limit || s.stopped || !s.reset) return false
  return wakeAt(Date.parse(s.reset)) === row.at
}

const noted = (lane: WakeLane) => `limit_wake:${laneKey(lane)}`
const ours = (svc: ScheduleService, lane: WakeLane) =>
  svc.wakeMe.store.open(laneKey(lane)).filter((w) => w.note === LIMIT_WAKE_NOTE)

/** The owner's Stop while a session waits for its reset: it does not go on. False: nothing of the sort was waiting. */
export function stopLimitWake(svc: ScheduleService, lane: WakeLane): boolean {
  const s = seen(svc.ctx.paths.home, lane)
  const on = svc.ctx.config.config.auto_continue_at_limit
  const due = s ? limitWakeAt(s.reset, svc.now(), on, s.stopped) : null
  const pending = ours(svc, lane)
  const coming = due !== null && svc.ctx.store.kvGet(noted(lane)) !== String(due)
  if (due !== null) svc.ctx.store.kvSet(noted(lane), String(due)) // also one not set yet is not set now
  let dropped = false
  for (const w of pending) dropped = svc.wakeMe.drop(w.id) || dropped
  return dropped || (coming && !pending.length)
}

/** A session was cut off by the limit and its wake is not set yet: the next look sets it. */
export function limitWakeComing(ctx: BridgeContext, lane: WakeLane): boolean {
  const s = ctx.schedules ? seen(ctx.paths.home, lane) : null
  const due = s ? limitWakeAt(s.reset, ctx.clock.now(), ctx.config.config.auto_continue_at_limit, s.stopped) : null
  return due !== null && ctx.store.kvGet(noted(lane)) !== String(due)
}

const looking = new WeakSet<ScheduleService>()

/**
 * Sets, keeps or cancels each session's wake for its limit. One wake per session and reset: one that fired, or that the owner
 * cancelled, is not set again. Not awaited inside the schedule queue: setting and cancelling go through that queue themselves.
 */
export async function lookAtLimits(svc: ScheduleService): Promise<void> {
  if (looking.has(svc)) return
  looking.add(svc)
  try {
    const { ctx, wakeMe } = svc
    const home = ctx.paths.home
    const on = ctx.config.config.auto_continue_at_limit
    const threads = new Set(sdkThreadIds(home))
    // a thread that left the SDK with a wake waiting is looked at too
    for (const w of wakeMe.store.inState('pending'))
      if (w.note === LIMIT_WAKE_NOTE && w.lane !== MAIN_LANE) threads.add(w.thread_id)
    const lanes: WakeLane[] = [{ kind: 'main' }, ...[...threads].map((thread) => ({ kind: 'thread' as const, thread }))]
    for (const lane of lanes) {
      const s = seen(home, lane)
      if (!s) continue
      const key = noted(lane)
      const turns = ctx.handsfree?.turns
      const thread = lane.kind === 'thread' ? lane.thread : ctx.config.config.default_thread
      const target = s.reset ? wakeAt(Date.parse(s.reset)) : null
      let waiting = false
      for (const w of ours(svc, lane)) {
        if (on && !s.stopped && w.at === target) waiting = true
        // a turn ran again (or the setting went off): the wake is not needed, and the same reset may set one again
        else if ((await wakeMe.cancel(w.id, lane)).ok) {
          // the wake for a reset that moved carries on what this one did, also when setting it takes more than one try
          if (target !== null && turns?.carried(wakeMessageId(w.id))) turns.carry(key, thread, true)
          if (ctx.store.kvGet(key) === String(w.at)) ctx.store.kvSet(key, '')
        }
      }
      const due = limitWakeAt(s.reset, svc.now(), on, s.stopped)
      if (due === null) turns?.drop(key)
      if (due === null || ctx.store.kvGet(key) === String(due)) continue
      // `waiting` with nothing noted: Talos stopped between setting the wake and noting it
      const args = { at: new Date(due).toISOString(), note: LIMIT_WAKE_NOTE }
      if (!waiting && !(await wakeMe.set(lane, args, turns?.carried(key))).ok) continue
      turns?.drop(key)
      if (ctx.store.kvGet(key) === String(due)) {
        for (const w of ours(svc, lane)) wakeMe.drop(w.id) // Stop came while it was being set
        continue
      }
      ctx.store.kvSet(key, String(due))
      await postSystemNotice(ctx, LIMIT_WAKE_LINE, { thread: threadRef(ctx, thread) })
    }
  } catch (e) {
    svc.log('limit wake not looked at; trying again next tick', { error: (e as Error).message })
  } finally {
    looking.delete(svc)
  }
}
