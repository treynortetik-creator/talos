// One push when a dedicated thread's agent ends its turn (owner roadmap #2, specs/push-wording.md): the turn's replies go out with
// `push: false` (ReplyFrame: stored and counted unread as ever, only not pushed), and the bridge then sends this frame once, carrying how the turn ended and the text of its last reply.
//   - Durable, bridge to relay, deduped by its frame id like every durable frame; the relay keeps NOTHING of it for the apps (the replies
//     themselves are already in the thread): it only pushes, as template `reply` with `asReplyOutcome(outcome)` and the text, so quiet
//     hours, thread alerts and the outcome words are exactly a reply's.
//   - Only a relay that lists TURN_PUSH_FEATURE is sent it. The bridge marks a turn's replies `push: false` only then, so with an older relay
//     every reply pushes as it always did.
//   - Read tolerantly: `outcome` is any value (an unknown word is today's "New reply in"), and the frame is not strict.
import { z } from 'zod'
import { frame } from './frame-base.ts'
import { ThreadId } from './ids.ts'

export const TURN_PUSH_FEATURE = 'turn-push/1'

export const TurnPushFrame = frame('turn.push', {
  thread_id: ThreadId,
  /** The turn's last reply, as it was sent (the relay makes the push's words from it). Empty: the push has only its fixed text. */
  text: z.string().max(32_000),
  /** 'done' | 'needs_you' | 'failed' (push.ts REPLY_OUTCOMES), read with asReplyOutcome; absent or unknown: today's words. */
  outcome: z.unknown().optional(),
})
