// The Schedules tools (docs/SCHEDULES.md S6.1). `schedules_list` works headless (read-only). The others are live only.
// The agent never writes the registry: `schedule_propose` mints a card the owner approves, and the BRIDGE applies it.

import { touchThread } from '../context.ts'
import { say } from '../owner-words.ts'
import { NOTEPAD_INPUT_MAX_CHARS } from '../schedules/job-memory-run.ts'
import { fail, needStr, ok, str, type Tool, ToolError } from './common.ts'
import { NOT_FOR_WORKERS, OWN_THREAD, type ToolRecord, WORKER_NO_THREAD } from './define.ts'
import { settleAnswered, snapshotUnanswered } from './send.ts'

type Ctx = Parameters<Tool['handler']>[0]

/**
 * A thread's own session (worker mode) has no Schedules service of its own: main's bridge runs the tool for it over the hub
 * socket, scoped to the thread the hub proved. Main's tools do not pass through here. `config_propose` takes the same road.
 */
export async function viaMain(ctx: Ctx, tool: string, args: Record<string, unknown>) {
  const hub = ctx.worker?.hub
  if (!hub)
    return fail(
      'This thread session is not connected to the main bridge, so it cannot reach the schedules or the settings cards. Nothing was done.',
    )
  const r = await hub.rpc(tool, args)
  return r.ok ? ok(r.text) : fail(r.text)
}

function service(ctx: Ctx) {
  if (!ctx.schedules) throw new ToolError('Schedules are not available in this process.')
  return ctx.schedules
}

const WHEN_HELP =
  '{"type":"daily","time":"07:30"} | {"type":"weekdays","time":"07:30"} | {"type":"days","days":["mon","thu"],"time":"07:30"} | {"type":"monthdays","days":[1,15],"time":"07:30"} | {"type":"once","at":"YYYY-MM-DDTHH:MM"} | {"type":"times","days":"weekdays","times":["09:45","12:15","14:45","17:15"]} (several fire times a day: "days" is "daily", "weekdays" or day names like ["mon","wed"]; 1 to 24 times, in order, at least 15 minutes apart; needs a Chronos that supports it). Times are local times in the scheduler\'s zone, which follows the computer it runs on and can differ from the zone of `local_time`; the answer names that zone and its current time. For "once", `at` may also carry an offset or Z. For a wait of minutes or hours ("in one hour") add it to `local_time` and keep that offset. For days or weeks ("in 30 days") or a time of day ("at 9") leave the offset out, since it can be another one by then: if the two zones differ you are told both readings, and nothing is proposed. A one-time job in the past is refused.'

export const schedulesList: ToolRecord = {
  name: 'schedules_list',
  group: 'schedule',
  headless: true,
  ...WORKER_NO_THREAD,
  // read when asked, so the computer in force says it (Fable)
  get description() {
    return `List the scheduled jobs on ${say({ mac: 'this Mac', linux: 'this computer' })} as a plain-text table (id, name, when, next run, today, last result, runner, permissions, state), then any scheduler health issues. Pass \`id\` for one job's settings, state and last 10 runs, with \`full\` its prompt and standing rules too (read them before you change them). Main: \`schedule_run_now\` runs one. Read-only. In a thread session: only that thread's jobs.`
  },
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'One job id.' },
      full: { type: 'boolean', description: 'With `id`: also its whole prompt and standing rules.' },
    },
  },
  async handler(ctx, args) {
    if (ctx.worker) return viaMain(ctx, 'schedules_list', args)
    const r = await service(ctx).toolList(str(args.id), undefined, args.full === true)
    return r.ok ? ok(r.text) : fail(r.text)
  },
}

export const schedulePropose: ToolRecord = {
  name: 'schedule_propose',
  group: 'schedule',
  headless: false,
  ...OWN_THREAD,
  // only its own thread's jobs, each one an owner-approved card; a job of this thread fires in this session (it wakes it if parked)
  liveOnly: true,
  description:
    "Propose creating, changing or deleting a scheduled job, instead of cron, launchd or a timer in your session. Talos asks the owner itself, on a card or in a window on their Mac, or saves it at once if they always allow it: the result says which. It is saved once `schedules_list` shows it. In a thread's own session: only jobs of your own thread; the job runs in this session (it wakes it if parked), and the card goes to this thread.",
  inputSchema: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['create', 'update', 'delete'] },
      thread_id: { type: 'string', description: 'The thread the card goes to (usually the one the owner asked in).' },
      reason: { type: 'string', description: 'Why, in one line (up to 280 characters). Shown on the card.' },
      id: {
        type: 'string',
        description:
          'Job id (a-z, 0-9, hyphen). Slugged from the name on create when absent. Required for update and delete.',
      },
      name: { type: 'string', description: 'Up to 60 characters.' },
      description: { type: 'string' },
      when: { type: 'object', description: `One of ${WHEN_HELP}` },
      meta: {
        type: ['object', 'null'],
        description:
          'An opaque settings object kept with the job (up to 4 KiB of JSON). It is part of what the owner approves and the card shows all of it. On update, null clears it.',
      },
      prompt: { type: 'string', description: 'What the job does each time it fires (up to 16 KiB).' },
      runner: {
        type: 'string',
        enum: ['session', 'headless'],
        description: 'Default session (runs in the live session).',
      },
      permissions: {
        type: 'string',
        enum: ['full', 'restricted'],
        description:
          'Default full. Restricted jobs run headless with only allowed_tools; any tool beyond Read, Grep, Glob, LS, WebSearch and TodoWrite (Bash, Edit, Write, MCP tools) can still change things.',
      },
      allowed_tools: { type: 'array', items: { type: 'string' } },
      model: { type: 'string' },
      notify: { type: 'string', enum: ['failure', 'always', 'never'] },
      catchup_min: {
        type: 'number',
        description: 'Minutes after the time that the job may still start (15-1440, default 180).',
      },
      enabled: { type: 'boolean', description: 'Default true.' },
      result_thread_id: { type: 'string', description: 'The thread the job posts its result to.' },
      memory: {
        type: 'boolean',
        description:
          "Let the job remember between runs (off unless set): each run is shown its last 3 results and a notepad of up to 2 KB it can rewrite. Any job but a heartbeat can have it. Changing the job's text keeps it; moving the job to another thread clears it.",
      },
      supersedes: { type: 'string', description: 'Card id this one replaces.' },
    },
    required: ['op', 'thread_id', 'reason'],
  },
  async handler(ctx, args) {
    needStr(args, 'op')
    if (ctx.worker) return await viaMain(ctx, 'schedule_propose', args)
    // A card is an answer: when it is all Main sends, the owner's message in that thread still goes Delivered -> Seen and
    // leaves the saved pending list, or a restart reports it as unanswered (#1809). The snapshot comes before the first await.
    const thread = str(args.thread_id)
    const settles = thread ? snapshotUnanswered(ctx, thread) : undefined
    if (thread) touchThread(ctx, thread)
    const r = await service(ctx).toolPropose(args)
    if (r.ok && thread && settles) settleAnswered(ctx, thread, settles)
    return r.ok ? ok(r.text) : fail(r.text)
  },
}

export const scheduleRunStart: ToolRecord = {
  name: 'schedule_run_start',
  group: 'schedule',
  headless: false,
  ...WORKER_NO_THREAD,
  liveOnly: true,
  description:
    "Claim the run_id in a `kind=schedule_run` note. On SKIP stop. On GO follow the note's handoff, `reply` in its thread, then call `schedule_run_done`. `read_task`: true only when the note or Main says so; it returns the approved rules and task of a run that has started. `kind=schedule_held`: the job changed outside the app and did not run; tell the owner.",
  inputSchema: {
    type: 'object',
    properties: { run_id: { type: 'string' }, read_task: { type: 'boolean' } },
    required: ['run_id'],
  },
  async handler(ctx, args) {
    const runId = needStr(args, 'run_id', 64)
    if (ctx.worker && args.read_task === true) return fail('Only Main can delegate a scheduled task by run id.')
    if (ctx.worker) return await viaMain(ctx, 'schedule_run_start', { run_id: runId })
    const r = await service(ctx).toolRunStart(runId, args.read_task === true)
    return r.ok ? ok(r.text) : fail(r.text)
  },
}

export const scheduleRunDone: ToolRecord = {
  name: 'schedule_run_done',
  group: 'schedule',
  headless: false,
  ...WORKER_NO_THREAD,
  liveOnly: true,
  description:
    'Finish a scheduled run: `ok` and a one-line `summary` (up to 280 characters), plus an optional plain-text `report` and, for a job with memory on, an optional `notepad`. Answers `recorded`, `not yours: …` or `late: noted on the closed run`.',
  inputSchema: {
    type: 'object',
    properties: {
      run_id: { type: 'string' },
      ok: { type: 'boolean' },
      summary: { type: 'string', description: 'Up to 280 characters.' },
      report: { type: 'string', description: 'Up to 64 KiB, plain text.' },
      notepad: {
        type: 'string',
        description:
          "Only for a job with memory on: the job's whole new notepad (up to 2 KB; more is dropped). Leave it out to keep the old one.",
      },
    },
    required: ['run_id', 'ok', 'summary'],
  },
  async handler(ctx, args) {
    const runId = needStr(args, 'run_id', 64)
    if (typeof args.ok !== 'boolean') throw new ToolError('ok must be true or false')
    const summary = needStr(args, 'summary', 280)
    const report = str(args.report)
    if (report !== undefined && Buffer.byteLength(report) > 64 * 1024) throw new ToolError('report is over 64 KiB')
    if (args.notepad !== undefined && typeof args.notepad !== 'string') throw new ToolError('notepad must be text')
    const notepad = args.notepad === undefined ? undefined : args.notepad.slice(0, NOTEPAD_INPUT_MAX_CHARS)
    const done = {
      ok: args.ok,
      summary,
      ...(report !== undefined ? { report } : {}),
      ...(notepad !== undefined ? { notepad } : {}),
    }
    if (ctx.worker) return await viaMain(ctx, 'schedule_run_done', { run_id: runId, ...done })
    const r = await service(ctx).toolRunDone({ runId, ...done })
    return r.ok ? ok(r.text) : fail(r.text)
  },
}

export const scheduleRerun: ToolRecord = {
  name: 'schedule_rerun',
  group: 'schedule',
  headless: false,
  ...NOT_FOR_WORKERS,
  liveOnly: true,
  description:
    'Run a scheduled job again after you have fixed what made it fail (a `kind=job_failed` note). It comes back to this session as a new `kind=schedule_run`. One repair per job per day: if it fails again, or no good run follows within two hours, the owner is told.',
  inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] },
  async handler(ctx, args) {
    const r = await service(ctx).toolRerun(needStr(args, 'job_id', 64))
    return r.ok ? ok(r.text) : fail(r.text)
  },
}

export const scheduleRunNow: ToolRecord = {
  name: 'schedule_run_now',
  group: 'schedule',
  headless: false,
  // as `schedule_rerun`: starting a job outside its times is Main's, and no scheduled headless job gets it
  ...NOT_FOR_WORKERS,
  liveOnly: true,
  description: "Runs a job now, after the owner's tap.",
  inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] },
  async handler(ctx, args) {
    const r = await service(ctx).askRunNow(needStr(args, 'job_id', 64))
    return r.ok ? ok(r.text) : fail(r.text)
  },
}
