// `no_answer`: the agent read an owner message and says no answer is needed (a thanks, or it already answered some other way), so the
// reply debt (reply-debt.ts) is settled without posting anything. Without it a session would have to send a reply just to be left alone
// by the turn-end check.
import { fail, ok, ToolError, threadArg, threadProps } from './common.ts'
import { OWN_THREAD, type ToolRecord } from './define.ts'
import { workerStoreOf } from './read-inbound.ts'

export const noAnswer: ToolRecord = {
  name: 'no_answer',
  group: 'core',
  headless: false,
  ...OWN_THREAD,
  instructions:
    'After you read an owner message, answer it with `reply` (or a card). If no answer is needed (a thanks, or you already answered it), call `no_answer` with its thread so Talos does not ask you again. It posts nothing.',
  told: ['main', 'worker'],
  description:
    'Say that the owner message(s) you read in a thread need no answer (a thanks, or already answered). Posts nothing; it only settles them so Talos does not nudge you.',
  inputSchema: {
    type: 'object',
    properties: {
      thread_id: threadProps.thread_id,
      chat_id: threadProps.chat_id,
      reason: { type: 'string', description: 'Optional, a few words. Not shown to the owner.' },
    },
    required: [],
  },
  async handler(ctx, args) {
    try {
      const thread = threadArg(ctx, args)
      const debt = ctx.seen?.debt
      if (!debt) throw new ToolError('no answer record is kept here')
      const ids = debt.snapshot(thread)
      const n = debt.settle(thread, ctx.seen.unansweredIds(thread), 'no_answer')
      // a thread session's claim at the router is settled too, as a reply settles it: else a park would post "stopped before it answered"
      if (ctx.worker && ids.size > 0) {
        try {
          workerStoreOf(ctx).settleClaims([...ids], ctx.clock.now())
        } catch (e) {
          ctx.log.warn('no_answer: claims not settled', { error: (e as Error).message })
        }
      }
      ctx.seen.answered(thread) // the older record of unanswered messages is settled the way a reply settles it
      return ok(`noted: no answer sent for ${n} message${n === 1 ? '' : 's'} in ${thread}`)
    } catch (e) {
      return fail((e as Error).message)
    }
  },
}
