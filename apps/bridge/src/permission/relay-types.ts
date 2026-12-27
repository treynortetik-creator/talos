// The shapes the permission relay passes around (relay.ts): the open cards, a hook's request and the answer it gets, the checks
// before and after an owner's resolve.
import type { CardT, composePermissionCard, ErrorCodeT } from '@talos-app/protocol'
import type { ResultWatch } from './transcript-watch.ts'

/** A channel request, as `onRequest` parsed it. */
export type ChannelRequest = Parameters<typeof composePermissionCard>[0]['request']

/**
 * `paired`: for a hook card that took the place of a channel card, the channel request it stands in for. If the hook ends with no
 * answer (it died, was ended, timed out, or its card could not be sent) the prompt is still open at Claude Code, so that channel card is
 * raised again (`drop`).
 */
export type Pending = {
  card: CardT
  requestId: string
  /** Raised for a PermissionRequest hook (kit/hooks/permission-relay.py), answered to that hook and not over MCP. */
  hook?: true
  /** The scope an "Always allow" tap on this hook card would keep its rules in: the proven thread, or `main` (always-tools.ts). */
  scope?: string
  mismatch?: boolean
  /** The Mac app's small window shows this card: an SDK session's ask on a Mac without a relay. */
  here?: true
  paired?: ChannelRequest
  /** The exact-call watch of this card (`watchResult`); a channel card raised again takes it over from its hook card. */
  armed?: ResultWatch
  /** Set on a channel card a hook's id was attached to (route H2): tool + input. A second request with that key ends the watch (see `seen`). */
  carriedKey?: string
  /** The card may say it can be asked again when its time runs out (see HookRequest.ask_again). */
  askAgain?: true
  /** An SDK card's ack (see HookRequest.ack): an allow marks the card done only when this says the ask took it. */
  ack?: () => Promise<boolean>
  /** Tells the supervisor this hook card is over (hook-card-file.ts). */
  ended?: (() => void) | undefined
}

/**
 * A prompt a PermissionRequest hook reports. `thread` is a PROVEN worker thread (hub/server.ts), absent for the main session;
 * `pid` and `cwd` are what a main-session hook says about itself (shown on its card, never trusted for anything else).
 */
export type HookRequest = {
  thread?: string
  tool_name: string
  tool_input: unknown
  pid?: number
  /** The pid at the other end of the hub socket as the kernel reports it (hub/peer-pid.ts), when it could be read: the proof Main's scope rests on. */
  peer_pid?: number
  cwd?: string
  /** The session's permission mode as the hook's input names it (`permission_mode`); used only for the "why it asked" line. */
  mode?: string
  /** The hook passes on an answer that names photos and files whole (an older one cuts it). An SDK ask always does. */
  answer_files?: true
  /** The rule Claude Code offered for "Allow for this session", as the hook kept it (checked again by `cleanSessionRules` when the card is made). */
  suggest?: { rules: unknown }
  /**
   * The call this prompt is for, when the hook tied it to exactly ONE PreToolUse record of its own session: the call's tool_use id, the
   * session, the subagent (when the call is a subagent's) and the transcript path the hook was given. `watchResult` reads the transcript.
   */
  session_id?: string
  tool_use_id?: string
  agent_id?: string
  transcript_path?: string
  /** The SDK runner asks for a thread with no pane (hub/server.ts `proveSdkAsker`): no "Always allow" is offered, since no hook reads a stored rule. */
  sdk?: true
  /** With `sdk`: plain words the card shows with the call (what "for the session" would change, and the cautions). */
  note?: string
  /** With `sdk`: `note` without the session and lasting rules, for the Mac app's small window, whose yes counts one time. */
  note_once?: string
  /** With `sdk`: the SDK asked that the prompt not open on approve (no notification Approve, Deny first, no session choice). */
  default_no?: true
  /** With `sdk`: a normal tool call of the thread's own agent, the one kind that can be made again after its card ran out. */
  ask_again?: true
  /** With `sdk`: what a yes opens for this one call, shown on the card's face (protocol permission-opens.ts). No card when it cannot be shown. */
  opens?: unknown
  /** With `sdk`: settles once the runner says whether the ask took an allow (`perm_ack`); false: no longer waiting. */
  ack?: () => Promise<boolean>
}
/** `allow` and `deny` are only ever the owner's signed answer to the card; everything else is `none` (leave the prompt alone). */
export type HookDecision = {
  decision: 'allow' | 'deny' | 'answer' | 'none'
  reason: string
  /** With `answer` only (an AskUserQuestion, permission/question.ts): the question text to its answer, which the hook hands back as `updatedInput.answers`. */
  answers?: Record<string, string>
  /** With `answers`: question position -> the index of the option the owner tapped (none for typed words or no answer). The asker maps it to its own label. */
  choices?: Record<string, number>
  /** The owner's own words with a `deny` (cleaned, capped): signed in the card.resolve, so no program wrote them. Never logged. */
  note?: string
  /** With an `allow` only: the owner's signed tap chose "Allow for this session". The hook prints its own stored rule; nothing here names one. */
  session?: true
  /** With `session`: the hash the owner signed, which the hook compares with its own stored rules. */
  session_hash?: string
  /** With `none` and `timeout`, for a call that can be made again: the card that ran out, so the agent knows which call the owner's "Ask again" means. */
  card_id?: CardT['id']
}

export type PreCheck =
  | { handled: false }
  | { handled: true; ok: true }
  | { handled: true; ok: false; code: ErrorCodeT; reason: string }

export type ResolveOutcome = { ok: true } | { ok: false; code: ErrorCodeT; reason: string }

/** A relay card that can stand in for a hook's. `sent` settles once the send is over: true when it went, false when it threw. */
export type RelayNote = {
  tool: string
  json: string
  at: number
  sent: Promise<boolean>
  cardId: string
  params: ChannelRequest
}
/** A Main-session hook card with a session offer that no relay card has been paired with yet (a relay request for the same call is then not made). */
export type HookOffer = { tool: string; json: string; at: number }

/**
 * Backstop only: Claude Code ends the hook when the prompt is answered at the Mac or blocked by its own countdown, and the hook's
 * socket closing closes the card. This covers a hook that is somehow neither answered nor ended.
 */
export const HOOK_MAX_WAIT_MS = 3_700_000
/** The backstop fires this much before the card's own expiry, so the two never tie. */
export const HOOK_BACKSTOP_LEAD_MS = 10

/** Why a hook card closed with no answer from the owner (relay.ts `drop`): the prompt is still open, so a channel card it replaced comes back. */
export const HOOK_ENDED_UNANSWERED = new Set(['hook_gone', 'timeout', 'send_failed'])
/** The tools whose allow rules name a path: with the extra lock on they are allowed once only. */
export const PATH_EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/**
 * A preview in one comparable form. Whitespace runs become ONE space (never nothing: `rm -rf a b` is not `rm -rf ab`). A preview
 * that is JSON is re-serialised first, so the relay's spacing between keys and values does not matter; one that is not (cut, or
 * reshaped) stays as text and so matches nothing.
 */
export const normPreview = (s: string): string => {
  let t = s
  try {
    t = JSON.stringify(JSON.parse(s))
  } catch {
    // not JSON: compared as text
  }
  return t.replace(/\s+/g, ' ').trim()
}
