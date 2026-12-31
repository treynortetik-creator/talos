// The shell keeps the dot current without the schedule screens and forms.
import type { SchedulerHealthT, ScheduleSnapshotT, ScheduleT } from '@talos-app/protocol'
import { FAILED_DOT_WINDOW_MS } from './constants.ts'

/** A last run the row shows as "Failed": every finished status but ok and skipped (timed_out, launch_stalled, …). */
export const failedRun = (status: string) => status !== 'ok' && status !== 'running' && status !== 'skipped'

/** A run Talos ended itself, because the agent moved away or Talos was removed (chronos_runlog.py INTERRUPT_SUMMARY): no failure. */
export const endedByTalos = (r: ScheduleT['last_run']) =>
  r?.status === 'session_ended' && /^Interrupted: /.test(r.summary ?? '')

/** The dot on the tab (S5.1): stuck/error health, a job failed in the last 24 h, or a job waiting with no session. */
export function navDot(snap: ScheduleSnapshotT | null, nowMs: number): boolean {
  if (!snap) return false
  if (snap.health.state === 'stuck' || snap.health.state === 'error') return true
  return snap.schedules.some(
    (s) =>
      (s.today === 'waiting' && s.wait_reason === 'no_session') ||
      // every status the row shows as "Failed", not only `failed` (timed_out, launch_stalled, session_ended, …)
      (s.last_run != null &&
        !endedByTalos(s.last_run) &&
        failedRun(s.last_run.status) &&
        s.last_run.started_at !== undefined &&
        nowMs - Date.parse(s.last_run.started_at) < FAILED_DOT_WINDOW_MS) ||
      s.today === 'stalled',
  )
}

/** The problems whose text names jobs. `schedule.status` says them without the names; only the snapshot has those. */
const NAMES_JOBS: ReadonlySet<string> = new Set(['held_jobs', 'missed_recently', 'legacy_both_runner'])

/** The health a `schedule.status` brings, with the job names already shown kept. `ask`: it holds such a problem that is new here. */
export function healthFromStatus(
  next: SchedulerHealthT,
  shown: SchedulerHealthT,
): { health: SchedulerHealthT; ask: boolean } {
  let ask = false
  const issues = next.issues.map((i) => {
    if (!NAMES_JOBS.has(i.code)) return i
    const known = shown.issues.find((k) => k.code === i.code && k.schedule_id === i.schedule_id)
    if (!known) ask = true
    return known ? { ...i, text: known.text } : i
  })
  return { health: { ...next, issues }, ask }
}

/** A `schedule.status` that names a row whose `etag|state_rev` differs from the cache, or a removed row, needs a re-fetch. */
export function needsRefetch(
  frame: { changed: Array<{ id: string; etag: string; state_rev: string }>; removed: string[] },
  revs: Record<string, string>,
): boolean {
  if (frame.removed.some((id) => id in revs)) return true
  return frame.changed.some((c) => revs[c.id] !== `${c.etag}|${c.state_rev}`)
}

export const revsOf = (snap: ScheduleSnapshotT): Record<string, string> =>
  Object.fromEntries(snap.schedules.map((s) => [s.id, `${s.etag}|${s.state_rev}`]))
