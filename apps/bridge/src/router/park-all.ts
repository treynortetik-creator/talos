// Park-all: at the governor's park mark every live thread session gets a park wake (the poll, router.ts `tick`). Each thread's own line
// is posted without a push (worker-lifecycle/wake-notices.ts `quietWake`), so the owner gets ONE pushed notice for the whole event here:
// what happened, and when the limit resets if that is known.
import {
  dedicatedSettings,
  supervisorFresh,
  WORKER_LIVE_STATES,
  type WorkerEntryT,
  type WorkersFileT,
} from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice } from '../context.ts'
import { noticeRef } from '../main-wake/wiring.ts'
import { limitWaitDeadlineMs } from '../supervisor/limit-wait.ts'
import { writeControl } from '../worker/files.ts'
import { type GovernorReading, type GovernorWindow, governorWindows } from './governor.ts'
import { resetClock } from './stop-reason-words.ts'

/**
 * How long a live thread may stay live after the governor's park wake before the bridge writes another. Well past the reader's
 * take (each second) and its next workers.json (every 5 s); well inside WAKE_MAX_AGE_MS, so a retry is never itself stale.
 */
export const GOVERNOR_PARK_RETRY_MS = 30_000

/** What the owner was already told (kv, so a bridge restart does not tell it again): a `Told`. */
export const PARK_ALL_TOLD_KEY = 'park_all_told'
/** With no reset time known, a later park is a new event after this long: the shorter of the plan's two windows. */
export const PARK_ALL_UNKNOWN_RESET_MS = 5 * 3_600_000
const WEEK_MS = 7 * 86_400_000
/** No plan window is longer than a week: a time further off than this is a bad figure, or was written before the clock was set back. */
const LONGEST_MS = WEEK_MS + 86_400_000
/** Two readings of one window may differ a little in its reset. A reset later than this is the next window. */
const SAME_RESET_MS = 10 * 60_000

/** A window told about: `until` when it counts as told, and the latest reset a reading of this same window can have. */
type ToldWindow = { until: number; last: number }
/** The park mark it was told for, the time the last notice named (none: it named none), and each window that was at the mark. */
type Told = { mark: number; said?: number; windows: Record<string, ToldWindow> }

const inReach = (ms: unknown, now: number): ms is number =>
  typeof ms === 'number' && Number.isFinite(ms) && ms > now && ms - now < LONGEST_MS

export function parkAllLine(resetMs: number | undefined, nowMs: number, zone?: string): string {
  const when = resetMs === undefined ? undefined : resetClock(resetMs / 1000, nowMs, zone)
  return `Plan limits are close, so Talos is parking your thread sessions. Main keeps answering. They can start again once the limit resets${when ? ` ${when}` : ''}.`
}

/** Does the supervisor hold the governor's park back, because Claude Code itself waits for the reset in this session (worker-slots.ts)? */
function waitsAtLimit(e: WorkerEntryT, now: number): boolean {
  const since = Date.parse(e.limit_wait?.since ?? '')
  if (!Number.isFinite(since)) return false
  const reset = e.limit_wait?.reset
  return now < limitWaitDeadlineMs(since, reset === undefined ? null : Date.parse(reset))
}

export class ParkAll {
  /**
   * When the park wake was last written for each thread, on the bridge's clock. A thread that is still live GOVERNOR_PARK_RETRY_MS
   * later (the reader refused it as stale, dropped it, or never saw it) gets another, and so does one whose time is ahead of the
   * clock (the clock was set back): a park that did not take is never left for good.
   */
  private readonly sentAt = new Map<string, number>()
  /** A thread was parked and the event's notice is not posted yet: a post that failed is tried again at the next poll. */
  private owed = false

  constructor(private readonly ctx: BridgeContext) {}

  tick(file: WorkersFileT | null, g: GovernorReading, now: number): void {
    if (g.state !== 'park_all') {
      this.sentAt.clear()
      this.owed = false
      return
    }
    const reset = Date.parse(g.resets_at ?? '')
    const until = inReach(reset, now) ? reset : now + PARK_ALL_UNKNOWN_RESET_MS
    if (file && supervisorFresh(file, now))
      for (const [id, e] of Object.entries(file.threads)) {
        if (!WORKER_LIVE_STATES.includes(e.state)) this.sentAt.delete(id)
        else if (this.park(id, now, until) && !waitsAtLimit(e, now)) this.owed = true
      }
    this.tell(g, now)
  }

  /** Writes the thread's park wake when one is due. True: written now. */
  private park(id: string, now: number, until: number): boolean {
    const { ctx } = this
    const sent = this.sentAt.get(id)
    if (sent !== undefined && sent <= now && now - sent < GOVERNOR_PARK_RETRY_MS) return false
    try {
      writeControl(
        ctx.paths.home,
        {
          v: 1,
          thread_id: id,
          message_ids: [],
          at: new Date(now).toISOString(),
          reason: 'governor',
          action: 'park',
          until: new Date(until).toISOString(),
        },
        (msg, f) => ctx.log.warn(msg, f),
      )
      this.sentAt.set(id, now)
      return true
    } catch (err) {
      ctx.log.warn('park wake not written', { thread: id, error: (err as Error).message })
      return false
    }
  }

  /**
   * One notice per event. An event is a plan window at the park mark, and lasts until THAT window resets, not until the governor's
   * state changes: once every thread is parked the readings go stale (`unknown`), a thread starts, reads the same full limit and is
   * parked again, and that is the same event. Another window that reaches the mark meanwhile is told only when it makes the time the
   * owner was given wrong; then it is told even if no thread is left to park. A park mark the owner has moved is a new event.
   */
  private tell(g: GovernorReading, now: number): void {
    const { ctx } = this
    const parked = this.owed
    try {
      const mark = dedicatedSettings(ctx.config.config).governor.park_all
      const read = governorWindows(ctx)
      const raw = ctx.store.kvGet(PARK_ALL_TOLD_KEY)
      const told = stillTold(raw, mark, read, now)
      const news = read.filter((w) => w.atParkMark && !told.windows[w.kind])
      // told windows that still hold the threads: at the mark, or not read now
      const holding = Object.keys(told.windows).some((k) => read.find((w) => w.kind === k)?.atParkMark !== false)
      if (!news.length || !(parked || holding)) {
        this.owed = false
        return
      }
      const reset = Date.parse(g.resets_at ?? '')
      const known = inReach(reset, now) ? reset : undefined
      const stillTrue =
        holding && (told.said === undefined || (known !== undefined && known <= told.said + SAME_RESET_MS))
      const windows = { ...told.windows }
      for (const w of news) windows[w.kind] = toldWindow(w, now)
      const next: Told = { mark, said: stillTrue ? told.said : known, windows }
      const written = JSON.stringify(next)
      // recorded before the post: a crash between the two loses one notice, never sends one at every poll
      ctx.store.kvSet(PARK_ALL_TOLD_KEY, written)
      this.owed = false
      if (stillTrue) return
      void postSystemNotice(ctx, parkAllLine(known, now, ctx.config.config.timezone), {
        thread: noticeRef(ctx),
        throwIfUnsent: true,
      }).catch((e) => {
        this.owed = true
        ctx.log.warn('park-all notice not posted', { error: (e as Error).message })
        try {
          if (ctx.store.kvGet(PARK_ALL_TOLD_KEY) !== written) return
          if (raw === undefined) ctx.store.kvDelete(PARK_ALL_TOLD_KEY)
          else ctx.store.kvSet(PARK_ALL_TOLD_KEY, raw)
        } catch {} // the store is closed or cannot write: the event stays told
      })
    } catch (e) {
      ctx.log.warn('park-all notice not posted', { error: (e as Error).message }) // still owed if it was
    }
  }
}

function toldWindow(w: GovernorWindow, now: number): ToldWindow {
  if (inReach(w.resetMs, now)) return { until: w.resetMs, last: w.resetMs }
  return { until: now + PARK_ALL_UNKNOWN_RESET_MS, last: now + (w.weekly ? WEEK_MS : PARK_ALL_UNKNOWN_RESET_MS) }
}

/** What was told and still counts: for this mark, not yet reset, and not a window whose reading now shows the next one (a limit reset early). */
function stillTold(raw: string | undefined, mark: number, read: GovernorWindow[], now: number): Told {
  const none: Told = { mark, windows: {} }
  if (raw === undefined) return none
  try {
    const was = JSON.parse(raw) as Partial<Told> | null
    if (was?.mark !== mark) return none
    const windows: Told['windows'] = {}
    for (const [kind, t] of Object.entries(was.windows ?? {})) {
      const reset = read.find((w) => w.kind === kind)?.resetMs
      const next = inReach(reset, now) && !(reset <= t.last + SAME_RESET_MS)
      if (inReach(t.until, now) && !next) windows[kind] = t
    }
    return { mark, windows, ...(typeof was.said === 'number' ? { said: was.said } : {}) }
  } catch {
    return none
  }
}
