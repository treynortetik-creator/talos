// What a thread session waits on the owner for (`needs_you`) and why it cannot take a message (`pointer_hold`): the words and
// shapes the supervisor writes into workers.json (docs/OPTION-C.md 2.2). thread-sessions.ts re-exports all of it.
import { z } from 'zod'
import { NEEDS_YOU_ACCOUNT_SWITCH, NEEDS_YOU_MAIN_STUCK } from './dialog-files.ts'
import { IsoTs } from './ids.ts'
import { clipUnits } from './untrusted.ts'

/** `needs_you.kind`, in UTF-16 units: what the session waits on the owner for, in the supervisor's words (a dialog's name). */
export const WORKER_NEEDS_YOU_KIND_MAX = 80
/**
 * The `needs_you.kind` values of screens the owner must never be told to "answer" (the Mac's `DialogMatcher.Screen.answerless`): the
 * computer-use permission dialog (Enter on its first row opens System Settings) and the usage-limit screen (one option spends usage
 * credits; the Mac sends it no key). Same words as the Mac writes.
 */
export const NEEDS_YOU_COMPUTER_USE = 'computer-use permissions'
export const NEEDS_YOU_USAGE_LIMIT = 'usage limit'
/** The deaf-thread alarm's kind (deaf-thread.ts): Talos cannot type into the pane, so its messages wait. Same words as the Mac's `WorkerNotice.refusedKind`. */
export const NEEDS_YOU_UNTYPEABLE = 'something Talos does not type into'
/**
 * The `needs_you.kind` names a supervisor writes for the prompts it knows (the Mac's SessionSwitcher.promptName; Linux uses the same
 * words). Any other kind is a screen's own title, which can name a file: `workers.status` says "a prompt" and the title stays on the Mac.
 */
export const WORKER_NEEDS_YOU_KINDS = [
  'trust this folder',
  'approve a project MCP server',
  'bypass permissions',
  'sign in',
  NEEDS_YOU_COMPUTER_USE,
  NEEDS_YOU_USAGE_LIMIT,
  NEEDS_YOU_UNTYPEABLE,
  NEEDS_YOU_ACCOUNT_SWITCH,
  NEEDS_YOU_MAIN_STUCK,
  'development channels',
  'an unknown question',
  'conversation not found',
] as const
export const NEEDS_YOU_OTHER_PROMPT = 'a prompt'
/** Where a step is done on a Mac: its sentences are the Mac's, byte for byte. */
export const NEEDS_YOU_MAC_PLACE = 'at the Mac'
const NEEDS_YOU_STEPS: Record<string, (place: string) => string> = {
  [NEEDS_YOU_MAIN_STUCK]: (place) => `if it stays quiet, restart it from the Talos menu ${place}`,
  // computer use is Claude Code's on a Mac only, but the kind is shared: elsewhere its pane is closed the same way
  [NEEDS_YOU_COMPUTER_USE]: (place) =>
    place === NEEDS_YOU_MAC_PLACE
      ? 'press Esc in its pane at the Mac to close it (Esc only: Enter opens System Settings)'
      : `press Esc in its pane ${place} to close it (Esc only)`,
  [NEEDS_YOU_USAGE_LIMIT]: (place) =>
    `press Esc in its pane ${place}, then /model <another model> (Talos presses nothing there: one option spends usage credits)`,
  // no place: Restart is in the app, on the phone too
  [NEEDS_YOU_UNTYPEABLE]: () => 'restart it: it keeps its conversation (the button is in the thread)',
}
/**
 * What the owner does for a `needs_you.kind`, for the kinds that must never read as "answer it"; undefined for any other kind, one
 * this build does not know included (the caller then says what it always said). `place`: where, in the platform's words ("at the
 * Mac", the default and the Mac's sentences unchanged; a Linux computer's "on <its name>", or "there" in a sentence that names it).
 */
export function needsYouStep(kind: unknown, place: string = NEEDS_YOU_MAC_PLACE): string | undefined {
  return typeof kind === 'string' && Object.hasOwn(NEEDS_YOU_STEPS, kind)
    ? (NEEDS_YOU_STEPS[kind] as (place: string) => string)(place)
    : undefined
}
/** How the thread's line about a question without a card starts, and how it ends on a Mac (SupervisorNotice.workerPromptLine). The app finds the line by it. */
export const QUESTION_LINE = 'This thread is waiting for your answer to a question from Claude.'
export const QUESTION_LINE_NO_CARD =
  ' Talos could not put it on a card, so nothing was pressed and it still waits for your answer.'
/** In `app_features`: the Mac app keeps a wait and its `since` over a relaunch until it has looked again, so a wait that is gone is over. */
export const QUESTION_WAIT_FEATURE = 'question-wait'
export const CLAUDE_MENU_CHOICES_MAX = 6
/**
 * A menu of Claude Code's own that Talos has no name for, as the pane shows it: its title and what its choices are called, each only when it
 * was read for sure. Screen text, which a command's output can fake: the app shows it as a quotation, no agent is given it and nothing acts on it.
 */
export const ClaudeMenu = z.object({
  title: z.string().min(1).max(400).optional().catch(undefined),
  choices: z.array(z.string().min(1).max(400)).min(2).max(CLAUDE_MENU_CHOICES_MAX).optional().catch(undefined),
})
export type ClaudeMenuT = z.infer<typeof ClaudeMenu>

/**
 * The session waits on the owner (a dialog or a prompt on its pane), since when. The supervisor raises it where it posts
 * "waiting on ..." and clears it when the prompt goes. `kind` is clipped, never refused; anything else that does not fit reads as none.
 */
export const WorkerNeedsYou = z.object({
  kind: z
    .string()
    .min(1)
    .transform((s) => clipUnits(s, WORKER_NEEDS_YOU_KIND_MAX)),
  since: IsoTs,
  /**
   * The usage-limit screen's reset as an absolute time, worked out by the supervisor that read the screen: the next such
   * moment after it read it, in the zone the screen names, else the supervisor's own. Absent when it cannot be parsed.
   */
  resets_at: IsoTs.optional().catch(undefined),
  menu: ClaudeMenu.optional().catch(undefined),
})
export type WorkerNeedsYouT = z.infer<typeof WorkerNeedsYou>

/**
 * `pointer_hold` on a workers.json entry: why a session that is alive cannot take the owner's message right now. The supervisor
 * (the Mac's and the Linux one write exactly the same) sets it; the hub reads it to say why a waiting message waits.
 * The exact rules, the same on both sides:
 *  1. Reasons: `typed_unseen` (our pointer was typed and never showed in the input box), `draft` (unsent text in the box),
 *     `scrolled` (the pane is scrolled back, tmux copy mode), `refused` (the key guard refused, or the pane shows something
 *     Talos does not type into). When two apply at once the highest wins: typed_unseen > draft > scrolled > refused.
 *  2. The supervisor writes it as soon as the hold starts; the hub decides when to show it. `needs_you`, when set, wins over
 *     `pointer_hold` for the phone line.
 *  3. `refused` is set from the FIRST refusal.
 *  4. `since` is the wall-clock ISO-8601 time the hold started, and it stays fixed while the same hold (the same reason)
 *     continues; a different reason is a new hold with its own `since`.
 *  5. Readers accept the field being absent and a reason they do not know (kept as the string, shown as the generic
 *     "<thread> is waiting for you."); a value that does not fit reads as none for this entry only.
 *  6. It is written only while a pointer is owed AND the session has a pane, and cleared as soon as either stops being true.
 */
export const POINTER_HOLD_REASONS = ['typed_unseen', 'draft', 'scrolled', 'refused'] as const
export type PointerHoldReasonT = (typeof POINTER_HOLD_REASONS)[number]
/** The highest-precedence reason of those that apply at once (POINTER_HOLD_REASONS order); null for none, or none this build knows. */
export function strongestPointerHold(applying: readonly string[]): PointerHoldReasonT | null {
  return POINTER_HOLD_REASONS.find((r) => applying.includes(r)) ?? null
}
export const WorkerPointerHold = z.object({
  /** One of POINTER_HOLD_REASONS; any other string is a reason a newer writer knows. */
  reason: z.string().min(1).max(40),
  since: IsoTs,
})
