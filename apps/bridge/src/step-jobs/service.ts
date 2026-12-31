// Jobs with several steps (#1688). The agent writes down a short list of steps and marks each one finished; the list outlives a restart, and
// a job whose session was cut off is picked up once per start of the bridge, the way `wake_me` wakes a session (kind=wake, trust=agent).
//
// Approvals: nothing here can raise, answer or read out an approval. A finished step is the agent's own note. Whether a job waits for the
// owner is read from the cards of its thread, which are made and answered exactly as without a job.
import { createHash, randomBytes } from 'node:crypto'
import {
  crockfordEncode,
  STEP_JOB_ID_PREFIX,
  STEP_JOB_MAX_STEPS,
  STEP_JOB_MIN_STEPS,
  STEP_JOB_NAME_MAX,
  STEP_JOB_RESULT_MAX,
  STEP_JOB_STEP_MAX,
  STEP_JOBS_STATUS_MAX,
  type StepJobT,
  threadSessionMode,
  visibleMetaText,
} from '@talos-app/protocol'
import { type BridgeContext, threadRef } from '../context.ts'
import { changeWaitingForMain, waitingForMain } from '../main-inbound.ts'
import { stepJobNotification } from '../notify.ts'
import { fail as no, type ToolOut, yes } from '../schedules/service-shared.ts'
import { mainActivity, workerActivity } from '../session-activity.ts'
import { WorkersReader } from '../worker/files.ts'
import { WorkerStore } from '../worker/store.ts'
import { OWN_PLAN_NAME, type OwnPlan, takeOwnPlans } from './own-plan.ts'
import { cutOffThreads, type JobStep, STEP_JOBS_OFF_KEY, type StepJobRow, StepJobStore } from './store.ts'

/** After a start, answers and messages that waited come first: a job is looked at only this long after it. */
export const PICK_UP_AFTER_MS = 60_000
/** Picked up this often without one step finished: it is left alone and shown as waiting for the owner. */
export const PICK_UPS_MAX = 3
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

const UNAVAILABLE =
  "Jobs with several steps aren't available on this computer right now. Keep your own place in this job, and use `card` as always."
const doneOf = (j: { steps: JobStep[] }) => j.steps.filter((s) => s.result !== undefined).length

const newJobId = () =>
  `${STEP_JOB_ID_PREFIX}${[...randomBytes(12)].map((x) => ID_ALPHABET[x % ID_ALPHABET.length]).join('')}`

/** One visible line (hidden characters written out), or what is wrong with it. */
function line(raw: unknown, what: string, max: number): { text: string } | { error: string } {
  const one = typeof raw === 'string' ? visibleMetaText(raw.replace(/[\r\n\t]+/g, ' ').trim()) : ''
  if (!one) return { error: `${what} must be a short line of text.` }
  return [...one].length > max ? { error: `${what} is over ${max} characters.` } : { text: one }
}

/** Steps as the agent gave them, or what is wrong with one. */
function stepLines(raw: readonly unknown[]): JobStep[] | { error: string } {
  const steps: JobStep[] = []
  for (const [i, s] of raw.entries()) {
    const l = line(s, `Step ${i + 1}`, STEP_JOB_STEP_MAX)
    if ('error' in l) return l
    steps.push({ text: l.text })
  }
  return steps
}

/** A plan from the agent's own program as the owner sees it: finished steps first, each cut to its length, the part around the step it is at. */
function ownSteps(plan: OwnPlan): JobStep[] {
  const all = plan.steps.flatMap((s) => {
    const chars = [...visibleMetaText(s.text.replace(/\s+/g, ' ').trim())]
    if (chars.length === 0) return []
    const text =
      chars.length > STEP_JOB_STEP_MAX ? `${chars.slice(0, STEP_JOB_STEP_MAX - 1).join('')}…` : chars.join('')
    return [{ text, ...(s.done ? { result: 'finished' } : {}) }]
  })
  const steps = [...all.filter((s) => s.result !== undefined), ...all.filter((s) => s.result === undefined)]
  const from = Math.max(0, Math.min(doneOf({ steps }) - 1, steps.length - STEP_JOB_MAX_STEPS))
  return steps.slice(from, from + STEP_JOB_MAX_STEPS)
}

/** The list as the agent reads it back. */
function listText(j: StepJobRow): string {
  const at = doneOf(j)
  return [
    `Job "${j.name}", ${at} of ${j.steps.length} steps finished:`,
    ...j.steps.map((s, i) =>
      s.result !== undefined
        ? `${i + 1}. finished: ${s.text} (your note: ${s.result})`
        : `${i + 1}. ${i === at && j.state === 'open' ? 'you are here' : 'open'}: ${s.text}`,
    ),
    ...(j.held
      ? [
          'The owner pressed Stop while you were at this job. Do nothing more for it, unless they have asked you since to go on.',
        ]
      : []),
  ].join('\n')
}

export class StepJobs {
  readonly store!: StepJobStore
  /** Its table is broken: the bridge runs without jobs, and nothing in the table is touched. */
  private readonly off: boolean = false
  private readonly startedAt: number
  /** Jobs settled for this start of the bridge: picked up, or seen moving on their own. */
  private readonly settled = new Set<string>()
  /** The waits already in the log, one line for each job and reason. */
  private readonly logged = new Set<string>()
  private sending = false
  private routes: WorkerStore | undefined

  constructor(private readonly ctx: BridgeContext) {
    this.startedAt = ctx.clock.now()
    try {
      this.store = new StepJobStore(ctx.store.db, ctx.log)
      this.store.markCut(this.startedAt)
    } catch (e) {
      this.off = true
      ctx.log.warn('jobs with steps are off', { reason: (e as Error).message })
    }
    // for every process that asks `stepCutOff`
    if (ctx.mode === 'live' && (this.off || ctx.store.kvGet(STEP_JOBS_OFF_KEY)))
      ctx.store.kvSet(STEP_JOBS_OFF_KEY, this.off ? '1' : '')
  }

  /** The agent's tool, for `thread` (a thread session's is the one the hub proved). */
  run(thread: string, args: Record<string, unknown>): ToolOut {
    if (this.off) return no(UNAVAILABLE)
    const { start, done, steps, end } = args
    if ([start, done, steps, end].filter((x) => x !== undefined && x !== false).length > 1)
      return no('Give only one of `start`, `done`, `steps` and `end`. Nothing was changed.')
    if (start !== undefined) return this.start(thread, start)
    const job = this.store.open(thread)
    if (!job) return this.noOpenJob(thread)
    if (done !== undefined) return this.finishStep(job, done)
    if (steps !== undefined) return this.changeSteps(job, steps)
    if (end === true) {
      this.store.end(job.id, 'ended', this.ctx.clock.now())
      return yes(`Ended "${job.name}" with ${doneOf(job)} of ${job.steps.length} steps finished.`)
    }
    return yes(listText(job))
  }

  private noOpenJob(thread: string): ToolOut {
    const last = this.store.latest(thread)
    if (last?.state === 'stopped')
      return no(`The owner stopped "${last.name}". Do nothing more for it, unless they ask for it again.`)
    return no('This thread has no open job.')
  }

  private start(thread: string, raw: unknown): ToolOut {
    const a = (raw && typeof raw === 'object' ? raw : {}) as { name?: unknown; steps?: unknown }
    const name = line(a.name, '`name`', STEP_JOB_NAME_MAX)
    if ('error' in name) return no(`${name.error} Nothing was started.`)
    if (!Array.isArray(a.steps) || a.steps.length < STEP_JOB_MIN_STEPS || a.steps.length > STEP_JOB_MAX_STEPS)
      return no(`\`steps\` must be ${STEP_JOB_MIN_STEPS} to ${STEP_JOB_MAX_STEPS} short lines. Nothing was started.`)
    const steps = stepLines(a.steps)
    if ('error' in steps) return no(`${steps.error} Nothing was started.`)
    const id = newJobId()
    const had = this.store.open(thread)
    if (had)
      return no(
        `This thread already has an open job. Finish it, or close it with {"end": true}, first.\n${listText(had)}`,
      )
    if (!this.store.add({ id, thread_id: thread, name: name.text, steps }, this.ctx.clock.now()))
      return no('The job could not be saved. Nothing was started.')
    this.settled.add(id)
    return yes(
      `Started "${name.text}". Do step 1 now, and call this with \`done\` as soon as it is finished, before you begin the next. If the plan changes, give \`steps\`: what is still to do.`,
    )
  }

  /** The plan changed: what is still to do is written anew, and what is finished stays, so the place is not lost. */
  private changeSteps(job: StepJobRow, raw: unknown): ToolOut {
    const at = doneOf(job)
    const room = STEP_JOB_MAX_STEPS - at
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > room)
      return no(
        `\`steps\` must be 1 to ${room} short lines: the steps still to do. Nothing was changed. When nothing is left to do, give \`done\` for the step you are at, or \`end\`.`,
      )
    const rest = stepLines(raw)
    if ('error' in rest) return no(`${rest.error} Nothing was changed.`)
    const steps = [...job.steps.slice(0, at), ...rest]
    if (!this.store.changeSteps(job.id, steps)) return this.noOpenJob(job.thread_id)
    this.settled.add(job.id)
    return yes(listText({ ...job, steps }))
  }

  private finishStep(job: StepJobRow, raw: unknown): ToolOut {
    const l = line(raw, '`done`', STEP_JOB_RESULT_MAX)
    if ('error' in l) return no(`${l.error} Nothing was marked.`)
    const at = doneOf(job)
    const steps = job.steps.map((s, i) => (i === at ? { ...s, result: l.text } : s))
    const last = at + 1 === steps.length
    if (!this.store.setSteps(job.id, steps, last ? 'done' : 'open', this.ctx.clock.now()))
      return this.noOpenJob(job.thread_id)
    this.settled.add(job.id)
    if (last) return yes(`That was the last step of "${job.name}". Tell the owner how it went with \`reply\`.`)
    return yes(
      `Step ${at + 1} of ${steps.length} is finished. Next: ${steps[at + 1]?.text}\nThis is a note, not an approval: if the next step sends, posts, pays or deletes, it needs its own card.`,
    )
  }

  /** What an agent's own program says its plan is now: the whole list, so it takes the place of the one before. */
  private ownPlan(thread: string, plan: OwnPlan) {
    const t = this.ctx.config.thread(thread)
    if (!t || t.archived) return
    const now = this.ctx.clock.now()
    const steps = ownSteps(plan)
    const done = doneOf({ steps })
    const open = this.store.open(thread)
    if (open?.name === OWN_PLAN_NAME) {
      this.settled.add(open.id)
      const finished = (s: JobStep[]) => JSON.stringify(s.filter((x) => x.result !== undefined))
      if (steps.length === 0) this.store.end(open.id, 'ended', now)
      else if (done === steps.length) this.store.setSteps(open.id, steps, 'done', now)
      else if (finished(steps) !== finished(open.steps)) this.store.setSteps(open.id, steps, 'open', now)
      else this.store.changeSteps(open.id, steps)
      return
    }
    if (steps.length < STEP_JOB_MIN_STEPS || done === steps.length) return
    const last = this.store.latest(thread)
    if (last?.state === 'stopped' && plan.at <= last.changed_at) return // written before the owner stopped it
    if (open) this.store.end(open.id, 'ended', now) // of the agent that answered here before
    const id = newJobId()
    if (this.store.add({ id, thread_id: thread, name: OWN_PLAN_NAME, steps }, now)) this.settled.add(id)
  }

  /** The owner's Stop in the app: the job ends for good; what is finished stays finished. */
  stop(id: string, thread: string): ToolOut {
    if (this.off) return no(UNAVAILABLE)
    const job = this.store.get(id)
    if (!job || job.thread_id !== thread) return no('That job is not in this thread anymore.')
    if (job.state !== 'open') return yes(`"${job.name}" had already ended.`)
    this.store.end(id, 'stopped', this.ctx.clock.now())
    this.dropWake(job)
    return yes(`Stopped "${job.name}".`)
  }

  /**
   * The owner pressed the ordinary Stop, which ends the turn and not the job: `thread` is the session's own, or null for Main, whose
   * turn may have been for any thread it answers. A restart must not carry on what the owner stopped. `pressed`: a Stop that comes late (the
   * Mac was asleep) says nothing about a job started since; a minute is left for two clocks that differ.
   */
  hold(thread: string | null, pressed: number) {
    if (this.off) return
    for (const job of this.store.allOpen()) {
      if (job.started_at > pressed + 60_000) continue
      const own = threadSessionMode(this.ctx.config.config, job.thread_id) === 'dedicated'
      if (thread === null ? own : job.thread_id !== thread) continue
      this.store.hold(job.id)
      this.dropWake(job)
    }
  }

  /** The item that would have the agent carry on, while nobody has read it: the owner's Stop comes first, so it is not offered again. */
  private dropWake(job: StepJobRow) {
    const { ctx } = this
    this.routes ??= new WorkerStore(ctx.store.db)
    for (const r of this.routes.unclaimed(job.thread_id))
      if (r.notification.meta.wake_id === job.id) this.routes.withdraw(r.message_id, ctx.clock.now())
    for (const r of waitingForMain(ctx.store.db))
      if (r.notification.meta.wake_id === job.id) changeWaitingForMain(ctx.store.db, r.id, null)
  }

  /** Why the job waits for the owner, if it does. */
  private waiting(job: StepJobRow): 'card' | 'ran_out' | 'not_moving' | undefined {
    const c = this.store.cards(job)
    if (c.waiting) return 'card'
    if (job.held) return undefined // the owner stopped it: only a card that is still open waits for them
    if (c.ranOut) return 'ran_out'
    return job.wakes >= PICK_UPS_MAX && !this.settled.has(job.id) ? 'not_moving' : undefined
  }

  private logWait(job: string, why: string) {
    if (this.logged.has(`${job}:${why}`)) return
    this.logged.add(`${job}:${why}`)
    this.ctx.log.info('job waits for the owner', { job, why })
  }

  /** The open jobs, for `workers.status`. */
  forApp(): StepJobT[] {
    if (this.off) return []
    return this.store
      .allOpen()
      .slice(0, STEP_JOBS_STATUS_MAX)
      .map((j) => ({
        id: j.id,
        thread_id: j.thread_id,
        name: j.name,
        steps: j.steps.map((s) => s.text),
        done: doneOf(j),
        ...(this.waiting(j) ? { waiting: true as const } : j.held ? { stopped: true as const } : {}),
      }))
  }

  /**
   * The bridge's poll. A job left open by an earlier run of the bridge is picked up once: when its session is known to do nothing, and nobody
   * waits for the owner. A job that waits is not settled by that: the answer to its card wakes the session by itself.
   */
  async tick(): Promise<void> {
    const now = this.ctx.clock.now()
    if (!this.off && !this.ctx.closing && !this.ctx.superseded)
      for (const p of takeOwnPlans(this.ctx.paths.home)) this.ownPlan(p.thread, p.plan)
    if (this.off || this.sending || this.ctx.closing || this.ctx.superseded || now - this.startedAt < PICK_UP_AFTER_MS)
      return
    this.sending = true
    try {
      const jobs = this.store.allOpen()
      // Other sessions can finish a job too. Only an open job can be picked up or wait again.
      if (this.settled.size || this.logged.size) {
        const open = new Set(jobs.map((j) => j.id))
        for (const id of this.settled) if (!open.has(id)) this.settled.delete(id)
        for (const key of this.logged) if (!open.has(key.slice(0, key.lastIndexOf(':')))) this.logged.delete(key)
      }
      for (const job of jobs) {
        const why = this.waiting(job)
        if (why) this.logWait(job.id, why)
        if (why || job.held || this.settled.has(job.id)) continue
        const t = this.ctx.config.thread(job.thread_id)
        if (!t || t.archived) continue
        const own = threadSessionMode(this.ctx.config.config, job.thread_id) === 'dedicated'
        const entry = own ? new WorkersReader(this.ctx.paths.home).read()?.threads[job.thread_id] : undefined
        if (entry?.stopped_why === 'owner') continue
        const busy = own ? workerActivity(this.ctx, job.thread_id) : mainActivity(this.ctx)
        if (busy.state !== 'idle') continue
        await this.pickUp(job, !own, now)
      }
    } finally {
      this.sending = false
    }
  }

  private async pickUp(found: StepJobRow, forMain: boolean, now: number) {
    // read again: the owner may have stopped it while an earlier one was sent
    const job = this.store.get(found.id)
    if (!job || job.state !== 'open' || job.held) return
    const key = `${job.id}:${this.startedAt}`
    const c = this.store.cards(job)
    // an approval this restart cut off is closed as `failed` already, and its maker may still say how it went
    const late = (id: string) => this.ctx.ledger.lateReportOpen(id, forMain ? '' : job.thread_id, now)
    try {
      await this.ctx.emit(
        stepJobNotification({
          thread: threadRef(this.ctx, job.thread_id),
          // the worker's wake file expects a 26-character Crockford id; the same start never sends two
          messageId: `wk_${crockfordEncode(createHash('sha256').update(key).digest().subarray(0, 16))}`,
          jobId: job.id,
          at: doneOf(job) + 1,
          of: job.steps.length,
          list: listText(job),
          unreported: [...c.unreported, ...c.failed.filter(late)],
          forMain,
          ts: new Date(now).toISOString(),
        }),
      )
    } catch (e) {
      this.ctx.log.warn('job not picked up; trying again', { job: job.id, error: (e as Error).message })
      return
    }
    this.settled.add(job.id)
    this.store.countWake(job.id)
    this.ctx.log.info('job picked up after a restart', { job: job.id, thread: job.thread_id })
  }
}

/** Why a card came although the kind is always allowed, on the card itself. */
export const ASKED_AGAIN = 'Asked again because Talos restarted in the middle of this.'

/** The same, where jobs are off and nothing can be told. */
export const ASKED_UNSURE = "Asked although always allowed: Talos can't check what a restart may have cut off."

/**
 * A send in a step that a restart cut off may have gone out already. Until the agent has finished that step (7 days at most, and not in an
 * archived thread), "Always allow" does not count in the job's own thread: the owner gets a real card. `thread`: where the send belongs;
 * undefined when Main's call does not say, and then any job of Main's counts. Returns the words for the card, or undefined.
 */
export function stepCutOff(
  ctx: Pick<BridgeContext, 'store' | 'config' | 'clock'>,
  thread: string | undefined,
): string | undefined {
  const all = cutOffThreads(ctx.store.db, ctx.clock.now())
  if (!all) return ASKED_UNSURE
  const cut = all.filter((id) => ctx.config.thread(id)?.archived === false)
  const hit =
    thread !== undefined
      ? cut.includes(thread)
      : cut.some((id) => threadSessionMode(ctx.config.config, id) !== 'dedicated')
  return hit ? ASKED_AGAIN : undefined
}

const made = new WeakMap<BridgeContext, StepJobs>()
/** The one of this bridge. Built as the live bridge starts (bridge.ts), so its start is the bridge's. */
export function stepJobsOf(ctx: BridgeContext): StepJobs {
  let s = made.get(ctx)
  if (!s) {
    s = new StepJobs(ctx)
    made.set(ctx, s)
  }
  return s
}
