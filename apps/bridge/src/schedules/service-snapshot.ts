// The snapshot, status and notices of the Schedules service (S2.2, S3.6, S6.1, S6.3): the last good snapshot with its overlay,
// what the app is told moved, and the failures and holds reported once per cause.
// Moved out of service.ts unchanged; each function runs with `this` set to the ScheduleService.
import {
  dateOfRunKey,
  type HealthIssueT,
  isUsageLimitRun,
  isWakeJobId,
  leadThreadFor,
  runsInSession,
  type SchedulerHealthT,
  type ScheduleSnapshotT,
  type ScheduleT,
  safeLine,
  supervisorFresh,
} from '@talos-app/protocol'
import { defaultThreadRef, postSystemNotice } from '../context.ts'
import { scheduleStatusFrame } from '../frames-out.ts'
import { scheduleHeldNotification } from '../notify.ts'
import { say } from '../owner-words.ts'
import { AdapterError, healthState, issueFor } from './chronos-adapter.ts'
import { hostLabel, localZone } from './discovery.ts'
import { doctorCommand } from './doctor-command.ts'
import { shortWhen } from './format.ts'
import { withoutJobNames } from './health-issues.ts'
import { syncBackgroundMemory } from './job-memory-background.ts'
import { withoutSleptHung } from './run-sleep.ts'
import type { ScheduleService } from './service.ts'
import { FAILURE_STATUSES, FAILURE_WORDS, failKeys, NOTICE_MAX_AGE_MS, quietMissKey } from './service-shared.ts'
import { withMainMark } from './sidecar.ts'

/** Never throws: a hung or unreadable scheduler is a snapshot with a health issue, from the last good one when we have it. */
export async function safeSnapshot(this: ScheduleService): Promise<ScheduleSnapshotT> {
  const d = await this.ensure()
  try {
    const source = await d.adapter.snapshot()
    const snap = withoutSleptHung.call(this, this.overlay(source))
    this.problem = null
    if (d.state === 'ready') {
      // Chronos may share one read across callers. The overlay makes a new object even for that same read.
      if (source !== this.lastGoodSource) {
        this.previousGood = this.lastGoodSource
        this.lastGoodSource = source
      }
      this.lastGood = snap
      this.saveThreadMap(snap)
    }
    return snap
  } catch (e) {
    const err = e as AdapterError
    this.onProblem(err)
    return this.degraded(err)
  }
}

export function degraded(this: ScheduleService, err: AdapterError): ScheduleSnapshotT {
  // A program that would not start or exited with an error is neither a time-out nor an unreadable answer: what onProblem last saw
  // (a stale time-out, say) does not describe it, and the jobs.json fix does not help. Its own message is the text.
  const unrunnable = err.kind === 'spawn' || err.kind === 'exit'
  const p = this.problem ?? { code: 'registry_unreadable' as const }
  const base = this.lastGood
  const at = this.iso()
  const code = unrunnable ? ('registry_unreadable' as const) : p.code
  const text = unrunnable
    ? `The scheduler couldn't be run: ${err.message}`
    : code === 'adapter_timeout'
      ? "The scheduler didn't answer in time."
      : `The scheduler's answer couldn't be read${err.path ? ` (at ${err.path})` : ''}.`
  const fix = unrunnable
    ? say({
        mac: `At the Mac run \`${doctorCommand('mac')}\` to see why.`,
        linux: `On this computer run \`${doctorCommand('linux')}\` to see why.`,
        windows: 'On the PC, run Talos Setup again; it repairs the scheduler.',
      })
    : code === 'adapter_timeout'
      ? "The scheduler's files may be in a protected or cloud-synced folder that isn't available."
      : say({
          mac: "Fix jobs.json at the Mac or restore it from the scheduler's history.",
          linux: "Fix jobs.json on this computer or restore it from the scheduler's history.",
          windows: 'On the PC, run Talos Setup again; it repairs the scheduler.',
        })
  const issue: HealthIssueT = { ...issueFor(code, at, null, text), fix }
  const issues = [issue, ...(base?.health.issues ?? []).filter((i) => i.code !== code)].slice(0, 10)
  const health: SchedulerHealthT = {
    state: healthState(issues, base?.health.paused_all ?? false),
    adapter: base?.health.adapter ?? { id: 'chronos', version: null, api: 1 },
    tz: base?.health.tz ?? localZone(),
    host_label: base?.health.host_label ?? hostLabel(),
    session_runner: base?.health.session_runner ?? 'unknown',
    paused_all: base?.health.paused_all ?? false,
    headless: base?.health.headless ?? 'unknown',
    tick_age_s: base?.health.tick_age_s ?? null,
    issues,
    checked_at: at,
  }
  return { protocol: 1, health, schedules: base?.schedules ?? [], unreadable: base?.unreadable ?? [], as_of: at }
}

/**
 * Puts the summaries and late notes the bridge kept (Chronos stores none) onto each job's last run (S6.1), and the wake's own
 * time onto each wake_me job.
 */
export function overlay(this: ScheduleService, snap: ScheduleSnapshotT): ScheduleSnapshotT {
  return {
    ...snap,
    schedules: snap.schedules.map((job) => {
      const s = isWakeJobId(job.id) ? this.wakeMe.shown(job, snap.health.tz) : job
      const r = s.last_run
      if (!r) return s
      // A run with an id has its own note or none: the day's first note is another run's (a failed rerun would read as that
      // run's ok). The day's note is for a run Chronos gave no id, and even then it never turns a failure into a success.
      const n = r.run_id ? this.sidecar.note(r.run_id) : this.noteByDay(s.id, r.ds)
      if (!n) return s
      const borrowed = !r.run_id
      const keepFailure = borrowed && r.status !== 'ok' && n.status === 'ok'
      return {
        ...s,
        last_run: {
          ...r,
          // Chronos knows a session run only as ran/failed; the bridge knows why it failed (S3.3)
          // (a run Chronos closed as timed_out or session_ended that the agent then finished fine is ok here)
          ...(n.status &&
          n.status !== 'running' &&
          !keepFailure &&
          (r.status === 'failed' ||
            r.status === 'ok' ||
            ((r.status === 'timed_out' || r.status === 'session_ended') && n.status === 'ok'))
            ? { status: n.status }
            : {}),
          ...(withMainMark(n) ? { summary: (withMainMark(n) as string).slice(0, 280) } : {}),
          ...(n.late_note ? { late_note: n.late_note.slice(0, 280) } : {}),
          ...(n.report ? { has_report: true } : {}),
        },
      }
    }),
  }
}

export function noteByDay(this: ScheduleService, id: string, ds: string) {
  return this.sidecar.runsOf(id).find(([, n]) => n.ds === ds)?.[1]
}

/** Packs and finished runs of background jobs with memory (job-memory-background.ts). A failure here never stops a refresh. */
export async function syncJobMemory(this: ScheduleService, snap: ScheduleSnapshotT) {
  // No read of the registry has worked yet (a restart into a failing scheduler): the degraded snapshot has no jobs, and syncing
  // against it would prune the packs of jobs that still exist. Packs are only pruned after an authoritative read.
  if (!this.lastGood) return
  try {
    await syncBackgroundMemory({
      chronos: this.chronos(),
      mem: this.jobMemory,
      sidecar: this.sidecar,
      snap,
      state: this.bgMemory,
      now: () => this.now(),
      memoryDirNow: () => {
        const dir = this.chronosLimits()?.memory_dir
        return typeof dir === 'string' ? dir : undefined
      },
    })
  } catch (e) {
    this.log('job memory sync failed', { error: (e as Error).message })
  }
}

const STUCK_REPEAT_MS = 24 * 3600_000

export function sendStatus(this: ScheduleService, snap: ScheduleSnapshotT) {
  this.statusHealth = snap.health
  const sig = new Map(snap.schedules.map((s) => [s.id, `${s.etag}|${s.state_rev}`]))
  const healthSig = JSON.stringify([
    snap.health.state,
    snap.health.paused_all,
    snap.health.tz,
    snap.health.issues.map((i) => [i.code, i.schedule_id]),
  ])
  const stuck = snap.health.state === 'stuck'
  // A bad first read needs a second look. Remember the outage through restarts, until a good read. One that comes and goes is told
  // once a day at most: a new outage inside that day waits for its end, so one that lasts is still told.
  const toldAt = this.sidecar.all.notified['scheduler-stuck-last'] ?? Number.NEGATIVE_INFINITY
  if (!stuck) {
    this.wasStuck = false
    this.sidecar.clearNotified('scheduler-stuck')
  } else if (
    this.statusSig !== null &&
    !this.wasStuck &&
    !this.sidecar.wasNotified('scheduler-stuck') &&
    this.now() - toldAt >= STUCK_REPEAT_MS
  ) {
    const code = snap.health.issues.find((i) => i.severity === 'error')?.code ?? 'stuck'
    this.pendingAlerts.unshift({ kind: 'scheduler_stuck', key: `stuck:${code}:${this.now()}` })
  }
  if (this.statusSig === null) {
    // the first look is a baseline: the app asks for the list itself when it opens the tab
    this.statusSig = sig
    this.healthSig = healthSig
    if (!this.pendingAlerts.length) return
  }
  const changed: Array<{ id: string; etag: string; state_rev: string }> = []
  for (const s of snap.schedules)
    if (this.statusSig.get(s.id) !== `${s.etag}|${s.state_rev}`)
      changed.push({ id: s.id, etag: s.etag, state_rev: s.state_rev })
  const removed = [...this.statusSig.keys()].filter((id) => !sig.has(id))
  const alert = this.pendingAlerts.shift() ?? null
  if (!changed.length && !removed.length && !alert && healthSig === this.healthSig) return
  this.statusSig = sig
  this.healthSig = healthSig
  const sent = this.ctx.transport.sendEphemeral(
    scheduleStatusFrame(this.now(), {
      health: withoutJobNames(snap.health),
      changed: changed.slice(0, 200),
      removed: removed.slice(0, 200),
      alert,
    }),
  )
  if (sent && alert?.kind === 'scheduler_stuck') {
    this.wasStuck = true
    this.markAll(['scheduler-stuck', 'scheduler-stuck-last'])
  }
  if (this.pendingAlerts.length) void this.enqueue(async () => sendQueuedAlert.call(this))
}

/**
 * The next waiting alert, alone: no signatures, no stuck state. The call that queued it may be older than a refresh that has
 * run since, and replaying its snapshot would put that refresh's signatures back. The health is the one the last status told
 * the app (a degraded one while the scheduler is down): the last good snapshot's would clear the app's banner.
 */
function sendQueuedAlert(this: ScheduleService) {
  const health = this.statusHealth
  if (!health || !this.gate()) return
  const alert = this.pendingAlerts.shift()
  if (!alert) return
  this.ctx.transport.sendEphemeral(
    scheduleStatusFrame(this.now(), { health: withoutJobNames(health), changed: [], removed: [], alert }),
  )
  if (this.pendingAlerts.length) void this.enqueue(async () => sendQueuedAlert.call(this))
}

/** Failures and holds the bridge has not yet reported (S3.6, S6.3). Each is reported once per cause. */
export async function noticesFor(this: ScheduleService, snap: ScheduleSnapshotT) {
  const cutoff = noticeCutoff(this)
  const old: OldMiss[] = []
  for (const { id, run_id, outcome } of this.chronos()?.unsent ?? []) {
    const key = `unsent|${run_id}`
    if (this.toldResults.has(key) || this.sidecar.wasNotified(key)) continue
    const job = snap.schedules.find((s) => s.id === id)
    if (!job || !this.gate()) continue
    const name = `Scheduled job "${safeLine(job.name)}"`
    let text = `${name} finished.`
    if (outcome !== 'ok') {
      text = `${name} didn't run because you reached your usage limit.`
      // A newer run may already have done the work. Never suggest running it again in that case.
      if (job.last_run?.run_id !== run_id) text += ' Open Schedules.'
      else if (outcome === 'retry') text += ' It will run again by itself after the reset.'
      else if (outcome === 'event') text += ' An event run is not repeated.'
      else text += " It won't try again. Press Run now after the reset."
    }
    const told = () => {
      this.toldResults.add(key)
      if (!this.sidecar.wasNotified(key)) this.markAll([key])
    }
    try {
      // marked once the notice is on file to go out: stopped between the two, it goes out again as the same message, never not at all
      await postSystemNotice(this.ctx, text, {
        thread: this.threadOfJob(id),
        id: `m_${run_id.slice(2)}`,
        throwIfUnsent: true,
        onQueued: told,
      })
      told()
    } catch {
      // not on file, so not marked: told at the next look
    }
  }
  for (const s of snap.schedules) {
    const r = s.last_run
    // `ds` is a run key (a date, or a slot like 2026-10-05T0945): its DATE is what ages out, never the whole string
    if (r && FAILURE_STATUSES.has(r.status) && !isUsageLimitRun(r) && dateOfRunKey(r.ds) >= cutoff) {
      // A run with an id is told by that id alone: the day's key was marked by an earlier failure of the day (the one that woke
      // Main, or one before a repair), and a later failed run is a new failure. Without an id the day's key is all there is.
      const all = failKeys(s.id, r.run_id, r.ds, r.status)
      const keys = r.run_id ? all.slice(0, 1) : all
      if (!keys.some((k) => this.sidecar.wasNotified(k))) await this.reportFailure(s, r.status, r.ds, keys)
    }
    const slot = missOfJob(this, s)
    if (slot !== undefined) {
      // One notice per job per DAY: with several fire times, each slot a closed session misses would otherwise say it again.
      const ds = dateOfRunKey(slot)
      const keys = failKeys(s.id, undefined, ds, 'missed')
      // The one-time job stays missed indefinitely, past the usual eight days of notice history. By its run key: `when.at` changes with the Mac's zone.
      const at = s.when?.type === 'once' ? s.when.at : undefined
      const once = at ? [`once-miss|${s.id}|${slot}`] : []
      keys.push(...once)
      // a slot the plan's usage limit stopped (its own slot, not its day) is not one nobody was there for: an older Chronos still calls it missed once its window closes
      const limitedDay = !!r && isUsageLimitRun(r) && r.ds === slot
      if (limitedDay || keys.some((k) => this.sidecar.wasNotified(k))) {
        // told under the day's key alone (before this Talos), or by the usage limit: kept past the eight days, so it is not told again
        if (once[0] && !this.sidecar.wasNotified(once[0])) this.markAll(once)
      } else if (!this.sidecar.wasNotified(quietMissKey(s.id, slot))) {
        // A quiet miss is marked as told, so it is not announced later, when the job is switched on or the session wakes. The
        // mark is of its slot alone: the day's key is for told misses, so a later slot the same day still gets its notice.
        if (this.quietMiss(s, snap.health, slot)) this.markAll([quietMissKey(s.id, slot), ...once])
        else if (ds >= cutoff) await this.reportFailure(s, 'missed', ds, keys, slot)
        else old.push({ name: s.name, ds: at ? dateOfRunKey(at) : ds, keys })
      }
    }
    if (s.today === 'held' && this.managed(snap)) await this.noticeHeld(s)
  }
  await tellOldMisses(this, old)
}

/** The first date that is still news: a failure or miss of an earlier day gets no row of its own. */
const noticeCutoff = (svc: ScheduleService): string => svc.iso(svc.now() - NOTICE_MAX_AGE_MS).slice(0, 10)

type OldMiss = { name: string; ds: string; keys: string[] }
const OLD_MISSES_NAMED = 5

/**
 * Misses first seen days later (the Mac was off): one line for all of them in the main chat, with no separate alert or repair. They
 * have the keys of a miss told at once, so none is told twice; asked again here, since another refresh may have told them meanwhile.
 */
async function tellOldMisses(svc: ScheduleService, old: OldMiss[]) {
  const untold = old.filter((m) => !m.keys.some((k) => svc.sidecar.wasNotified(k)))
  if (!untold.length || !svc.markAll(untold.flatMap((m) => m.keys))) return
  await postSystemNotice(svc.ctx, oldMissesText(untold))
}

export function oldMissesText(old: ReadonlyArray<Pick<OldMiss, 'name' | 'ds'>>): string {
  const day = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })
  const on = (m: Pick<OldMiss, 'ds'>) => day.format(new Date(`${m.ds}T00:00:00Z`))
  const [only] = old
  if (only && old.length === 1)
    return `Scheduled job "${safeLine(only.name)}" was missed on ${on(only)}. Open Schedules.`
  const named = old.slice(0, OLD_MISSES_NAMED).map((m) => `"${safeLine(m.name)}" (${on(m)})`)
  const more = old.length - named.length
  const list = more
    ? `${named.join(', ')} and ${more} more`
    : `${named.slice(0, -1).join(', ')} and ${named.at(-1) as string}`
  return `Scheduled jobs ${list} were missed. Open Schedules.`
}

/** The run key of the slot Chronos shows for a job (today's date when it showed none). */
export function missedSlot(this: ScheduleService, jobId: string): string {
  return this.chronos()?.dayOf(jobId) ?? this.iso().slice(0, 10)
}

/**
 * The latest missed slot, including earlier today. Never a wake_me timer: one the scheduler missed is sent late (wake-me/service.ts). Never a check-in
 * either: a Mac closed in the evening misses the day's last check every time, and the next check covers it.
 */
export function earlierMiss(this: ScheduleService, jobId: string): string | undefined {
  return isWakeJobId(jobId) || this.isHeartbeatJob(jobId) ? undefined : this.chronos()?.missOf(jobId)?.ds
}

/**
 * The run key of the miss a job has to answer for, or undefined: what the thread's row and the heartbeat's list both read. Today's,
 * or the last day's: a window that closes at midnight or later, or while the Mac sleeps past midnight, is first seen when `today`
 * is already the next run.
 */
const missOfJob = (svc: ScheduleService, s: ScheduleT): string | undefined =>
  isWakeJobId(s.id) ? undefined : (svc.earlierMiss(s.id) ?? (s.today === 'missed' ? svc.missedSlot(s.id) : undefined))

/**
 * Is the thread's own session at rest? Only a running supervisor's word counts: a dead one leaves `parked` in workers.json for
 * good (the same two checks as `thread_session status`).
 */
export function sessionResting(this: ScheduleService, threadId: string): boolean {
  const lead = leadThreadFor(this.ctx.config.config, threadId)
  if (lead === undefined) return false
  const file = this.workers.read()
  if (!file || !supervisorFresh(file, this.now()) || !file.supervisor.workers_supported) return false
  const e = file.threads[lead]
  // only the owner's own stop is a session at rest: an idle park looks the same whether the session was just unused or Main was down
  // or the Mac asleep at the slot, so the owner is told; a crash, a restart or any other end likewise
  return e?.state === 'parked' && e.stopped_why === 'owner'
}

/**
 * A miss the owner is not told about: nobody expected the run (the job is off or paused, which is what the app's off switch
 * does, or everything is paused: Chronos still calls such a slot missed; or it was so when the window closed), or the owner stopped the job's thread session and it
 * holds no offer of that slot. An offer it was sent and never started (or gave back with SKIP) decides: only the latter is quiet.
 */
export function quietMiss(
  this: ScheduleService,
  s: ScheduleT,
  health: SchedulerHealthT,
  slot = this.missedSlot(s.id),
): boolean {
  if (!s.enabled || s.paused || health.paused_all) return true
  // It may be on by now and have been off at the time: Chronos remembers (paused, held, or changed since).
  const miss = this.chronos()?.missOf(s.id)
  if (miss?.quiet && miss.ds === slot) return true
  if (!this.sessionResting(this.threadOfJob(s.id).id)) return false
  return !this.sidecar
    .offersOfDay(s.id, dateOfRunKey(slot))
    .some((o) => o.trigger === 'clock' && o.ds === slot && !o.released)
}

/** The jobs whose latest run was missed and is worth telling: the heartbeat's "schedule failures" source reads these. */
export function missedJobs(this: ScheduleService) {
  const snap = this.lastGood
  if (!snap) return []
  const cutoff = noticeCutoff(this)
  return snap.schedules.flatMap((s) => {
    const slot = missOfJob(this, s)
    if (slot === undefined || dateOfRunKey(slot) < cutoff) return []
    if (this.quietMiss(s, snap.health, slot) || this.sidecar.wasNotified(quietMissKey(s.id, slot))) return []
    const ds = dateOfRunKey(slot)
    return [{ id: s.id, name: s.name, ds, why: this.missedWhy(s.id, ds, slot, s.when) }]
  })
}

/** Marks every key in one save; false when it is refused, so the caller does not post a notice that noticesFor will repeat. */
export function markAll(this: ScheduleService, keys: string[]): boolean {
  return this.sidecar.markAllNotified(keys, this.now())
}

export async function reportFailure(
  this: ScheduleService,
  s: ScheduleT,
  status: string,
  ds: string,
  keys: string[],
  /** The run key of the slot, for a miss. */
  slot?: string,
) {
  if (!this.markAll(keys)) return
  await this.jobFailed({
    id: s.id,
    name: s.name,
    status,
    ds,
    runId: status === 'missed' ? undefined : s.last_run?.run_id,
    row: true,
    slot,
  })
}

/** How long a "paused because its thread is archived" mark may sit before it is renewed, so the sidecar's 8-day prune never drops it. */
const ARCHIVED_MARK_RENEW_MS = 24 * 3600_000

/** The wait after a first failed pause, doubled with each failure up to the ceiling: a pause that keeps failing spawns Chronos each time. */
const PAUSE_RETRY_FIRST_MS = 60_000
const PAUSE_RETRY_MAX_MS = 4 * 3600_000

/** Per job and thread, in memory: how many pauses failed, when the next try is due, and whether the refusal is one a retry cannot mend. */
type PauseRetry = { failures: number; nextAt: number; lasting: boolean }
const pauseRetries = new WeakMap<ScheduleService, Map<string, PauseRetry>>()

/** Pauses in flight, per service: two overlapping refreshes must not both pause the job and both say so (the mark comes after). */
const pausing = new WeakMap<ScheduleService, Set<string>>()

/** Puts a mark's date forward once it is a day old, so the sidecar's 8-day prune never drops a mark that is still needed. */
function renewMark(svc: ScheduleService, key: string) {
  const at = svc.sidecar.all.notified[key]
  if (at !== undefined && svc.now() - at > ARCHIVED_MARK_RENEW_MS) svc.sidecar.markNotified(key, svc.now())
}

/**
 * A background job (one that does not run in the session) whose result thread is archived has nowhere the owner would
 * look: pause it and say so in the default thread. Once per job and thread: if the owner resumes it as it is, that is
 * their call, and its results go to the default thread (headlessJobThread). A session job needs none of this: its offer
 * already goes to the default thread (threadOfJob) and the agent answers there.
 */
export async function pauseJobsOfArchivedThreads(this: ScheduleService, snap: ScheduleSnapshotT) {
  if (!this.managed(snap)) return // a registry Talos only lists is never paused by Talos (S3.7)
  for (const s of snap.schedules) {
    const t = this.sidecar.threadOf(s.id)
    const live = t ? this.ctx.config.thread(t) : undefined
    // a result thread the owner DELETED (its id is in deleted_threads) is as good as archived: nobody would look there, and the id is
    // never reused. A thread that is merely missing from the config (a hand edit, a reset) keeps the old behaviour: nothing is paused
    const deleted = t !== null && !live && (this.ctx.config.config.deleted_threads ?? []).includes(t)
    const thread = t && deleted ? { id: t, name: 'a deleted thread', archived: true, gone: true } : live
    if (!thread?.archived || runsInSession(s)) {
      if (thread && !thread.archived) {
        // unarchived: a later archive starts afresh, so the saved marks go too (else the 8-day prune would swallow a re-archive)
        pauseRetries.get(this)?.delete(`archived-thread|${s.id}|${thread.id}`)
        this.sidecar.clearNotified(`archived-thread|${s.id}|${thread.id}`)
        this.sidecar.clearNotified(`archived-thread-failed|${s.id}|${thread.id}`)
      } else if (thread) pauseRetries.get(this)?.delete(`archived-thread|${s.id}|${thread.id}`)
      continue
    }
    const key = `archived-thread|${s.id}|${thread.id}`
    const at = this.sidecar.all.notified[key]
    if (at !== undefined) {
      renewMark(this, key)
      continue
    }
    if (s.paused || !s.enabled) continue // nothing will run; if it is turned back on later it is handled then
    const retry = pauseRetries.get(this)?.get(key)
    if (retry && (retry.lasting || this.now() < retry.nextAt)) {
      renewMark(this, `archived-thread-failed|${s.id}|${thread.id}`)
      continue
    }
    const busy = pausing.get(this) ?? new Set<string>()
    pausing.set(this, busy)
    if (busy.has(key)) continue
    busy.add(key)
    try {
      await pauseOne.call(this, s, key, thread, 'gone' in thread)
    } finally {
      busy.delete(key)
    }
  }
}

async function pauseOne(
  this: ScheduleService,
  s: ScheduleT,
  key: string,
  thread: { id: string; name: string },
  gone = false,
) {
  const fallback = defaultThreadRef(this.ctx)
  const job = `Scheduled job "${safeLine(s.name)}" posts its results to ${gone ? 'a thread that was deleted' : `"${safeLine(thread.name)}", which is archived`}`
  try {
    await this.adapter.setPaused({ id: s.id }, true)
  } catch (e) {
    this.log('job of an archived thread could not be paused', { job: s.id, error: (e as Error).message })
    // Not marked as handled: it is tried again, later each time. Only a timeout or a Chronos that would not run or exited with
    // an error can pass; any other refusal is final until the bridge restarts. The owner hears of the failure once.
    const retries = pauseRetries.get(this) ?? new Map<string, PauseRetry>()
    pauseRetries.set(this, retries)
    const failures = (retries.get(key)?.failures ?? 0) + 1
    const mayPass = e instanceof AdapterError && (e.kind === 'timeout' || e.kind === 'spawn' || e.kind === 'exit')
    retries.set(key, {
      failures,
      nextAt: this.now() + Math.min(PAUSE_RETRY_FIRST_MS * 2 ** (failures - 1), PAUSE_RETRY_MAX_MS),
      lasting: !mayPass,
    })
    const failed = `archived-thread-failed|${s.id}|${thread.id}`
    if (this.sidecar.wasNotified(failed)) {
      renewMark(this, failed)
      return
    }
    if (!this.sidecar.markNotified(failed, this.now())) return
    await postSystemNotice(
      this.ctx,
      `${job}, and it could not be paused. Until you unarchive the thread or give the job another thread in Schedules, its results go to "${safeLine(fallback.name)}".`,
      { thread: fallback },
    )
    return
  }
  pauseRetries.get(this)?.delete(key)
  // Marked only once the pause is in: the mark is what stops the job from being paused again after the owner resumes it. A
  // refused save is not repeated, as the job now reads paused and is skipped by the caller.
  this.sidecar.markNotified(key, this.now())
  await postSystemNotice(
    this.ctx,
    `${job}, so it is paused. ${gone ? 'Give' : 'Unarchive the thread or give'} the job another thread in Schedules, then resume it. If you resume it as it is, its results go to "${safeLine(fallback.name)}".`,
    { thread: fallback },
  )
  this.chronos()?.invalidate()
}

/** Only a job never offered might have been missed because the computer was asleep. */
export function missedWhy(
  this: ScheduleService,
  jobId: string,
  day: string | undefined,
  slot = this.missedSlot(jobId),
  when?: ScheduleT['when'],
): string {
  // only the missed slot's own offers speak: an earlier slot that was offered and ran says nothing of this one
  // ...and an offer that did run is not one that "never started" (a one-shot moved to a later time the same day keeps its key)
  const unrun = (o: { run_id: string }) => !this.sidecar.inflightOf(o.run_id)?.closed
  const offers = day
    ? this.sidecar.offersOfDay(jobId, day).filter((o) => o.trigger === 'clock' && o.ds === slot && unrun(o))
    : []
  const last = offers.sort((a, b) => a.at - b.at)[offers.length - 1]
  if (!last) {
    // These are already local clock readings. Match a multi-time slot only against the job's own times.
    let time = when && 'time' in when ? when.time : undefined
    if (when?.type === 'times') time = when.times.find((t) => slot === `${day}T${t.replace(':', '')}`)
    // a one-time job's day can be another one here than in its run key
    const at = when?.type === 'once' ? when.at : day && time ? `${day}T${time}` : undefined
    const due = at ? `It was set for ${shortWhen(`${at}Z`, 'UTC')}. ` : ''
    return due + say({ mac: 'Your Mac may have been asleep.', linux: 'Your computer may have been asleep.' })
  }
  if (last.released)
    return `It was skipped at its time (${safeLine(last.released.why)}) and did not come due again in its window.`
  return 'The session was asked to run it and never started it.'
}

/** A `system` row in the job's own thread (pin-notice path). */
export async function postFailure(
  this: ScheduleService,
  jobId: string,
  name: string,
  status: string,
  ds?: string,
  /** Main was woken to fix it (service-repair.ts): the row says so instead of sending the owner to Schedules. */
  repairing = false,
  slot?: string,
) {
  // a run Talos ended itself says by what (chronos_runlog.py INTERRUPT_SUMMARY)
  const job = this.lastGood?.schedules.find((s) => s.id === jobId)
  const run = job?.last_run
  const ended = run?.status === status ? /^Interrupted: (.+)\.$/.exec(run.summary ?? '')?.[1] : undefined
  const why = ended ?? FAILURE_WORDS[status] ?? status
  const text =
    status === 'missed'
      ? `Scheduled job "${safeLine(name)}" was missed. ${this.missedWhy(jobId, ds, slot, job?.when)} Open Schedules.`
      : `Scheduled job "${safeLine(name)}" didn't finish: ${why}. ${repairing ? 'Main is looking into it.' : 'Open Schedules.'}`
  await postSystemNotice(this.ctx, text, { thread: this.threadOfJob(jobId) })
}

/** Told once: this version of the job is on hold. */
export const heldKey = (s: Pick<ScheduleT, 'id' | 'content_hash'>) => `held|${s.id}|${s.content_hash}`

/** The job's files changed outside the app: Chronos holds it. Tell the session once per version (S6.3). */
export async function noticeHeld(this: ScheduleService, s: ScheduleT) {
  const key = heldKey(s)
  if (this.sidecar.wasNotified(key)) return
  if (!this.sidecar.markNotified(key, this.now())) return
  const ts = this.iso()
  await this.ctx.emit(
    scheduleHeldNotification({
      thread: this.threadOfJob(s.id),
      jobId: s.id,
      at: ts,
      ts,
      id: `held-${s.id}-${s.content_hash.slice(7, 19)}`,
    }),
  )
}
