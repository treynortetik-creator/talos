// A job with several steps (#1688): what the app shows of one. The bridge keeps the list (apps/bridge/src/step-jobs/) and sends
// each open job in `workers.status`. A finished step is the agent's own note: nothing here is an approval.
import { z } from 'zod'
import { ThreadId } from './ids.ts'

export const STEP_JOB_ID_PREFIX = 'job_'
export const StepJobId = z.string().regex(/^job_[a-z0-9]{12}$/)
export const STEP_JOB_NAME_MAX = 60
export const STEP_JOB_STEP_MAX = 80
export const STEP_JOB_RESULT_MAX = 200
export const STEP_JOB_MIN_STEPS = 2
export const STEP_JOB_MAX_STEPS = 8
/** At most this many open jobs go to the app (one per thread, and the config allows 40 threads). */
export const STEP_JOBS_STATUS_MAX = 40

// the bridge counts whole characters, which can be two units each
const NAME_UNITS = STEP_JOB_NAME_MAX * 2
const STEP_UNITS = STEP_JOB_STEP_MAX * 2

/** One open job. `done` is how many steps are finished, so step `done` (from 0) is the one it is at. */
export const StepJob = z.object({
  id: StepJobId,
  thread_id: ThreadId,
  name: z.string().min(1).max(NAME_UNITS),
  steps: z.array(z.string().min(1).max(STEP_UNITS)).min(1).max(STEP_JOB_MAX_STEPS),
  done: z.number().int().min(0).max(STEP_JOB_MAX_STEPS),
  /** It stands still until the owner answers. */
  waiting: z.literal(true).optional().catch(undefined),
  /** The owner pressed the ordinary Stop, and no step was finished since. Never together with `waiting`. */
  stopped: z.literal(true).optional().catch(undefined),
})
export type StepJobT = z.infer<typeof StepJob>

/** The open jobs, read one at a time: one that does not parse is dropped and the rest are kept. */
export const StepJobs = z
  .array(z.unknown())
  .max(STEP_JOBS_STATUS_MAX * 2)
  .transform((rows) =>
    rows.flatMap((r) => {
      const p = StepJob.safeParse(r)
      return p.success ? [p.data] : []
    }),
  )
