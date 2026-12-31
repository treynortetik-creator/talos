// hook → hub: a Claude Code `Notification` hook (kit/hooks/notification-relay.py) says a session is waiting on the owner in a way that has no card:
// `ask` (an elicitation dialog). (Claude Code's idle prompt is NOT one: it fires after every answered turn. FOLLOWUPS.) The line carries the KIND and the proof of who asks, never the notification's
// own text: the bridge writes the sentence itself (apps/bridge/src/permission/needs-you-words.ts), so nothing a session sends is ever shown as text.
// Proof is the same as `perm`: a thread session names its thread, pid and nonce; the main session names none.
import { z } from 'zod'
import { ThreadId } from './ids.ts'

export const NEEDS_YOU_KINDS = ['ask'] as const
export type NeedsYouKindT = (typeof NEEDS_YOU_KINDS)[number]

export const HubNotify = z.looseObject({
  t: z.literal('notify'),
  id: z.string().min(1).max(64),
  kind: z.enum(NEEDS_YOU_KINDS),
  thread_id: ThreadId.optional(),
  pid: z.number().int().positive().optional(),
  nonce: z.string().min(16).max(64).optional(),
  cwd: z.string().max(1000).optional(),
  session_id: z.string().max(100).optional(),
})

/**
 * hook → hub: a thread's terminal session is at the end of its turn and asks whether a message waits for it (kit/hooks/permission-relay.py on
 * `Stop`). The answer is `{t:"turn_end_result", id, waiting}` and nothing else (apps/bridge/src/hub/turn-end.ts).
 */
export const HubTurnEnd = z.looseObject({
  t: z.literal('turn_end'),
  background_agents: z.number().int().min(0).max(1000).optional(),
  id: z.string().min(1).max(64),
  thread_id: ThreadId,
  pid: z.number().int().positive(),
  nonce: z.string().min(16).max(64),
})

/**
 * supervisor → hub: an SDK thread's session rests and a message waits, so what waits is asked for, to start the turn `turn` with it
 * (apps/bridge/src/sdk-thread/first-turn.ts). Proof is the one an SDK `perm` line gives. After `until` (ms) nothing is handed out any more.
 */
export const HubFirstRead = z.looseObject({
  t: z.literal('first_read'),
  id: z.string().min(1).max(64),
  thread_id: ThreadId,
  nonce: z.string().min(16).max(64),
  turn: z.uuid(),
  until: z.number().int().positive(),
})
/** hub → supervisor: what `read_inbound` would have given, or '' when the session has to read it itself. */
export const HubFirstReadResult = z.looseObject({
  t: z.literal('first_read_result'),
  id: z.string().max(64),
  text: z.string(),
})
