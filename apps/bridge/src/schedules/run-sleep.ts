// Mac sleep is not run time (#2154). While the Mac is awake a schedule loop comes round at least every 30 seconds; a look that comes much
// later than that means the Mac slept, and the whole time since the last look is taken off the age of every run that was open, as
// relay-silence.ts does for a late tick. Each function runs with `this` set to the ScheduleService.
import type { ScheduleSnapshotT } from '@talos-app/protocol'
import { healthState } from './chronos-adapter.ts'
import { runTimeoutMs } from './run-limits.ts'
import type { ScheduleService } from './service.ts'
import type { Inflight } from './sidecar.ts'

/** The longest the awake Mac goes between two looks: the refresh loop, whose setting can shorten it but never lengthen it (config.ts). */
const LOOK_EVERY_MS = 30_000
/** Chronos reports `run_hung` this long after `timeout_min`. */
const HUNG_AFTER_MS = 5 * 60_000

/**
 * One look at the clock. It must come from the timer itself, whether or not the relay is connected: a Mac that is awake and offline
 * is still running its jobs. It is also called just before a run is claimed (so a sleep is only ever put on runs that were open
 * then) and before an age is read (after a wake the socket can be back before the timer fires).
 *
 * A late look takes off everything since the last one, the awake seconds around the sleep included. Keeping even one loop's worth
 * per sleep adds up: a closed Mac wakes briefly many times a night. The other way round a stuck run gets at most LOOK_EVERY_MS
 * more per sleep. A sleep too short to make a look late still counts.
 */
export function noteSleep(this: ScheduleService): void {
  const now = this.now()
  const gap = now - (this.lookedAt ?? now)
  this.lookedAt = now
  // A clock set back is undone the same way, so putting it right again does not read as a sleep and lengthen the run.
  if (gap > 2 * LOOK_EVERY_MS || gap < 0) this.sidecar.addAsleep(this.deps.instance, gap)
}

/** How long the Mac had been awake since the run was claimed, at the last look: a sleep that no look has seen yet is not in it. */
export function awakeAge(this: ScheduleService, f: Inflight): number {
  return (this.lookedAt ?? this.now()) - f.claimed_at - (f.asleep_ms ?? 0)
}

/**
 * Chronos times a claim by the wall clock, so after a sleep it calls a run hung that has hardly worked yet. That issue is left out
 * while the bridge's own open run of the job is inside its awake time; a run that is past it is reported as before.
 */
export function withoutSleptHung(this: ScheduleService, snap: ScheduleSnapshotT): ScheduleSnapshotT {
  const { health } = snap
  if (!health.issues.some((i) => i.code === 'run_hung')) return snap
  this.noteSleep()
  const limit = runTimeoutMs(this.chronosLimits()) + HUNG_AFTER_MS
  const slept = new Set(
    Object.values(this.sidecar.all.inflight)
      .filter(
        (f) =>
          !f.closed && f.instance === this.deps.instance && (f.asleep_ms ?? 0) > 0 && awakeAge.call(this, f) < limit,
      )
      .map((f) => f.id),
  )
  const issues = health.issues.filter((i) => !(i.code === 'run_hung' && i.schedule_id && slept.has(i.schedule_id)))
  if (issues.length === health.issues.length) return snap
  return { ...snap, health: { ...health, issues, state: healthState(issues, health.paused_all) } }
}
