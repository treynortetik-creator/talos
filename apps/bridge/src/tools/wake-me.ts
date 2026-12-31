// `wake_me` (docs/OPTION-C.md "Wake me"): an agent sets a one-shot timer with a note to itself, so it can stop or be parked
// and still pick its work up later. The thread it wakes is the calling session's own, proven by the hub for a thread session
// (its connection's thread), never a parameter; main's are its own.
import { WAKE_MAX_DAYS, WAKE_NOTE_MAX, WAKE_WARN_DAYS, WAKE_WARN_PENDING } from '@talos-app/protocol'
import { fail, ok } from './common.ts'
import { type ToolRecord, WORKER_NO_THREAD } from './define.ts'
import { viaMain } from './schedules.ts'

export const wakeMe: ToolRecord = {
  name: 'wake_me',
  group: 'schedule',
  headless: false,
  ...WORKER_NO_THREAD,
  liveOnly: true,
  description: `Set a one-shot timer that wakes THIS session later with a note to yourself. Main wakes in its default thread: name the thread to answer in the note. It survives a park and a restart; a sleep, a loop, ScheduleWakeup or CronCreate does not. Give exactly one of \`at\` or \`in_minutes\`, and \`note\`. It comes as a kind=wake item, up to about a minute late: "You asked to be woken: <note>". More than ${WAKE_WARN_DAYS} days ahead or more than ${WAKE_WARN_PENDING} pending adds a warning; over ${WAKE_MAX_DAYS} days is refused. \`cancel\` with a wake id cancels one of your own; \`schedules_list\` shows the ones pending.`,
  inputSchema: {
    type: 'object',
    properties: {
      at: {
        type: 'string',
        description: 'When: YYYY-MM-DDTHH:MM in the scheduler’s zone, or with an offset or Z.',
      },
      in_minutes: { type: 'integer', minimum: 1, description: 'Or: this many minutes from now.' },
      note: {
        type: 'string',
        description: `What to do when you wake, to yourself (up to ${WAKE_NOTE_MAX} characters, one line).`,
      },
      cancel: { type: 'string', description: 'A wake id (talos-wake-…) to cancel instead of setting one.' },
    },
  },
  async handler(ctx, args) {
    const keep = ['at', 'in_minutes', 'note', 'cancel'] as const
    const clean: Record<string, unknown> = {}
    for (const k of keep) if (args[k] !== undefined) clean[k] = args[k]
    if (ctx.worker) return await viaMain(ctx, 'wake_me', clean)
    if (!ctx.schedules)
      return fail('Wakes need the scheduler, which is not available in this process. Nothing was set.')
    const r =
      clean.cancel !== undefined
        ? await ctx.schedules.wakeMe.cancel(clean.cancel, { kind: 'main' })
        : await ctx.schedules.wakeMe.set({ kind: 'main' }, clean)
    return r.ok ? ok(r.text) : fail(r.text)
  },
}
