// `job_steps` (#1688): the agent keeps a short list of a job's steps, so that a restart does not lose the place. The list is a set of notes:
// it approves nothing, and a step that sends, posts, pays or deletes goes through `card` as always.
import { STEP_JOB_MAX_STEPS, STEP_JOB_MIN_STEPS, STEP_JOB_NAME_MAX, STEP_JOB_STEP_MAX } from '@talos-app/protocol'
import { stepJobsOf } from '../step-jobs/service.ts'
import { fail, ok, postThreadArg, threadProps } from './common.ts'
import { OWN_THREAD, type ToolRecord } from './define.ts'
import { viaMain } from './schedules.ts'

export const jobSteps: ToolRecord = {
  name: 'job_steps',
  group: 'schedule',
  headless: false,
  ...OWN_THREAD,
  instructions:
    'The owner sees your plan above the message box and likes to. A job with three or more steps, or one that takes longer than a few minutes, STARTS with this, before the first piece of work: name it and its steps in everyday words. Call it with `done` as soon as a step is finished, and with `steps` when the plan changes. Before you end your turn, the list must be true. Not for a question or a quick thing. After a restart, a `kind=wake` item tells you where you were.',
  told: ['main', 'worker'],
  liveOnly: true,
  description:
    'Show the owner your plan for a job of three or more steps, or one longer than a few minutes, and keep it true: start it before the first piece of work. A restart does not lose your place. One open job per thread. Give `start` to begin one, `done` when the step you are at is finished, `steps` when the plan changes, `end` to close a job that will not be finished, or none of them to read the list. The last `done` finishes the job. The owner sees the name and "2 of 4" above the message box, and can stop the job there.',
  inputSchema: {
    type: 'object',
    properties: {
      ...threadProps,
      start: {
        type: 'object',
        properties: {
          name: { type: 'string', description: `What the owner calls the job, up to ${STEP_JOB_NAME_MAX} characters.` },
          steps: {
            type: 'array',
            items: { type: 'string' },
            description: `${STEP_JOB_MIN_STEPS} to ${STEP_JOB_MAX_STEPS} steps in order, in everyday words, up to ${STEP_JOB_STEP_MAX} characters each.`,
          },
        },
        required: ['name', 'steps'],
      },
      done: {
        type: 'string',
        description:
          'The step you are at is finished: one line about the result, with what you need to go on (a file, an address, a card id).',
      },
      steps: {
        type: 'array',
        items: { type: 'string' },
        description: `The plan changed: every step that is still to do, in order, the one you are at first. It takes the place of all steps not finished yet; finished ones stay. At most ${STEP_JOB_MAX_STEPS} steps in all.`,
      },
      end: { type: 'boolean', description: 'true closes the job unfinished.' },
    },
    required: ['thread_id'],
  },
  async handler(ctx, args) {
    const clean = {
      thread_id: args.thread_id ?? args.chat_id,
      start: args.start,
      done: args.done,
      steps: args.steps,
      end: args.end,
    }
    if (ctx.worker) return viaMain(ctx, 'job_steps', clean)
    const r = stepJobsOf(ctx).run(postThreadArg(ctx, clean), clean)
    return r.ok ? ok(r.text) : fail(r.text)
  },
}
