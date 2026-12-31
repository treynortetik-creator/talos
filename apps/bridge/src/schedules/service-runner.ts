// The session runner and its claims (docs/SCHEDULES.md S3.3): the tick, offers, heartbeat slots, orphans and time-outs.
// Moved out of service.ts unchanged; each function runs with `this` set to the ScheduleService.
import { createHash } from 'node:crypto'
import {
  heartbeatConfigFromMeta,
  isWakeJobId,
  neutralizeControlTags,
  newUlid,
  type SchedulerAdapter,
  safeLine,
  supervisorFresh,
  threadSessionMode,
} from '@talos-app/protocol'
import { postSystemNotice } from '../context.ts'
import { coldAfterMs } from '../heartbeat/cold.ts'
import { BUSY_SUMMARY } from '../heartbeat/run-parts.ts'
import type { RunOutput } from '../heartbeat/runner.ts'
import { runNowCheck } from '../heartbeat/tested.ts'
import { scheduleRunNotification } from '../notify.ts'
import { runEnded } from '../router/reasons.ts'
import { lookAtLimits } from '../wake-me/limit-reset.ts'
import { WorkerStore } from '../worker/store.ts'
import type { AdapterError, ChronosAdapter } from './chronos-adapter.ts'
import { memoryForRun } from './job-memory-run.ts'
import { startedKey } from './kv-prune.ts'
import { mustAskDue } from './refresh-when.ts'
import { RUNNING_LONG_TEXT, readChronosLimits, runTimeoutMs, visiblyWorking } from './run-limits.ts'
import { awakeAge } from './run-sleep.ts'
import type { ScheduleService } from './service.ts'
import { excerptOf, failKeys } from './service-shared.ts'
import { MAX_SKIPS_PER_SLOT, type Offer } from './sidecar.ts'

/** Offers the jobs a live session may take now, asking Chronos only when there can be one, and keeps its session heartbeat fresh. */
export async function runnerTick(this: ScheduleService): Promise<void> {
  if (!this.gate()) return
  this.sidecar.flush(this.now(), this.chronos()?.unsent) // a write that failed or was refused earlier goes out now
  // First: it needs only the sidecar and the last snapshot, so a scheduler that is down cannot hold the owner's alert back.
  if ((await this.checkRepairs()) > 0)
    await this.refresh().catch((e) =>
      this.log('refresh after a repair deadline failed', { error: (e as Error).message }),
    )
  const d = await this.ensure()
  if (d.state !== 'ready') return
  retryUpdate.call(this, d.chronos)
  // Start-up could not sweep when its first discovery went unanswered: finish that once discovery has recovered.
  if (!this.sweptOrphans || this.orphansPending) await this.sweepOrphans()
  if (!this.managed()) {
    if (!this.lastGood) await this.refresh()
    if (!this.managed()) return // no offers while Chronos's own timers could double-fire (S3.7)
  }
  let due: Awaited<ReturnType<SchedulerAdapter['dueForSession']>>
  try {
    due = mustAskDue.call(this) ? await d.adapter.dueForSession(this.deps.instance) : []
  } catch (e) {
    this.onProblem(e as AdapterError)
    return
  }
  for (const j of due) {
    if (!this.gate()) return
    const prev = this.sidecar.offerFor(j.id, j.ds, j.fire_at)
    // An offer this bridge already sent stands, unless the session gave it back with SKIP before claiming anything (the
    // owner paused the job and resumed it, say): Chronos lists the job as due again, so it is offered again, a few times at most.
    if (prev && prev.instance === this.deps.instance && (!prev.released || (prev.skips ?? 0) >= MAX_SKIPS_PER_SLOT))
      continue
    const claimed = prev && this.sidecar.inflightOf(prev.run_id)
    if (claimed && !claimed.closed) continue
    try {
      await this.offer(j.id, j.ds, j.fire_at, j.window_ends, 'clock', false)
    } catch (e) {
      this.log('schedule offer failed', { job: j.id, error: String(e) })
    }
  }
  await this.expireRuns()
  // wakes a crash, a missed window or the owner's own delete left behind
  if (this.gate()) await this.wakeMe.sweep()
  // not awaited: it sets and cancels through the queue this tick may be running in
  if (this.gate()) void lookAtLimits(this)
}

/** A put-off update is tried this long after the last try, twice as long after the second, up to six times. */
export const UPDATE_RETRY_MS = 5 * 60_000

/**
 * An update of the scheduler's files that had to wait (a job was running) is tried again as soon as no job runs, not at the next
 * release. The script asks Chronos itself before it touches anything; this only saves it a try while the last snapshot shows a run.
 * Not waited for: the script takes seconds, and the schedule queue goes on.
 */
export function retryUpdate(
  this: ScheduleService,
  chronos: Pick<ChronosAdapter, 'updatePending' | 'updateScheduler'> | undefined,
): void {
  const t = this.updateRetry
  if (!chronos || t.running) return
  if (!chronos.updatePending()) {
    t.tries = 0
    t.nextAt = 0
    return
  }
  if (this.now() < t.nextAt || this.lastGood?.schedules.some((s) => s.today === 'running')) return
  t.running = true
  t.tries++
  t.nextAt = this.now() + UPDATE_RETRY_MS * Math.min(t.tries, 6)
  void chronos
    .updateScheduler({ unseen: true })
    .then((r) => this.log('put-off scheduler update tried again', { how: r.how, said: r.text }))
    .catch((e) => this.log('put-off scheduler update failed', { error: (e as Error).message }))
    .finally(() => {
      t.running = false
      if (this.gate()) void this.enqueue(() => this.refresh(true)).catch(() => {})
    })
}

export const helperHash = (task: { guard: string | null; prompt: string }) =>
  createHash('sha256')
    .update(JSON.stringify([task.guard, task.prompt]))
    .digest('hex')

/**
 * Records the offer in the sidecar FIRST, then sends one `schedule_run` notification (S3.3). Returns the run id, or why
 * the job could not be offered.
 */
export async function offer(
  this: ScheduleService,
  id: string,
  ds: string | null,
  fireAt: string | null,
  windowEnds: string | null,
  trigger: 'clock' | 'run_now',
  again: boolean,
  /** Set to true just before the step that can start the job (the offer is recorded): a throw after it may have started it. */
  progress?: { started: boolean },
  /** A repair: the run is claimed for `ds`, not for the day Chronos would pick, and not at all once the owner has paused the job since it failed. */
  repair = false,
): Promise<
  | { ok: true; runId: string; untested?: boolean }
  | { ok: false; code: 'held' | 'schedule_invalid' | 'schedule_not_found'; testRequired?: string }
> {
  // A wake_me timer is never a schedule_run: the bridge delivers its note as the agent's own words (wake-me/service.ts).
  if (isWakeJobId(id)) return this.wakeMe.onDue(id, trigger)
  const d = this.adapter
  const sp = await d.sessionPrompt(id)
  if (!sp.ok) {
    if (sp.code === 'held') await this.noticeHeldById(id)
    return { ok: false, code: sp.code }
  }
  // A heartbeat job never reaches the agent through here: its slot is a check the bridge runs itself (docs/HEARTBEAT.md). This is
  // the one place every route to a `schedule_run` notification passes (the clock, Run now, a re-offer after an edit).
  // Fail closed: if the job cannot be read, nobody can say it is not a heartbeat, so it is not offered to the agent either.
  let detail: Awaited<ReturnType<SchedulerAdapter['detail']>> | undefined
  try {
    detail = await d.detail(id, null)
  } catch (e) {
    this.log('job not readable at its slot; not offered', { job: id, error: (e as Error).message })
    await this.noticeUnreadableAtSlot(id, ds)
    return { ok: false, code: 'schedule_invalid' }
  }
  if (!detail) return { ok: false, code: 'schedule_not_found' }
  const hb = heartbeatConfigFromMeta(detail.detail.schedule.meta)
  // Run now is judged on the job as it is NOW (this fresh read), never on a snapshot that may be stale: every route to a manual
  // heartbeat run, the tool re-offer included, passes here (docs/HEARTBEAT.md "A test before turning on"). Untested, it runs and
  // `untested` is the owner's warning; settings that do not parse strictly are refused.
  const check =
    hb && trigger === 'run_now' ? runNowCheck(this.ctx.paths.home, this.now(), detail.detail.schedule) : null
  if (check && typeof check === 'object') return { ok: false, code: 'schedule_invalid', testRequired: check.refuse }
  if (hb && progress) progress.started = true
  if (hb) {
    const r = this.startHeartbeat({ id, ds, fireAt, windowEnds, trigger, again, hb, contentHash: sp.contentHash })
    return check === 'untested' && r.ok ? { ...r, untested: true } : r
  }
  const snap = this.lastGood ?? (await this.safeSnapshot())
  const job = snap.schedules.find((s) => s.id === id)
  const before = this.sidecar.offerFor(id, ds ?? '', fireAt)
  // A send the channel rejected may still have reached the session: its retry carries the SAME run id, so a notification that
  // did land and its retry are one claim (toolRunStart answers the second one "running elsewhere"), never two.
  const runId = trigger === 'clock' && before?.released?.why === SEND_FAILED_WHY ? before.run_id : `r_${newUlid()}`
  const memory = memoryForRun(this.jobMemory, this.sidecar, id, sp.prompt)
  const thread = this.threadOfJob(id)
  // A short job costs less inline than another helper call. Leave thread-owned jobs and outside memory on their own paths.
  const text = [sp.guard, sp.prompt].join('\n')
  const byRun =
    !memory &&
    text.length >= 1000 &&
    threadSessionMode(this.ctx.config.config, thread.id) === 'shared' &&
    neutralizeControlTags(text) === text
  const o: Offer = {
    id,
    ds: ds ?? '',
    run_id: runId,
    fire_at: fireAt,
    window_ends: windowEnds,
    trigger,
    again,
    ...(repair ? { repair: true as const } : {}),
    content_hash: sp.contentHash,
    ...(byRun ? { helper_hash: helperHash(sp) } : {}),
    ...(memory ? { memory_binding: memory.binding, memory_epoch: memory.epoch } : {}),
    instance: this.deps.instance,
    at: this.now(),
    // a re-offer keeps the counts of the offers before it
    ...(trigger === 'clock' && before?.skips ? { skips: before.skips } : {}),
    ...(trigger === 'clock' && before?.fails ? { fails: before.fails } : {}),
  }
  if (progress) progress.started = true
  if (!this.sidecar.recordOffer(o)) return { ok: false, code: 'schedule_invalid' }
  const ts = this.iso()
  try {
    await this.ctx.emit(
      scheduleRunNotification({
        thread,
        byRun,
        runId,
        jobId: id,
        name: job?.name ?? id,
        ds: ds ?? undefined,
        fireAt: fireAt ?? undefined,
        windowEnds: windowEnds ?? undefined,
        guard: sp.guard,
        prompt: sp.prompt,
        memory: memory?.block ?? null,
        ts,
      }),
    )
  } catch (e) {
    // The offer is recorded but the channel refused the send: give the slot back so a later tick offers it again (with this
    // run id, above), MAX_SKIPS_PER_SLOT offers in all, SKIPs included, then it is reported as failed. Without this the recorded offer stands and the job is never sent.
    if (trigger === 'clock') {
      const released = this.sidecar.releaseOffer(runId, SEND_FAILED_WHY, this.now(), true)
      const offers = this.sidecar.offerByRun(runId)?.skips ?? 1
      // No try left (or the release could not be saved, so none will come): the owner is told, never left with a silent miss.
      if (!released || offers >= MAX_SKIPS_PER_SLOT) {
        // the owner is told it did not start: a send that threw but did land must not be claimed behind that report
        this.sidecar.giveUpOffer(runId)
        await this.slotNotStarted({
          key: `send|${id}|${ds ?? ''}`,
          id,
          ds: ds ?? '',
          trigger,
          runId,
          // this send and the failed ones before it, saved or not; an offer the session answered with SKIP is not a try
          tries: (o.fails ?? 0) + 1,
          why: SEND_FAILED_WHY,
        })
      }
    }
    throw e
  }
  return { ok: true, runId }
}

/**
 * A heartbeat slot: record the offer first (so the next tick does not start it again), then claim and run it in the
 * background. Returns at once; the run closes itself with `finish`, like a session run that reports done.
 */
export function startHeartbeat(
  this: ScheduleService,
  a: {
    id: string
    ds: string | null
    fireAt: string | null
    windowEnds: string | null
    trigger: 'clock' | 'run_now'
    again: boolean
    hb: NonNullable<ReturnType<typeof heartbeatConfigFromMeta>>
    contentHash: string
  },
): { ok: true; runId: string } | { ok: false; code: 'schedule_invalid' } {
  if (this.hbRunning.has(a.id)) return { ok: false, code: 'schedule_invalid' }
  const runId = `r_${newUlid()}`
  const o: Offer = {
    id: a.id,
    ds: a.ds ?? '',
    run_id: runId,
    fire_at: a.fireAt,
    window_ends: a.windowEnds,
    trigger: a.trigger,
    again: a.again,
    content_hash: a.contentHash,
    instance: this.deps.instance,
    at: this.now(),
  }
  // a new try after a claim that threw keeps the counts of the tries before it
  const before = a.trigger === 'clock' ? this.sidecar.offerFor(a.id, a.ds ?? '', a.fireAt) : undefined
  if (before?.skips) o.skips = before.skips
  if (before?.fails) o.fails = before.fails
  if (!this.sidecar.recordOffer(o)) return { ok: false, code: 'schedule_invalid' }
  this.hbRunning.add(a.id)
  void this.heartbeatRun(a, runId)
    .catch((e) => this.log('heartbeat run failed', { job: a.id, error: (e as Error).message }))
    .finally(() => this.hbRunning.delete(a.id))
  return { ok: true, runId }
}

export async function heartbeatRun(
  this: ScheduleService,
  a: Parameters<ScheduleService['startHeartbeat']>[0],
  runId: string,
): Promise<void> {
  const claimed = await this.enqueue(async () => {
    if (this.stopped) return null
    let r: Awaited<ReturnType<SchedulerAdapter['claim']>>
    try {
      r = await this.adapter.claim(a.id, {
        runId,
        ds: a.trigger === 'run_now' ? null : a.ds,
        fireAt: a.fireAt,
        manual: a.trigger === 'run_now',
        again: a.again,
        bridgeInstance: this.deps.instance,
      })
    } catch (e) {
      // The scheduler did not answer (a timeout, a crash): nothing was claimed, so the slot is given back and a later tick
      // tries it again while it is still due. When the tries run out the owner is told; it is never dropped in silence.
      this.log('heartbeat claim failed', { job: a.id, error: (e as Error).message })
      await this.heartbeatClaimFailed(a, runId)
      return null
    }
    if (!r.ok) {
      // Another run of this job still holds the claim (a wake the agent is working on): the sources did not run. Say so in the
      // run list, quietly: no row in the thread, no source read. Any other refusal means another runner has it or it is done.
      if (r.reason === 'running_elsewhere') {
        this.sidecar.setNote(
          runId,
          {
            id: a.id,
            ds: a.ds ?? this.iso().slice(0, 10),
            status: 'skipped',
            trigger: a.trigger,
            started_at: this.iso(),
            finished_at: this.iso(),
            summary: BUSY_SUMMARY,
          },
          this.now(),
        )
        await this.refresh()
      }
      return null
    }
    this.noteSleep()
    this.sidecar.setInflight(runId, {
      id: a.id,
      ds: r.ds,
      fire_at: a.fireAt,
      instance: this.deps.instance,
      claimed_at: this.now(),
    })
    this.sidecar.setNote(
      runId,
      { id: a.id, ds: r.ds, status: 'running', trigger: a.trigger, started_at: this.iso() },
      this.now(),
    )
    return r
  })
  if (!claimed) return
  const name = this.lastGood?.schedules.find((s) => s.id === a.id)?.name ?? a.id
  const started = this.now()
  let out: RunOutput | null = null
  try {
    out = await this.heartbeat.run({
      jobId: a.id,
      jobName: safeLine(name),
      runKey: claimed.ds,
      config: 'config' in a.hb ? { config: a.hb.config, skipped: a.hb.skipped } : { problem: a.hb.problem },
      trigger: a.trigger,
      coldAfterMs: coldAfterMs(this.lastGood?.schedules.find((s) => s.id === a.id)?.when),
      runId,
    })
  } catch (e) {
    this.log('heartbeat run threw', { job: a.id, error: (e as Error).message })
  }
  if (out?.aborted) return // stopped mid-run: Chronos's claim is for the next bridge's orphan sweep, not for this one to close
  if (out?.wakeOpen) {
    // The agent has the pack. The claim stays open until schedule_run_done (or the run times out), and the items are shown
    // only then. The sidecar keeps the outcome now so the row says "Checked in" while it works.
    await this.enqueue(async () => {
      this.sidecar.setNote(
        runId,
        {
          id: a.id,
          ds: claimed.ds,
          status: 'running',
          wake: true,
          summary: out.summary.slice(0, 280),
          heartbeat: out.result,
        },
        this.now(),
      )
      await this.refresh()
    })
    return
  }
  const status: 'ok' | 'failed' = out ? out.status : 'failed'
  const summary = out?.summary ?? 'Check failed'
  const report = out?.report ?? 'The heartbeat run stopped with an error before it could report.'
  await this.enqueue(async () => {
    if (this.stopped) return
    const r = await this.adapter.finish(a.id, { runId, status, report })
    if (!r.ok) return
    this.closeInflight(runId, status)
    this.sidecar.setNote(
      runId,
      {
        id: a.id,
        ds: claimed.ds,
        status,
        summary: summary.slice(0, 280),
        report: excerptOf(report),
        finished_at: this.iso(),
        duration_s: Math.max(0, Math.round((this.now() - started) / 1000)),
        ...(out ? { heartbeat: out.result } : {}),
      },
      this.now(),
    )
    // The run said what failed in its own words; the generic "didn't finish" notice would repeat it. Without its own
    // line (the post itself failed), the generic notice is the only way the owner hears, so it is left to noticesFor.
    if (status === 'failed' && out?.said && this.markAll(failKeys(a.id, runId, claimed.ds, 'failed')))
      this.pendingAlerts.push({ kind: 'job_failed', key: `${a.id}:${claimed.ds}`.slice(0, 80) })
    await this.refresh()
  })
}

/** Why an offer was given back when the agent channel refused its notification; the retry of that slot reuses its run id. */
export const SEND_FAILED_WHY = 'the agent channel did not take it'
const CLAIM_FAILED_WHY = 'the scheduler did not answer'
/** The kept reason as the owner reads it: the stored words are compared (a retry reuses its run id), so they stay. */
const whyWords = (why: string): string => (why === SEND_FAILED_WHY ? "it couldn't be handed to your agent" : why)
const jobName = (name: string | undefined): string => (name ? `Scheduled job "${safeLine(name)}"` : 'A scheduled job')

/**
 * A heartbeat slot whose claim threw. The offer is released, so the runner tries the slot again on a later tick (at most
 * MAX_SKIPS_PER_SLOT tries in all). A Run now has no later tick, so it is reported at once. When the tries are used up:
 * one system row for the owner, a failed entry in the run list, and the failure alert, once per job and slot.
 */
export async function heartbeatClaimFailed(
  this: ScheduleService,
  a: Parameters<ScheduleService['startHeartbeat']>[0],
  runId: string,
): Promise<void> {
  const tries = (this.sidecar.offerByRun(runId)?.fails ?? 0) + 1
  const released = this.sidecar.releaseOffer(runId, CLAIM_FAILED_WHY, this.now(), true)
  const offers = this.sidecar.offerByRun(runId)?.skips ?? 1
  // A release that could not be saved leaves the offer standing (no retry will come), so that is reported as well.
  if (released && a.trigger === 'clock' && offers < MAX_SKIPS_PER_SLOT) return
  const ds = a.ds ?? this.iso().slice(0, 10)
  await this.slotNotStarted({
    key: `hb-claim|${a.id}|${a.trigger === 'run_now' ? runId : ds}`,
    id: a.id,
    ds,
    trigger: a.trigger,
    runId,
    tries,
    why: CLAIM_FAILED_WHY,
  })
}

/**
 * A slot that never started and has no try left (a heartbeat claim that threw, or a notification the agent channel kept
 * refusing): one system row for the owner, a failed entry in the run list, and the failure alert, once per key.
 */
export async function slotNotStarted(
  this: ScheduleService,
  f: { key: string; id: string; ds: string; trigger: 'clock' | 'run_now'; runId: string; tries: number; why: string },
): Promise<void> {
  if (this.sidecar.wasNotified(f.key) || !this.sidecar.markNotified(f.key, this.now())) return
  this.sidecar.setNote(
    f.runId,
    {
      id: f.id,
      ds: f.ds,
      status: 'failed',
      trigger: f.trigger,
      started_at: this.iso(),
      finished_at: this.iso(),
      summary: `Could not start: ${whyWords(f.why)}`,
    },
    this.now(),
  )
  const known = this.lastGood?.schedules.find((s) => s.id === f.id)?.name
  const count = f.tries > 1 ? ` (tried ${f.tries} times)` : ''
  await postSystemNotice(
    this.ctx,
    `${jobName(known)} could not start at its time: ${whyWords(f.why)}${count}. Open Schedules.`,
    { thread: this.threadOfJob(f.id) },
  )
  this.pendingAlerts.push({ kind: 'job_failed', key: `${f.id}:${f.ds}`.slice(0, 80) })
  await this.refresh()
}

/** One plain line per job and slot when the job could not be read at its slot (it is tried again on the next tick). */
export async function noticeUnreadableAtSlot(this: ScheduleService, id: string, ds: string | null) {
  const key = `unreadable|${id}|${ds ?? ''}`
  if (this.sidecar.wasNotified(key) || !this.sidecar.markNotified(key, this.now())) return
  const known = this.lastGood?.schedules.find((s) => s.id === id)?.name
  await postSystemNotice(
    this.ctx,
    `${jobName(known)} couldn't be read at its time, so it was not started. It is tried again shortly.`,
    { thread: this.threadOfJob(id) },
  )
}

export async function noticeHeldById(this: ScheduleService, id: string) {
  const s = (this.lastGood ?? (await this.safeSnapshot())).schedules.find((x) => x.id === id)
  if (s) await this.noticeHeld(s)
}

/**
 * A thread's own session outlives main's bridge (docs/OPTION-C.md "Thread schedules"). What became of the session that was told GO
 * for this open run: `up`, `ended`, or `unknown` while the supervisor's word is missing or stale (it may be restarting too), for as
 * long as the run may take. Null when no thread session has the run: it is main's. The bridge's note of the run may never have
 * reached the disk (it died first, or was offline), so the thread's claim is judged without it too.
 */
function threadRunState(svc: ScheduleService, runId: string): 'up' | 'ended' | 'unknown' | null {
  const run = svc.sidecar.inflightOf(runId)
  const by = new WorkerStore(svc.ctx.store.db).claimedBy(runId)
  // Without a note the claim is the only sign: the start-up prune has already dropped the run's startedKey row (kv-prune.ts)
  const claimer = by?.startsWith('worker:') ? by.slice('worker:'.length) : undefined
  const thread = run ? svc.ctx.store.kvGet(startedKey(runId)) : claimer
  if (run?.closed || !thread || by !== `worker:${thread}`) return null
  const file = svc.workers.read()
  const entry = file && supervisorFresh(file, svc.now()) ? file.threads[thread] : undefined
  // With no note there is no claim time: only a session that says it is over counts, and Chronos's own limit does the rest
  if (entry) return runEnded(entry, run?.claimed_at ?? Number.POSITIVE_INFINITY) ? 'ended' : 'up'
  return !run || svc.now() - run.claimed_at < runTimeoutMs(svc.chronosLimits()) ? 'unknown' : 'ended'
}

/** A thread's session is visibly working on a run it took at `claimedAt`: the supervisor's file is current, says busy, and it is still that session. */
function threadWorking(svc: ScheduleService, thread: string, claimedAt: number): boolean {
  const file = svc.workers.read()
  const entry = file && supervisorFresh(file, svc.now()) ? file.threads[thread] : undefined
  return entry?.state === 'busy' && !runEnded(entry, claimedAt)
}

export async function sweepOrphans(this: ScheduleService) {
  const d = this.disc
  if (d?.state !== 'ready' || !this.gate()) return
  let orphans: Awaited<ReturnType<SchedulerAdapter['orphanedSessionClaims']>>
  try {
    orphans = await d.adapter.orphanedSessionClaims(this.deps.instance)
  } catch (e) {
    this.onProblem(e as AdapterError)
    return
  }
  this.sweptOrphans = true
  this.orphansPending = false
  this.instances.prune(this.now())
  for (const o of orphans) {
    // Close only a claim whose owner is provably gone. A live bridge (a second agent folder, a test, a restart overlap)
    // keeps its run and is looked at again each tick until it is gone; an owner we cannot tell about is left to Chronos's stale_claim_min.
    // The sidecar's note knows who took the run over since: Chronos's owner file keeps naming the bridge that claimed it.
    // Without a note, that name is all there is (an older Chronos does not send it: left to stale_claim_min).
    const run = this.sidecar.inflightOf(o.runId)
    const owner = run?.instance || o.bridgeInstance || ''
    const session = threadRunState(this, o.runId)
    // A thread's run this bridge took over is judged again every tick: right after a restart the supervisor's file can still show
    // a session that died with the old bridge. Any other run of this bridge (main's own) is a live owner's, like any bridge's.
    const mine = owner === this.deps.instance
    if (!(mine && session)) {
      const state = this.instances.stateOf(owner)
      if (state !== 'gone') {
        if (state === 'alive') this.orphansPending = true // only an alive owner can still turn gone: look again on a later tick
        continue
      }
    }
    if (session === 'up' || session === 'unknown') {
      if (run && !mine && session === 'up') this.sidecar.setInflight(o.runId, { ...run, instance: this.deps.instance })
      this.orphansPending = true
      continue
    }
    try {
      await this.closeRun(o.id, o.ds, o.runId, 'session_ended', 'The session restarted mid-run.')
    } catch (e) {
      this.orphansPending = true // the scheduler did not answer: a run nobody works on must not stay open, so a later tick tries again
      this.log('orphan run not closed', { job: o.id, error: (e as Error).message })
    }
  }
}

/** `timeout_min` and `stale_claim_min` from Chronos's config file; null when unusable (logged once). */
export function chronosLimits(this: ScheduleService) {
  return readChronosLimits(this.ctx.env.chronosConfig, this.ctx.env.userHome, (msg) => {
    if (this.limitsProblemLogged) return
    this.limitsProblemLogged = true
    this.log(msg)
  })
}

/** No schedule_run_done within the time-out, counted while the Mac is awake: finished as timed_out (S3.3). */
export async function expireRuns(this: ScheduleService) {
  this.noteSleep()
  const now = this.now()
  const limit = runTimeoutMs(this.chronosLimits())
  for (const [runId, f] of Object.entries(this.sidecar.all.inflight)) {
    if (f.closed || f.instance !== this.deps.instance || awakeAge.call(this, f) < limit) continue
    // Past the time-out but the session is visibly working: running long, not failed. It ends as failed the moment that stops being
    // true (it finishes, reports, goes idle, parks, dies or is stopped); a finish that comes before then is a normal finish.
    // The report is MAIN's: a run a thread's own session claimed ('worker:<thread>') is judged by the supervisor's word on that session.
    const by = new WorkerStore(this.ctx.store.db).claimedBy(runId)
    const working = by?.startsWith('worker:')
      ? threadWorking(this, by.slice('worker:'.length), f.claimed_at)
      : visiblyWorking(this.ctx.mod?.liveState())
    if (working) {
      const note = this.sidecar.note(runId)
      if (note?.summary !== RUNNING_LONG_TEXT) {
        this.sidecar.setNote(runId, { id: f.id, ds: f.ds, summary: RUNNING_LONG_TEXT }, now)
        await this.refresh()
      }
      continue
    }
    await this.closeRun(f.id, f.ds, runId, 'timed_out', 'The agent never reported back.')
  }
}

export async function closeRun(
  this: ScheduleService,
  id: string,
  ds: string,
  runId: string,
  status: 'timed_out' | 'session_ended',
  report: string,
) {
  const r = await this.adapter.finish(id, { runId, status, report })
  if (!r.ok && r.reason === 'late') {
    // Chronos already recorded the outcome of this run. If the agent's finish was sent and its answer lost, close the run
    // here with that outcome; with no such record the run is left alone (another finish got there first).
    const n = this.sidecar.note(runId)
    if (n?.finish_sent && !this.sidecar.inflightOf(runId)?.closed) {
      this.closeInflight(runId, n.finish_sent.status)
      const started = Date.parse(n.started_at)
      this.sidecar.setNote(
        runId,
        {
          id,
          ds,
          status: n.finish_sent.status,
          summary: n.finish_sent.summary,
          finish_sent: undefined,
          finished_at: this.iso(),
          duration_s: Math.max(0, Math.round((this.now() - (Number.isNaN(started) ? this.now() : started)) / 1000)),
        },
        this.now(),
      )
      this.wakeRuns.delete(runId)
      await this.refresh()
    }
    return
  }
  this.closeInflight(runId, status)
  // a "running long" line must not outlive the run that said it
  const stale = this.sidecar.note(runId)?.summary === RUNNING_LONG_TEXT
  this.sidecar.setNote(runId, { id, ds, status, ...(stale ? { summary: undefined } : {}) }, this.now())
  // A heartbeat wake that never came back (timed out, or its session restarted): the items stay unshown, and any that have
  // now had two tries are posted as plain lines.
  this.wakeRuns.delete(runId)
  const ending = this.heartbeat
    .wakeEnded(id, runId, 'killed')
    .catch((e) => this.log('heartbeat wake close failed', { job: id, error: (e as Error).message }))
    .finally(() => this.wakeEnds.delete(ending))
  this.wakeEnds.add(ending)
  if (!r.ok) return
  const name = (this.lastGood?.schedules.find((s) => s.id === id)?.name ?? id) as string
  // A refused mark means noticesFor reports it on reconnect: posting now as well would say it twice.
  if (this.markAll(failKeys(id, runId, ds, status))) {
    await this.jobFailed({ id, name, status, ds, runId, row: true })
  }
  await this.refresh()
}
