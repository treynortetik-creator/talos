import { z } from 'zod'

/**
 * hook -> hub: the last line of a PermissionRequest hook that KNOWS its prompt has ended, sent on the connection that carried its `perm`,
 * just before it exits. `why`: `term` or `hup` (Claude Code stopped the hook, which it does when the prompt is answered anywhere, or
 * pressed Esc on, but not once 3500 s have passed: Claude Code's own hook timeout stops it the same way), `parent` (Claude Code itself is
 * gone). A hook that crashed, saw the call's own tool_result (that can belong to another session's identical call),
 * was killed outright (SIGKILL), ran out of its own wait, or lost the hub sends nothing: the bridge then cannot tell and keeps the prompt
 * open. Only the connection's own request id counts. Loose, like `perm`: a newer hook's extra fields never break an older hub.
 */
export const HubPermOver = z.looseObject({
  t: z.literal('perm_over'),
  id: z.string().min(1).max(64),
  why: z.string().max(20).optional(),
})
export type HubPermOverT = z.infer<typeof HubPermOver>

/**
 * `why` from the SDK runner, and the reason the card then gives. `back`: Claude Code took the ask back, so the card closes at once. The
 * other two can follow on the same connection, when the call's own result says how it was answered in the Claude app.
 */
export const PERM_IN_CLAUDE = {
  back: 'taken_back',
  allowed: 'answered_in_claude',
  refused: 'refused_in_claude',
} as const

/**
 * What a `perm` line may say about the call it is for, when the hook could tie it to exactly one PreToolUse record of its own session:
 * the call's tool_use id, the subagent's id when the call is a subagent's, and the transcript path Claude Code gave the hook. The bridge
 * checks the path's shape itself before it reads anything (`safeTranscriptPath`). Each is optional and reads as none when it is not text of a
 * sane size, so an older hook, or a newer one, never breaks the line.
 * `answer_files`: an AskUserQuestion's hook that passes on an answer long enough to name photos and files; an older hook cuts it, and sends none.
 */
export const HubPermToolUse = {
  tool_use_id: z.string().max(100).optional().catch(undefined),
  agent_id: z.string().max(100).optional().catch(undefined),
  transcript_path: z.string().max(1000).optional().catch(undefined),
  answer_files: z.literal(true).optional().catch(undefined),
}

/**
 * What a `perm` line says when it comes from the SDK runner for a thread that has no pane (sdk-thread/owner-card.ts). `sdk`: the hub proves
 * it by the supervisor's own process, the thread's runtime and nonce (hub/server.ts `proveSdkAsker`). `note`: plain words the card shows with
 * the call, at most `HUB_PERM_NOTE_MAX` UTF-16 units and well formed. It is kept raw here: the hub refuses an sdk request whose note fails
 * (`sdkNoteProblem`), so a bad note never reads as no note. `default_to_no`: the SDK asked that the prompt not open on approve.
 */
export const HUB_PERM_NOTE_MAX = 4000
export const HubPermSdk = {
  sdk: z.literal(true).optional().catch(undefined),
  note: z.unknown().optional(),
  /** `note` for a card that offers a yes for one time only (the Mac app's small window): nothing about the session or a lasting rule. */
  note_once: z.unknown().optional(),
  default_to_no: z.literal(true).optional().catch(undefined),
  /** What a yes opens for this one call (permission-opens.ts `cleanOpens`). An answer says `opens: true` when the card showed it. */
  opens: z.unknown().optional(),
  /** The thread's own agent made this tool call, so it can make it again if the card runs out. */
  ask_again: z.literal(true).optional().catch(undefined),
}

/** Why an sdk request's note is not acceptable, or null: text, in length, well formed. Same units as the sink's cut. */
export function sdkNoteProblem(note: unknown): string | null {
  if (note === undefined) return null
  if (typeof note !== 'string') return 'bad_note'
  return note.length <= HUB_PERM_NOTE_MAX && !/\p{Surrogate}/u.test(note) ? null : 'bad_note'
}

/**
 * sdk runner -> hub, on the connection that carried its `perm`, after the owner's `allow` was handed to the thread: whether the ask took it
 * (`taken`) or was no longer waiting (withdrawn, replaced, answered). The relay marks the card done only on `taken: true`.
 */
export const HubPermAck = z.looseObject({
  t: z.literal('perm_ack'),
  id: z.string().min(1).max(64),
  taken: z.boolean(),
})
