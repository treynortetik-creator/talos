// One timer for the next scheduled job, so a job starts at its time and not at the scheduler's next look (launchd: every 300 s) or the
// session runner's next tick (60 s). Both stay as they are: they are the safety net. This decides nothing about a job: Chronos says what
// is due, and its claim is what keeps one slot from running twice. Off a Mac nothing here starts a background job (no launchd). Each function runs with `this` set to the ScheduleService.
import type { ScheduleSnapshotT } from '@talos-app/protocol'
import type { ScheduleService } from './service.ts'

/** Past the minute, not on it: Chronos compares whole seconds, so a look a few ms early finds nothing due. */
const PAST_DUE_MS = 250
/** A job still waiting after a look (one was running and had passed it) is looked for again after these; then it is launchd's turn. */
const LOOK_AGAIN_MS = [5_000, 15_000, 45_000]
/** A timer longer than 2^31-1 ms fires at once. It is set again at every refresh, so this only has to be shorter. */
const LONGEST_MS = 24 * 3600_000

export type DueState = {
  /** What the timer is set for. */
  at: number | null
  /** Background jobs waiting now, by job and window: how often the scheduler was asked to look, and when it may be asked again. */
  looks: Map<string, { n: number; nextAt: number }>
}
export const newDueState = (): DueState => ({ at: null, looks: new Map() })

/** Jobs whose time has come and that nobody has started, the background ones or the ones a session takes. */
export const waiting = (snap: ScheduleSnapshotT, background: boolean) =>
  snap.health.paused_all
    ? []
    : snap.schedules.filter(
        (s) => s.today === 'waiting' && s.enabled && !s.paused && (s.runner === 'headless') === background,
      )

/** After every refresh that read the jobs: one look for all background jobs that wait, and the timer for whatever comes next. */
export function armDue(this: ScheduleService, snap: ScheduleSnapshotT): void {
  if (this.stopped || this.ctx.mode !== 'live') return
  const now = this.now()
  const mac = this.chronos()?.onMac() === true
  const looks: DueState['looks'] = new Map()
  let look = false
  for (const s of mac ? waiting(snap, true) : []) {
    const key = `${s.id}|${s.window_ends}`
    let l = this.due.looks.get(key) ?? { n: 0, nextAt: now }
    if (now >= l.nextAt) {
      look = true
      l = { n: l.n + 1, nextAt: now + (LOOK_AGAIN_MS[l.n] ?? Number.POSITIVE_INFINITY) }
    }
    looks.set(key, l)
  }
  this.due.looks = looks
  if (look) void this.chronos()?.startLook()
  const next = snap.health.paused_all
    ? []
    : snap.schedules.flatMap((s) =>
        s.enabled && !s.paused && s.next_run && (mac || s.runner !== 'headless')
          ? [Date.parse(s.next_run) + PAST_DUE_MS]
          : [],
      )
  const at = Math.min(...next, ...[...looks.values()].map((l) => l.nextAt))
  if (this.timers.due !== undefined) this.ctx.clock.clearTimeout(this.timers.due)
  delete this.timers.due
  this.due.at = Number.isFinite(at) ? at : null
  if (this.due.at === null) return
  this.timers.due = this.ctx.clock.setTimeout(
    () => {
      delete this.timers.due
      if (this.stopped) return
      void this.enqueue(() => this.onDue()).catch((e) =>
        this.log('schedule loop failed', { loop: 'due', error: (e as Error).message }),
      )
    },
    Math.min(Math.max(at - now, PAST_DUE_MS), LONGEST_MS),
  )
}

/**
 * A job's time has come: read the jobs as they are now (one that was paused, moved or deleted meanwhile is not waiting any more). The
 * refresh asks the scheduler to look (armDue); a session's jobs are offered here. Not behind the relay gate: a background job needs no
 * relay, and everything here that does asks the gate itself.
 */
export async function onDue(this: ScheduleService): Promise<void> {
  if (this.stopped) return
  this.due.at = null
  await this.refresh(true)
  if (this.lastGood && waiting(this.lastGood, false).length > 0) await this.runnerTick()
}
