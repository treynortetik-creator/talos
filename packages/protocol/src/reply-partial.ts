// The agent's reply as it is being written (#1720), shown in the chat before the real message arrives.
//   - The bridge sends `reply.partial` with the text so far, only to a relay that lists REPLY_PARTIAL_FEATURE in its `ready`.
//     The bridge's own hello does not list it: that hello is at its 64-feature maximum, and the relay's list is what the bridge reads (as with quiet-lines/1).
//   - The relay passes it live to the signed-in apps that listed the feature and are on screen. It is never stored, counted as unread,
//     pushed, replayed to a later app or logged: a reply the owner did not see grow is simply the finished message.
//   - Pieces (REPLY_PIECES_FEATURE, in the relay's `ready` and an app's hello): a frame with `onto` carries only what was added to the text
//     of frame `onto`. An app adds it only when that very frame is the last it took, else it waits for the next whole text (on `reply.open`,
//     and every few seconds), so a lost piece, a reconnect or a corrected text never shows wrong or doubled words. It asks for that text
//     by sending its `visibility.open` again unchanged: the relay then says `reply.open` again. The bridge says `pieces` on a whole text,
//     since its hello has no word for it, and the relay answers with `reply.open` and again at every change. While an app without the
//     feature is on screen everything goes whole, as before.
//   - `state: 'gone'` says the text will not become a message (the tool was refused, or the turn ended), so the app drops the row.
import { z } from 'zod'
import { frame } from './frame-base.ts'
import { ThreadId, Ulid } from './ids.ts'
import { cleanChoice } from './message-choices.ts'

export const REPLY_PARTIAL_FEATURE = 'reply-partial/1'
/** Reads `reply.partial.onto`; in a relay's `ready` also: takes `visibility.open` and answers `pieces` with `reply.open`. */
export const REPLY_PIECES_FEATURE = 'reply-partial/2'
/** The most conversations one app, and all of them together, are said to have open. */
export const REPLY_OPEN_MAX = 20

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
  /** The id of the frame whose text this `text` is added to; absent: `text` is the whole text so far. */
  onto: Ulid.optional(),
  /** This bridge can send pieces and reads `reply.open`. */
  pieces: z.literal(true).optional(),
})

/** Relay to bridge: the conversations open on a screen now. `whole`: an app on screen takes no pieces. The next text of each reply goes whole. */
export const ReplyOpenFrame = frame('reply.open', {
  threads: z.array(ThreadId).max(REPLY_OPEN_MAX),
  whole: z.boolean(),
})

/** In an app's hello and `visibility`: the conversations it has open. An older relay ignores it; one that does not read is never the reason a frame is refused. */
export const OpenThreads = z.array(ThreadId).max(REPLY_OPEN_MAX).optional().catch(undefined)
