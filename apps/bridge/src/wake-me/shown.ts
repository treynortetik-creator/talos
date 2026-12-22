// A wake's job as Schedules shows it (docs/OPTION-C.md "Wake me"). The scheduler's job is a wall time, which means another
// instant once the Mac changes time zone; the wake fires at the instant in the bridge's row. So the owner is shown the row's time,
// and a job the scheduler calls due before it is not "waiting": the bridge is holding the wake, and nothing waits on the agent.
import { createHash } from 'node:crypto'
import type { ScheduleT } from '@talos-app/protocol'
import type { WakeRow } from './store.ts'
import { wallOf } from './time.ts'

/** The states the scheduler gives a job by its clock alone; any other (held, running, ...) is kept. */
const BY_CLOCK: ReadonlySet<ScheduleT['today']> = new Set(['not_due', 'pending', 'waiting', 'missed'])

/** The scheduler's own words for a one-time job (`english` in apps/chronos/lib/chronoslib.py). */
function onceWords(ms: number, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(ms)
  const p = (t: string) => parts.find((x) => x.type === t)?.value ?? ''
  return `Once on ${p('weekday')} ${p('month')} ${p('day')} at ${p('hour')}:${p('minute')} ${p('dayPeriod')}`
}

/** `job` as the owner should read it, given the wake's row; the same object when the scheduler already reads it that way. */
export function wakeAsShown(job: ScheduleT, row: WakeRow | undefined, now: number, tz: string): ScheduleT {
  if (!row || row.state === 'fired' || job.when.type !== 'once') return job
  const early = now < row.at
  const byClock = job.enabled && BY_CLOCK.has(job.today)
  const wall = wallOf(row.at, tz)
  const moved = wall !== job.when.at
  // the scheduler lists no next run once a time has passed, nor for a job that is off
  const at = early && job.enabled ? row.at : null
  const listed = job.next_run === null ? null : Date.parse(job.next_run)
  const held = early && byClock && (job.today === 'waiting' || job.today === 'missed')
  if (!moved && !held && listed === at) return job
  const shown: ScheduleT = {
    ...job,
    ...(moved ? { when: { type: 'once', at: wall }, when_text: onceWords(row.at, tz) } : {}),
    next_run: at === null ? null : new Date(at).toISOString(),
    ...(early && byClock
      ? {
          today: wall.slice(0, 10) === wallOf(now, tz).slice(0, 10) ? ('pending' as const) : ('not_due' as const),
          wait_reason: null,
          window_ends: null,
        }
      : {}),
  }
  // the app reads the list again only when a row's revision moves, and the scheduler's does not when the zone changes
  const seen = JSON.stringify([job.state_rev, wall, shown.next_run, shown.today])
  return { ...shown, state_rev: `sha256:${createHash('sha256').update(seen).digest('hex')}` }
}
