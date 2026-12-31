// A scheduled job that fails wakes Main (wake bundle part c). The first failure of a job in a day wakes Main with the error and the
// end of the run's report, and holds the owner's alert: Main fixes the cause first, then calls `schedule_rerun`. That is the day's one
// repair. A second failure the same day, a wake that cannot be sent, or REPAIR_WAIT_MS without a good run sends the normal
// `job_failed` alert instead, so a failure is never lost and the owner is never asked to wait for ever.
//
// The count and the deadline are one sidecar entry (`repairs`, schedules-meta.json: it outlives a restart). The deadline is looked at on
// the schedules runner tick, not on a timer of its own.
import { homedir } from 'node:os'
import { type ScheduleSnapshotT, safeLine } from '@talos-app/protocol'
import { postSystemNotice } from '../context.ts'
import { jobFailedNotification } from '../notify.ts'
import { redact } from '../redact.ts'
import type { ScheduleService } from './service.ts'
import { FAILURE_WORDS, fail, type ToolOut, yes } from './service-shared.ts'
import type { Repair, Sidecar, Stop } from './sidecar.ts'

/** How long Main has to get the job running again before the owner is told. */
export const REPAIR_WAIT_MS = 2 * 3600_000
/** The statuses Main can do something about. A missed window, a run macOS never let start, or a restart that cut a run short is not a bug in the job: those keep the owner's alert. */
const REPAIRABLE = new Set(['failed', 'timed_out'])
/** How much of the run's report goes to Main: the end of it. */
const LOG_END_CHARS = 1500

/** The owner's local date, which is what "a day" means for the one repair. */
export function repairDay(this: ScheduleService): string {
  const zone = this.ctx.config.config.timezone || 'UTC'
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(this.now()))
  } catch {
    return new Date(this.now()).toISOString().slice(0, 10)
  }
}

/** The end of what the run left (its report, else its summary): Main reads it as data. */
async function logEndOf(this: ScheduleService, id: string, runId: string | undefined): Promise<string> {
  let text = ''
  if (runId) {
    const note = this.sidecar.note(runId)
    // Chronos holds the whole report; the sidecar keeps only its first 4 KiB, which loses the end a repair reads
    const a = this.adapter as { runResult?: (id: string, runId: string) => Promise<{ report: string | null } | null> }
    try {
      text = (await a.runResult?.(id, runId))?.report ?? ''
    } catch (e) {
      this.log('job report not read for the wake', { job: id, error: (e as Error).message })
    }
    if (!text) text = note?.report ?? ''
    if (!text) text = note?.summary ?? ''
  }
  const clean = redact(text, { userHome: homedir(), appHome: this.ctx.paths.home })
  return clean.length > LOG_END_CHARS ? clean.slice(clean.length - LOG_END_CHARS) : clean
}

export function stopsOf(snap: ScheduleSnapshotT | null, id: string): Stop[] {
  const job = snap?.schedules.find((s) => s.id === id)
  return [
    ...(snap?.health.paused_all ? ['all' as const] : []),
    ...(job?.paused ? ['paused' as const] : []),
    ...(job?.enabled ? [] : ['off' as const]),
  ]
}

/** The owner's stop that came after the failure: it holds for the repair too. One that was there before their own Run now does not. */
export function stoppedSince(sidecar: Sidecar, snap: ScheduleSnapshotT, id: string): Stop | undefined {
  const before = sidecar.waitingRepairOf(id)?.[1].stopped ?? []
  return stopsOf(snap, id).find((s) => !before.includes(s))
}

export type JobFailure = {
  id: string
  name: string
  status: string
  ds: string
  runId?: string | undefined
  /** Post the "didn't finish" row in the job's thread (the heartbeat paths post their own line). */
  row: boolean
  /** The run key of a missed slot: its row says why from that slot's own offers. */
  slot?: string | undefined
}

/**
 * The one place a failed job ends up. Posts the thread row when asked, then either wakes Main (the day's one repair) or pushes the
 * owner's `job_failed` alert, as every failure did before.
 */
export async function jobFailed(this: ScheduleService, a: JobFailure): Promise<'woke' | 'alert'> {
  const alert = (): 'alert' => {
    this.pendingAlerts.push({ kind: 'job_failed', key: `${a.id}:${a.ds}`.slice(0, 80) })
    return 'alert'
  }
  const wake = this.ctx.mainWake
  const eligible = wake && REPAIRABLE.has(a.status) && !this.isHeartbeatJob(a.id)
  const day = this.repairDay()
  const key = `repair|${a.id}|${day}`
  const used = this.sidecar.repairOf(key)
  // a repair still waiting counts as used whatever day it began on: a failed rerun after midnight is not a new failure
  let open = this.sidecar.waitingRepairOf(a.id)
  // ...but one that already had its good run is done, whatever its deadline says (the two hours are Main's time to fix the job, not a
  // quiet period after the fix): this failure is a new one. The same day the day's repair is spent anyway (the owner's alert); the
  // next day it is a new repair.
  if (open && this.repairedSince(open[1])) {
    this.sidecar.setRepair(open[0], { ...open[1], state: 'repaired' })
    open = undefined
  }
  if (!eligible || used || open) {
    // the repair is spent: a failure that follows it is the owner's now (one alert), and the deadline has nothing left to say
    if (open) this.sidecar.setRepair(open[0], { ...open[1], state: 'alerted' })
    if (a.row) await this.postFailure(a.id, a.name, a.status, a.ds, false, a.slot)
    return alert()
  }
  const now = this.now()
  // Only the owner's Run now starts a job that is paused or off; for a run the clock started, any stop came after it. And only what was
  // so when they pressed it: a pause while that run was going is a later stop.
  const trigger =
    (a.runId && this.sidecar.note(a.runId)?.trigger) ||
    this.lastGood?.schedules.find((s) => s.id === a.id)?.last_run?.trigger
  const before = trigger === 'run_now' ? (this.sidecar.all.run_now[a.id]?.stopped ?? []) : []
  const stopped = stopsOf(this.lastGood, a.id).filter((s) => before.includes(s))
  const entry: Repair = {
    job: a.id,
    name: a.name,
    day,
    ds: a.ds,
    status: a.status,
    woke_at: now,
    deadline_at: now + REPAIR_WAIT_MS,
    state: 'waiting',
    ...(stopped.length ? { stopped } : {}),
  }
  // the count is written before anything is sent; a write that is refused (not the live writer, a full disk) means the owner is told
  if (!this.sidecar.setRepair(key, entry)) {
    if (a.row) await this.postFailure(a.id, a.name, a.status, a.ds)
    return alert()
  }
  if (a.row) await this.postFailure(a.id, a.name, a.status, a.ds, true)
  try {
    await wake.fire(
      `job:${a.id}:${a.runId ?? a.ds}:${a.status}`,
      jobFailedNotification({
        thread: this.threadOfJob(a.id),
        jobId: a.id,
        name: a.name,
        status: a.status,
        ds: a.ds,
        runId: a.runId,
        why: FAILURE_WORDS[a.status] ?? a.status,
        logEnd: await logEndOf.call(this, a.id, a.runId),
        ts: this.iso(),
        id: `jf-${a.id}-${a.runId ?? a.ds}`.slice(0, 80),
      }),
    )
  } catch (e) {
    // not written down, not sent: give the day's repair back and tell the owner now
    this.log('job failure wake not made', { job: a.id, error: (e as Error).message })
    this.sidecar.clearRepair(key)
    return alert()
  }
  return 'woke'
}

/**
 * On the runner tick: a repair whose deadline has passed with no good run since Main was woken goes to the owner (a row, and the normal
 * alert, once). One with a good run since is done. Returns how many alerts it raised, so the caller can send them.
 */
export async function checkRepairs(this: ScheduleService): Promise<number> {
  const now = this.now()
  let raised = 0
  for (const [key, r] of Object.entries(this.sidecar.all.repairs)) {
    if (r.state !== 'waiting') continue
    // Confirm the deletion across two separate scheduler reads before ending the repair.
    if (
      [this.previousGood, this.lastGood].every(
        (snap) => snap && !snap.schedules.some((s) => s.id === r.job) && !snap.unreadable.some((s) => s.id === r.job),
      )
    ) {
      this.sidecar.setRepair(key, { ...r, state: 'repaired' })
      continue
    }
    // a good run ends the repair as soon as it is seen, not only at the deadline: a failure after it is a new one
    if (this.repairedSince(r)) {
      this.sidecar.setRepair(key, { ...r, state: 'repaired' })
      continue
    }
    // a stop the owner has lifted since is over: the same one again is a new one
    const still = r.stopped?.filter((s) => stopsOf(this.lastGood, r.job).includes(s))
    if (this.lastGood && still && still.length !== r.stopped?.length)
      this.sidecar.setRepair(key, { ...r, stopped: still })
    if (now < r.deadline_at) continue
    // marked first: a write that is refused is tried again on the next tick, and the owner is never told twice
    if (!this.sidecar.setRepair(key, { ...r, state: 'alerted' })) continue
    try {
      await postSystemNotice(this.ctx, `Scheduled job "${safeLine(r.name)}" is still not fixed. Open Schedules.`, {
        thread: this.threadOfJob(r.job),
      })
    } catch (e) {
      this.log('repair deadline row not posted', { job: r.job, error: (e as Error).message })
    }
    this.pendingAlerts.push({ kind: 'job_failed', key: `${r.job}:${r.ds}`.slice(0, 80) })
    raised++
  }
  return raised
}

/** Has the job had a good run since Main was woken? From the runs the bridge kept, and Chronos's last run. */
export function repairedSince(this: ScheduleService, r: Repair): boolean {
  if (
    this.sidecar
      .runsOf(r.job)
      .some(([, n]) => n.status === 'ok' && Date.parse(n.finished_at ?? n.started_at) >= r.woke_at)
  )
    return true
  const last = this.lastGood?.schedules.find((s) => s.id === r.job)?.last_run
  return last?.status === 'ok' && Date.parse(last.ended_at ?? last.started_at ?? '') >= r.woke_at
}

/** An offer of Main's rerun is good only for the repair it was made for: not once that one is closed, nor after a good run came first. */
export function repairStands(this: ScheduleService, job: string, offeredAt: number): boolean {
  const r = this.sidecar.waitingRepairOf(job)?.[1]
  return r?.rerun_at !== undefined && r.rerun_at <= offeredAt && !this.repairedSince(r)
}

/**
 * Main's tool: run the job again, after it has fixed the cause. Same rules as the owner's Run now, and never once the owner has paused the job or turned it off since it failed.
 * One step on the schedule queue, like every other schedule tool: the claim (rerun_at) and the start happen together, so no runner
 * tick or failure lands between them, and a start that throws gives the rerun back instead of spending it unrun.
 */
export function toolRerun(this: ScheduleService, jobId: string): Promise<ToolOut> {
  return this.enqueue(async () => {
    const d = await this.ensure()
    const snap = await this.safeSnapshot()
    const ro = this.readOnly(d, snap)
    if (ro) return fail(ro)
    const job = snap.schedules.find((s) => s.id === jobId)
    if (!job) return fail(`No scheduled job "${jobId}". Use schedules_list to see the ids.`)
    // Only a repair that is waiting can be rerun, and only once: `again: true` would otherwise let Main rerun any job every two minutes.
    const open = this.sidecar.waitingRepairOf(jobId)
    // a good run since the repair opened (the owner's own rerun) already repaired it: settle it here, in this queue step, rather than
    // wait for the next runner tick, so Main cannot spend a rerun on a job that is fixed
    if (open && this.repairedSince(open[1])) {
      this.sidecar.setRepair(open[0], { ...open[1], state: 'repaired' })
      return fail(`${job.name} already had a good run since it failed, so there is nothing left to rerun.`)
    }
    if (!open)
      return fail(
        `${job.name} is not waiting for a repair, so it can't be rerun. A rerun is only for a job you were woken about (kind=job_failed) and have fixed, once per repair.`,
      )
    if (open[1].rerun_at !== undefined)
      return fail(
        open[1].rerun_error
          ? `${job.name} was already rerun for this repair: it was tried, error: ${open[1].rerun_error}. It may still have started, so it counts as used. If it fails, or no good run follows within two hours, the owner is told.`
          : `${job.name} was already rerun for this repair. If it failed again the owner has been told; if it is still running, wait for it.`,
      )
    const stop = stoppedSince(this.sidecar, snap, jobId)
    if (stop)
      return fail(
        `${stop === 'all' ? 'The owner paused all scheduled jobs' : `${job.name} is ${stop}`}, so it was not started. Don't turn it back on yourself. Your one rerun for this repair is still unused.`,
      )
    // written before it starts: a crash between the two must not give Main a second rerun
    if (!this.sidecar.setRepair(open[0], { ...open[1], rerun_at: this.now() }))
      return fail('The rerun could not be recorded, so it was not started. Try again in a moment.')
    // give the rerun back: only `rerun_at`, and only while the repair is still waiting (a failure or the deadline may have spent it)
    const giveBack = () => {
      const cur = this.sidecar.repairOf(open[0])
      if (cur?.state !== 'waiting') return
      const { rerun_at: _, ...rest } = cur
      this.sidecar.setRepair(open[0], rest)
    }
    const progress = { started: false }
    // the failed run's own day: a run without it would count as today's and use up the regular run still to come. A job with several
    // times needs none (a run now never takes one of its times).
    const ds = job.when.type !== 'times' && open[1].ds.length === 10 ? open[1].ds : undefined
    let r: Awaited<ReturnType<ScheduleService['startRunNow']>>
    try {
      r = await this.startRunNow(job, d, { where: 'default', again: true, ds, repair: true, progress })
    } catch (e) {
      const msg = (e as Error).message
      this.log('repair rerun start broke', { job: jobId, started: progress.started, error: msg })
      if (!progress.started) {
        // it threw before anything that could start the job: the repair's one rerun is still unused
        giveBack()
        return fail(
          `${job.name} could not be started. Your one rerun for this repair is still unused: try again in a moment.`,
        )
      }
      // it broke after the offer was recorded or the scheduler was asked to start it: the job may be running, so the rerun stays used
      // (a second one could run it twice), and the error is kept for Main to see
      const why = redact(safeLine(msg), { userHome: homedir(), appHome: this.ctx.paths.home }).slice(0, 200)
      const cur = this.sidecar.repairOf(open[0])
      if (cur) this.sidecar.setRepair(open[0], { ...cur, rerun_error: why })
      return fail(
        `${job.name} was tried, error: ${why}. It may still have started, so this repair's rerun counts as used. Watch for its kind=schedule_run notification; if it fails, or no good run follows within two hours, the owner is told.`,
      )
    }
    if (!r.ok) {
      giveBack() // refused: the repair's one rerun is still unused
      return fail(r.message)
    }
    try {
      await this.refresh()
    } catch (e) {
      // the job was offered; a refresh that fails only delays the app's view of it
      this.log('refresh after repair rerun failed', { job: jobId, error: (e as Error).message })
    }
    return yes(
      `${job.name} was offered to run again. Watch for its kind=schedule_run notification, then run it as usual. If it fails again, or no good run follows within two hours, the owner is told.`,
    )
  })
}
