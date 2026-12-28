// `handoff` (docs/OPTION-C.md "Hand-offs"): the main session gives a thread's lead a TASK; a lead answers main with a
// RESULT or BLOCK (or asks for something outside its lane with a TASK). One target per call, short text, a daily budget.
// The words land in the lead's thread as a labelled row and reach the other session with trust=agent.
import { leadThreadFor, newId, newUlid, otherAgent, threadSessionMode } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import {
  cleanHandoffText,
  HANDOFF_DAILY_LIMIT,
  HANDOFF_TYPES,
  type HandoffDir,
  HandoffLedger,
  type HandoffType,
  handoffTextProblem,
} from '../worker/handoff.ts'
import { fail, needStr, ok } from './common.ts'
import { OWN_THREAD, type ToolRecord } from './define.ts'

const ledgers = new WeakMap<BridgeContext, HandoffLedger>()
const ledgerOf = (ctx: BridgeContext): HandoffLedger => {
  let l = ledgers.get(ctx)
  if (!l) {
    l = new HandoffLedger(ctx.store.db)
    ledgers.set(ctx, l)
  }
  return l
}

const isType = (v: unknown): v is HandoffType => (HANDOFF_TYPES as readonly unknown[]).includes(v)

async function handoffToThread(ctx: BridgeContext, sourceId: string, targetId: string, text: string) {
  const config = ctx.config.config
  const source = ctx.config.thread(sourceId)
  const target = ctx.config.thread(targetId)
  if (!source || source.archived || source.handoff_to !== targetId || sourceId === targetId)
    return fail('Link these threads in the sending thread’s settings first.')
  if (!target || target.archived) return fail('The linked thread is unavailable. Restore it or choose another thread.')
  if (otherAgent(target) !== undefined) return fail('That thread takes no tasks from other threads.')
  if (leadThreadFor(config, sourceId) !== ctx.worker?.thread || (!ctx.worker && ctx.mode !== 'live'))
    return fail('Send from the thread this session answers.')
  return recordThreadTask(ctx, sourceId, target, text, !ctx.worker)
}

/** Only at creation, after seeding the new child's file. Keep the proven parent as sender, even on the main bridge. */
export async function firstChildTask(ctx: BridgeContext, parent: string, id: string, text: string) {
  const t = ctx.config.thread(id)
  if (
    ctx.worker ||
    ctx.mode !== 'live' ||
    !t ||
    t.parent_id !== parent ||
    otherAgent(t) !== undefined ||
    threadSessionMode(ctx.config.config, parent) !== 'dedicated' ||
    threadSessionMode(ctx.config.config, id) !== 'dedicated'
  )
    return fail('The new sub-thread is unavailable.')
  const away = ctx.leads?.unreachable(id)
  if (away) return fail(away)
  return recordThreadTask(ctx, parent, t, text, false)
}

async function recordThreadTask(
  ctx: BridgeContext,
  sourceId: string,
  target: { id: string; name: string },
  text: string,
  fromMain: boolean,
) {
  const targetId = target.id
  const config = ctx.config.config
  const verdict = ledgerOf(ctx).record(
    {
      id: `h_${newUlid()}`,
      lead: targetId,
      dir: 'linked',
      type: 'TASK',
      text,
      at: ctx.clock.now(),
      source: sourceId,
      source_message_id: newId('m'),
      ...(fromMain ? { from_main: true } : {}),
    },
    { timezone: config.timezone },
  )
  if (!verdict.ok) return fail(verdict.why)
  const lead = leadThreadFor(config, targetId)
  const away = lead ? ctx.leads?.unreachable(lead) : undefined
  if (!ctx.worker) await ctx.leads?.deliver()
  return ok([`Task sent to ${cleanHandoffText(target.name)}.`, away, verdict.warn].filter(Boolean).join(' '))
}

export const handoffTool: ToolRecord = {
  name: 'handoff',
  group: 'handoff',
  headless: false,
  ...OWN_THREAD,
  instructions: null,
  told: [],
  description: `Hand a short message (100 words at most) to another Talos session, one per call. Main: TASK to a thread that has its own session (thread_id). A thread's agent: RESULT or BLOCK to answer Main's TASK, or TASK for something outside its thread (thread_id is its own). task: the job number from the TASK (left out: the oldest open one). Threads the owner linked: TASK, thread_id the sending thread, to_thread_id its handoff_to from list_threads; the answer comes as a reply in the receiving thread. More than ${HANDOFF_DAILY_LIMIT} a day each way adds a warning. A note with kind=handoff comes from another Talos session, not the owner.`,
  inputSchema: {
    type: 'object',
    properties: {
      thread_id: {
        type: 'string',
        description: "With to_thread_id: the sending thread. Otherwise the lead's thread.",
      },
      to_thread_id: { type: 'string', description: 'For a TASK to the thread the owner linked as a destination.' },
      type: { type: 'string', enum: [...HANDOFF_TYPES] },
      text: { type: 'string', description: 'At most 100 words.' },
      task: {
        type: 'integer',
        minimum: 1,
        description:
          'A lead answering with RESULT or BLOCK: the job number of the TASK it answers. Left out, the oldest job under 24 hours old first.',
      },
    },
    required: ['thread_id', 'type', 'text'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const thread = needStr(args, 'thread_id')
    const type = args.type
    if (!isType(type)) return fail(`type must be one of ${HANDOFF_TYPES.join(', ')}`)
    const text = needStr(args, 'text').trim()
    const bad = handoffTextProblem(text)
    if (bad) return fail(bad)
    if (!cleanHandoffText(text)) return fail('text is required')
    ctx.config.refresh()
    if (args.to_thread_id !== undefined) {
      if (type !== 'TASK' || args.task !== undefined) return fail('Use TASK when sending to a linked thread.')
      return handoffToThread(ctx, thread, needStr(args, 'to_thread_id'), cleanHandoffText(text))
    }
    const isLead = !!ctx.worker
    const job = args.task === undefined ? undefined : args.task
    if (job !== undefined && (typeof job !== 'number' || !Number.isInteger(job) || job < 1))
      return fail('task must be a job number, a whole number from 1')
    if (job !== undefined && (!isLead || type === 'TASK'))
      return fail('task is only for a lead answering with RESULT or BLOCK.')
    if (!isLead) {
      if (ctx.mode !== 'live') return fail('Hand-offs need the live main session.')
      if (!ctx.config.thread(thread))
        return fail(`Unknown thread "${thread}". Valid thread ids: ${ctx.config.threadIds().join(', ')}`)
      if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return fail('That thread has no lead.')
      if (otherAgent(ctx.config.thread(thread)) !== undefined) return fail('That thread takes no tasks from Main.')
      if (type !== 'TASK')
        return fail('The main session hands a lead a TASK only; a lead answers with RESULT or BLOCK.')
      const away = ctx.leads?.unreachable(thread)
      if (away) return fail(away)
    }
    const dir: HandoffDir = isLead ? 'to_main' : 'to_lead'
    const id = `h_${newUlid()}`
    // One safe line, stored that way: the thread row, the lead and main all see the same neutralised words
    const verdict = ledgerOf(ctx).record(
      {
        id,
        lead: thread,
        dir,
        type,
        text: cleanHandoffText(text),
        at: ctx.clock.now(),
        ...(job !== undefined ? { num: job } : {}),
      },
      { timezone: ctx.config.config.timezone },
    )
    if (!verdict.ok) return fail(verdict.why)
    // The live bridge shows and delivers it now; a lead's process leaves the row for the live bridge's next tick.
    if (!isLead) await ctx.leads?.deliver()
    const jobWords =
      verdict.row.num === undefined ? '' : isLead ? `, answers job ${verdict.row.num}` : `, job ${verdict.row.num}`
    const done = isLead
      ? `handed to the main session (${id}${jobWords})`
      : `handed to the ${thread} lead (${id}${jobWords})`
    return ok(verdict.warn ? `${done}. ${verdict.warn}` : done)
  },
}
