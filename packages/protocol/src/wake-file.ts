// The wake file (hub writes `workers/<thread>/wake` and `control`, the supervisor consumes them). Moved out of thread-sessions.ts,
// which re-exports it, so that file stays under 1,000 lines. No change: the same schema.
import { z } from 'zod'
import { IsoTs, ThreadId, Ulid } from './ids.ts'

/** The longest slash command line a `command` wake carries (a name and the 500 chars of arguments a control may have). */
export const WAKE_COMMAND_MAX = 600

/** The supervisor may change the conversation only while the bridge is still waiting for its result. */
export const REWIND_WAKE_MS = 15_000

// ---- the wake file (hub writes `workers/<thread>/wake`, supervisor consumes) ------------------------------------------

/**
 * Message ids only: the supervisor never sees content. `action` says what the supervisor should do: type the pointer
 * (starting or resuming the worker first when it is not live), or run a control. A pointer wake carries at least one id.
 */
export const WakeFile = z
  .object({
    v: z.literal(1),
    thread_id: ThreadId,
    message_ids: z
      .array(z.string().regex(/^[a-z]{1,3}_[0-9A-HJKMNP-TV-Z]{26}$/))
      .max(50)
      .default([]),
    at: IsoTs,
    /** Why the worker is woken: an owner message, a card action for a card it raised, or a control. */
    reason: z.enum(['message', 'card_action', 'control', 'governor']).default('message'),
    action: z.enum(['pointer', 'park', 'restart', 'fresh', 'resume', 'command', 'rewind']).default('pointer'),
    /**
     * With `command` only: one slash command line for an SDK thread's session (`/compact`, `/context all`), at most
     * WAKE_COMMAND_MAX chars on one line with no control characters. The supervisor answers it in the thread.
     */
    text: z.string().min(1).max(WAKE_COMMAND_MAX).optional(),
    control_id: Ulid.optional(),
    /**
     * Who asked for a control: the owner's button or the main session's `thread_session` tool. For the log only; nothing acts
     * on it. Optional and added late: a supervisor that predates it ignores the key (zod strips unknown keys; the Mac's
     * Decodable reads named keys only), and a value this build does not know reads as none, never a dropped wake.
     */
    by: z.enum(['owner', 'main']).optional().catch(undefined),
    /**
     * Ignored. An early build of the reader-side checks numbered wakes; nothing writes or reads it now (wake-decision.ts says why).
     * Still tolerated so a file written then parses: a value that is not a positive safe integer reads as none, never a failed wake.
     */
    counter: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional().catch(undefined),
  })
  .refine((w) => w.action !== 'command' || (w.text !== undefined && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(w.text)), {
    path: ['text'],
    message: 'a command wake carries one line of text',
  })
  .refine((w) => w.action !== 'pointer' || w.message_ids.length > 0, {
    path: ['message_ids'],
    message: 'a pointer wake names at least one message',
  })
  .refine((w) => w.action !== 'rewind' || (w.control_id !== undefined && w.message_ids.length === 1), {
    path: ['message_ids'],
    message: 'rewind names one message and a control',
  })
  // only a command carries text: on any other action it is stripped, as it always was (a wake never carries content)
  .transform(({ text, ...w }): typeof w & { text?: string | undefined } =>
    w.action === 'command' ? { ...w, text } : w,
  )
export type WakeFileT = z.infer<typeof WakeFile>
