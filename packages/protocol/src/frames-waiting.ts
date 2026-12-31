// The owner's messages the agent has not read yet: list them, take one back, or change its words (`apps/bridge/src/waiting-messages.ts`).
// A signed owner request to the Mac, answered to the asking socket only and never stored by the relay. The Mac decides, in the same
// database step the agent's own read uses, so a message is either changed before it is read or reported as already read.
// Every device then hears of a change through one stored system row that carries `waiting_change` (models.ts Message).
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { MsgId, ThreadId, Ulid } from './ids.ts'

/** The Mac lists, edits and withdraws waiting messages (a live main bridge). */
export const WAITING_EDIT_FEATURE = 'waiting-messages/1'
/** The most waiting messages one answer lists (the oldest first). */
export const WAITING_MAX = 50

/** What the owner reads, in one place. */
export const WAITING_WORDING = {
  notReady: "Your Mac can't change waiting messages right now. Try again in a moment.",
  taken: "Your agent already has this message, so it can't be changed. Send a new message instead.",
  gone: 'This message is no longer waiting. Check the chat before sending it again.',
  empty: 'A message needs some words. To take it back, tap the cross.',
  notEditable: "This message can't be edited. Withdraw it and send a new one.",
  failed: "Your Mac couldn't change this message. Try again.",
  withdrawn: (agent: string) => `You withdrew a message before ${agent} read it.`,
  edited: (agent: string) => `You edited a message before ${agent} read it.`,
} as const

export const WaitingRequestFrame = ownerFrame('waiting.request', {
  request_id: Ulid,
  thread_id: ThreadId,
  op: z.enum(['list', 'withdraw', 'replace']),
  /** withdraw and replace: the message. */
  message_id: MsgId.optional(),
  /** replace: its new words (files and the message it replies to stay). */
  text: z.string().max(32_000).optional(),
})

/** `outcome`: `done`, `taken` (the agent already has it: nothing was changed) or `gone` (withdrawn before, or not known). Absent for a list. */
export const WaitingResultFrame = frame('waiting.result', {
  request_id: Ulid,
  thread_id: ThreadId,
  /** What still waits in this thread after the request, oldest first. The words are not repeated: the app has the messages. */
  items: z.array(z.object({ message_id: MsgId, editable: z.boolean() })).max(WAITING_MAX),
  outcome: z.enum(['done', 'taken', 'gone']).optional(),
})
