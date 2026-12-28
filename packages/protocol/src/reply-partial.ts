// The agent's reply as it is being written (#1720), shown in the chat before the real message arrives.
//   - The bridge sends `reply.partial` with the text so far (not a delta), only to a relay that lists REPLY_PARTIAL_FEATURE in its `ready`.
//     The bridge's own hello does not list it: that hello is at its 64-feature maximum, and the relay's list is what the bridge reads (as with quiet-lines/1).
//   - The relay passes it live to the signed-in apps that listed the feature and are on screen. It is never stored, counted as unread,
//     pushed, replayed to a later app or logged: a reply the owner did not see grow is simply the finished message.
//   - `state: 'gone'` says the text will not become a message (the tool was refused, or the turn ended), so the app drops the row.
import { z } from 'zod'
import { frame } from './frame-base.ts'
import { ThreadId } from './ids.ts'
import { cleanChoice } from './message-choices.ts'

export const REPLY_PARTIAL_FEATURE = 'reply-partial/1'

/** The bridge stops updating past this many characters of text; the schema takes a little more. */
export const REPLY_PARTIAL_CHARS_MAX = 32_000

export const PromptSuggestion = z.string().refine((s) => cleanChoice(s) === s && !s.startsWith('/') && !s.includes('@'))

export const ReplyPartialFrame = frame('reply.partial', {
  thread_id: ThreadId,
  /** One reply being written: the same value on every frame of it. A new key is a new reply. */
  key: z.string().min(1).max(80),
  text: z.string().max(REPLY_PARTIAL_CHARS_MAX + 1000),
  /** After delivery, a gone frame keyed by the sent message id may offer an editable draft. */
  suggestion: PromptSuggestion.optional(),
  state: z.enum(['writing', 'gone']),
})
