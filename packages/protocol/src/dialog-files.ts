// Needs-you prompts, the Mac side of the contract (docs/OPTION-C.md "Needs-you prompts"). The desktop supervisor reads a
// thread session's pane; when it shows a KNOWN Claude Code dialog it records it in workers.json (`WorkerDialog`). The bridge
// makes a card from it, and the files below carry the rest between the two, one set per thread under
// $TALOS_APP_HOME/workers/<thread>/. Every one is a small JSON file, mode 0600, written atomically (a temporary file, then a
// rename). Every one can be written by a program running as the same user, the agent included, so nothing in them is
// trusted to say who answered: the ANSWER carries the owner's own signature (`proof`), and the Mac presses a key only after
// checking it (steps below). Every other file only changes what a card says; none of them can press anything.
import { z } from 'zod'
import { CardId, IsoTs, ThreadId } from './ids.ts'

/**
 * The dialogs a card is made for. Any dialog Talos does not know stays as it is.
 * `dev_channels` is the development-channels startup question (its `subject` is the channels, comma separated); on Main the
 * supervisor publishes it as `supervisor.main_dialog` in workers.json, because Main has no entry of its own, and the card
 * goes to the default thread; a thread session's own copy is an entry's `dialog`.
 * `bypass` is Claude Code's "running in Bypass Permissions mode" disclaimer: no subject, two options (No, exit / Yes, I accept).
 * It is a SAFETY question: only the owner's own tap answers it (a signed paired-device answer on the phone, a real click on the Mac).
 * `tool_permission` is a tool's own permission question (a Bash command, a file create or edit) that Claude Code asks in the pane: `subject` is the tool and
 * the command or file (`Bash command · touch a`), the options are `Allow once` and `Deny` and nothing else (a standing grant is never offered), and it
 * is a SAFETY question like the bypass disclaimer. `agent_question` is the agent's own question (AskUserQuestion): `subject` is the question, the
 * options are its rows, and `free_text` is the index of the free-text option (`Other…`) when the screen offers one: the card draws a text field for it
 * and the owner's words travel IN the signed frame (`text`). Neither is read off a Linux supervisor's pane yet; the Mac reads both (`PaneSelect`).
 * `usage_limit` is Claude Code's usage-limit menu: `subject` says in plain words which limit and when it resets, and the options are
 * only `Stop and wait` (Escape) and `Switch model` (Escape, then `/model`), never a row that spends usage credits. The Mac reads it (`PaneSelect`).
 * `generic_select` is a numbered menu on the pane that nothing else here names: `subject` is the menu's own text as read and the options are its rows.
 * The Mac sends every such menu it can read whole (`PaneGeneric.swift`: no field, tabs, boxes or hidden text, and no screen another reader owns). The bridge says how
 * risky it is: a harmless listed menu is an ordinary card, every other one is high risk with one warning line (`apps/bridge/src/generic-menu.ts`). Only the owner's own
 * signed tap answers it (one digit), never a notification's button when high risk. A bridge makes the card only with `GENERIC_SELECT_FEATURE` from its relay.
 */
export const DIALOG_KINDS = [
  'trust',
  'mcp_consent',
  'login',
  'dev_channels',
  'bypass',
  'tool_permission',
  'agent_question',
  'usage_limit',
  'generic_select',
  'account_switch',
] as const
export const DialogKind = z.enum(DIALOG_KINDS)
export type DialogKindT = z.infer<typeof DialogKind>

/** Most buttons a card shows. The trust dialog has two, the MCP one three; the rest is room, not a promise. */
export const DIALOG_MAX_OPTIONS = 6
export const DIALOG_LABEL_MAX = 120
export const DIALOG_SUBJECT_MAX = 500
/**
 * How long a dialog card can wait for a tap, counted from when the Mac first saw it: a day. The card is not what keeps a tap safe: it
 * is closed as soon as its question leaves the screen, an answer is only taken for the exact dialog id on the pane now, and the tap's
 * own signed time (`DialogProof.maxAgeMs`, 15 minutes) is a separate, unchanged bound. A bridge from before this change still cuts its
 * card at 15 minutes (it takes the smaller of this and the Mac's `expires_at`), which is the old behaviour. The starting-worker wait
 * (`dialogLimit`, 900 s) is not this number and does not move.
 */
export const DIALOG_TTL_S = 24 * 3600
/** A file bigger than this is not one of ours and is never read whole (every file except the answer). */
export const DIALOG_FILE_MAX_BYTES = 4096
/**
 * The answer file carries the signed frame and the card's binding (up to 6 options of 120 characters and a 500 character
 * subject, each possibly escaped twice), so it has its own, larger cap.
 */
export const DIALOG_ANSWER_MAX_BYTES = 16 * 1024
/** The longest card binding a proof carries. */
export const DIALOG_BINDING_MAX = 12288
/** An answer older than this (by its own `at`) is ignored, or dated this far ahead. Same limits as agent-request.json. */
export const DIALOG_ANSWER_MAX_AGE_MS = 300_000
export const DIALOG_ANSWER_MAX_FUTURE_MS = 60_000
/**
 * The Mac writes `dialog-result.json` within this long of taking an answer. The bridge gives up on a report after this long,
 * ends the card as unconfirmed and DELETES the answer file, so a late Mac finds nothing to press (the answer's own window above
 * is the outer limit for a bridge that stopped).
 */
export const DIALOG_RESULT_WAIT_MS = 60_000
/** The signed frame's `ts` must be at most this old, and at most this far ahead of the Mac's clock, when the Mac checks it. */
export const DIALOG_PROOF_MAX_AGE_MS = 15 * 60_000
export const DIALOG_PROOF_MAX_FUTURE_MS = 2 * 60_000
/**
 * The Mac posts its old thread line for a dialog only when no card file (`dialog-card.json` naming this dialog) has appeared
 * this long after it first saw the dialog. The bridge makes the card within a second of workers.json changing (it watches the
 * folder) and at the latest at its next 10 second poll, so 15 seconds covers one whole poll and the write. An old bridge, a
 * relay without `needs-you/1` or a bridge that is down never writes the file, and the owner then gets the line as before.
 */
export const DIALOG_CARD_WAIT_MS = 15_000

/**
 * One sighting of a dialog. Unique per sighting: a dialog that goes away and comes back has a new id. The Mac makes it from at
 * least 128 bits of randomness (22 or more characters of base64url, or 32 hex), so no one can name a dialog before it is on
 * the pane. A schema cannot check randomness; it checks the length and the characters.
 */
export const DialogId = z.string().regex(/^[A-Za-z0-9_-]{22,64}$/)
/** How the ids of the browser panel's "import your Chrome logins" cards start: a question of Talos's own, never a session's wait. */
export const IMPORT_DIALOG_PREFIX = 'cimp'
/** The Chrome-login import card is an `agent_question` the bridge itself makes and answers. Its id says so: the prefix, then a ULID. */
const CHROME_IMPORT_ID = new RegExp(`^${IMPORT_DIALOG_PREFIX}[0-9A-HJKMNP-TV-Z]{26}$`)
export const isChromeImportDialog = (dialogId: string): boolean => CHROME_IMPORT_ID.test(dialogId)
/** Names one answer, so the reader acts on it at most once. */
export const DialogControlId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

const Label = z.string().min(1).max(DIALOG_LABEL_MAX)

/** The most questions one AskUserQuestion carries, drawn by Claude Code as tabs. */
export const DIALOG_MAX_QUESTIONS = 4

/**
 * One of the agent's several questions (a tab on the pane), exactly as the Mac read it: the tab's name, the question and its options, with the
 * free-text one (`Other…`) named by its index when the tab has one.
 */
export const DialogQuestion = z
  .strictObject({
    header: z.string().min(1).max(60),
    question: z.string().min(1).max(DIALOG_SUBJECT_MAX),
    options: z.array(Label).min(2).max(DIALOG_MAX_OPTIONS),
    free_text: z
      .number()
      .int()
      .min(0)
      .max(DIALOG_MAX_OPTIONS - 1)
      .optional(),
    /** With `free_text`: the widest answer the Mac's pane can show back, counted by `dialogTextWidth`. */
    text_max: z.number().int().min(1).max(DIALOG_LABEL_MAX).optional(),
  })
  .refine((q) => q.free_text === undefined || q.free_text < q.options.length, {
    path: ['free_text'],
    message: 'the free-text option is one of the options',
  })
export type DialogQuestionT = z.infer<typeof DialogQuestion>
export const DialogQuestions = z.array(DialogQuestion).min(2).max(DIALOG_MAX_QUESTIONS)

type QuestionsShape = {
  kind?: string
  dialog_kind?: string
  subject: string | null
  options: string[]
  free_text?: number | undefined
  questions?: unknown
}
/**
 * A dialog of several questions is an `agent_question` with no subject, options or free text of its own: all of it is per question. A reader from
 * before `questions` refuses the empty `options`, so it makes no card, and never one for a single tab.
 */
export const questionsFit = (d: QuestionsShape): boolean =>
  d.questions === undefined ||
  ((d.dialog_kind ?? d.kind) === 'agent_question' &&
    d.subject === null &&
    d.options.length === 0 &&
    d.free_text === undefined)

/**
 * With a `dev_channels` dialog the guard refused because Main's start command is not the one the owner last confirmed: what differs at
 * the level the launch fingerprint knows. Names only, never a value (an env value can be a secret). An empty list means the Mac cannot say
 * what changed (nothing was confirmed before, or the stored confirmation could not be checked).
 */
export const LAUNCH_CHANGED_PIECES = ['folder', 'program', 'flags', 'env'] as const
export const LaunchChanged = z.array(z.enum(LAUNCH_CHANGED_PIECES)).max(LAUNCH_CHANGED_PIECES.length)

export const FreeText = z
  .number()
  .int()
  .min(0)
  .max(DIALOG_MAX_OPTIONS - 1)
/** A generic menu is its text and at least two rows to pick between: with neither there is nothing for the owner to decide on. */
export const genericSelectFits = (d: {
  kind?: string
  dialog_kind?: string
  subject: string | null
  options: string[]
}) => (d.dialog_kind ?? d.kind) !== 'generic_select' || (d.subject !== null && d.options.length >= 2)
export const GENERIC_SELECT_REFINE = {
  path: ['options'],
  message: 'a generic menu has its screen text and two or more rows',
}
/** The only two choices a usage-limit card has. Any other option (a row that spends credits, say) is not a card. */
export const USAGE_LIMIT_OPTIONS = ['Stop and wait', 'Switch model'] as const
export const usageLimitOptionsFit = (d: { kind?: string; dialog_kind?: string; options: string[] }): boolean => {
  if ((d.dialog_kind ?? d.kind) !== 'usage_limit') return true
  const allowed: readonly string[] = USAGE_LIMIT_OPTIONS
  return new Set(d.options).size === d.options.length && d.options.every((o) => allowed.includes(o))
}
const freeTextFits = (d: { kind?: string; dialog_kind?: string; options: string[]; free_text?: number | undefined }) =>
  d.free_text === undefined || ((d.dialog_kind ?? d.kind) === 'agent_question' && d.free_text < d.options.length)

/**
 * `account_switch` is Claude Code's "This session belongs to another account" Select. Its card has ONE button, the row that keeps the session id
 * and stops asking for this pair of accounts; the rows that copy the session (a new id) or exit are never offered. `subject` is `<started> → <current>`.
 */
/** The thread's `needs_you.kind` while it waits on that question. */
export const NEEDS_YOU_ACCOUNT_SWITCH = 'an account-switch question'
/** Main runs but has not answered past its stuck limit with Claude reachable; only the SDK helper writes it, for `main_needs_you` (#1786). */
export const NEEDS_YOU_MAIN_STUCK = 'not answering'
/**
 * SDK Main hit the plan's usage limit (#2165): only the SDK helper writes it, in main-restart-check.json. The phone gets `usage limit`
 * with no step (there is no pane and no menu), and it holds no restart back.
 */
export const NEEDS_YOU_MAIN_SDK_LIMIT = 'plan usage limit'
/**
 * SDK Main runs, but Claude refused its sign-in (#2165): as above, only in main-restart-check.json. The phone gets `sign in`; a restart
 * is what ends it after a sign-in, so it holds none back.
 */
export const NEEDS_YOU_MAIN_SDK_SIGN_IN = 'Claude sign-in'
export const ACCOUNT_SWITCH_CHOICE_PREFIX = "Continue, and don't ask again for "
export const accountSwitchOptionsFit = (d: { kind?: string; dialog_kind?: string; options: string[] }): boolean =>
  (d.dialog_kind ?? d.kind) !== 'account_switch' ||
  (d.options.length === 1 && (d.options[0] as string).startsWith(ACCOUNT_SWITCH_CHOICE_PREFIX))

/** A login dialog has nothing to choose, and several questions have their options per question; the others have at least one option. */
export const optionsFitKind = (d: { dialog_kind?: string; kind?: string; options: string[]; questions?: unknown }) =>
  (d.dialog_kind ?? d.kind) === 'login' || d.questions !== undefined ? d.options.length === 0 : d.options.length >= 1

/**
 * The shared shape of a dialog on a card and in workers.json. `subject` is the folder or server the dialog is about, exactly
 * as read from the screen, or null when the Mac could not read it exactly. `options` are the labels as read, in screen order.
 */
export const DialogFacts = {
  subject: z.string().min(1).max(DIALOG_SUBJECT_MAX).nullable(),
  options: z.array(Label).max(DIALOG_MAX_OPTIONS),
}

/**
 * workers.json, `threads.<id>.dialog` (the supervisor writes it): present while the dialog is on the pane, absent when it is
 * gone. A new `id` means a new sighting. `cursor` is the index of the highlighted option, or null when the Mac could not
 * tell. `expires_at` is `seen_at` plus DIALOG_TTL_S. A value that does not fit is read as "no dialog", never as an error:
 * workers.json carries the state of every thread and one bad field must not hide the rest.
 */
export const WorkerDialog = z
  .object({
    id: DialogId,
    kind: DialogKind,
    ...DialogFacts,
    cursor: z
      .number()
      .int()
      .min(0)
      .max(DIALOG_MAX_OPTIONS - 1)
      .nullable(),
    launch_changed: LaunchChanged.optional(),
    /** A question's free-text option: its index in `options`. Absent for every other dialog and for a question with none. */
    free_text: FreeText.optional(),
    /** Several questions at once (an `agent_question` only): every tab, in order. */
    questions: DialogQuestions.optional(),
    seen_at: IsoTs,
    expires_at: IsoTs,
  })
  .refine(optionsFitKind, { path: ['options'], message: 'a login dialog has no options; the others have at least one' })
  .refine(questionsFit, {
    path: ['questions'],
    message: 'several questions are one question dialog with nothing of its own',
  })
  .refine(freeTextFits, {
    path: ['free_text'],
    message: 'only a question has a free-text option, and it is one of its options',
  })
  .refine(usageLimitOptionsFit, {
    path: ['options'],
    message: 'a usage-limit dialog offers only Stop and wait and Switch model',
  })
  .refine(genericSelectFits, GENERIC_SELECT_REFINE)
  .refine(accountSwitchOptionsFit, {
    path: ['options'],
    message: 'an account-switch dialog offers only the row that continues with the same session',
  })
export type WorkerDialogT = z.infer<typeof WorkerDialog>

/** What an answer carries: an option index, `open` (the login card's one button) or `answers` (several questions). Exactly one of choice and action. */
const choiceOrOpen = (a: { choice?: number | undefined; action?: 'open' | 'answers' | undefined }) =>
  (a.choice === undefined) !== (a.action === undefined)

/**
 * The owner's own signature on the tap, so the answer file proves itself (see the steps below). `signed` is the exact text the
 * owner's device signed: `ownerSignedString(frame)`, the JCS form of the `card.resolve` frame without `osig`, `relay` and
 * `stepup_token`, built from the RAW frame as received. `binding` is `jcs(card binding)`, the text `payload_hash` commits to.
 */
export const DialogProof = z.strictObject({
  signed: z.string().min(1).max(4096),
  osig: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  device_id: z.string().regex(/^d_[a-z2-7]{20}$/),
  binding: z.string().min(1).max(DIALOG_BINDING_MAX),
})
export type DialogProofT = z.infer<typeof DialogProof>

/**
 * `workers/<thread>/dialog-answer.json` (the bridge writes, the Mac reads, acts on and deletes): press this. Written only
 * after the card's answer was recorded first-wins. `v` is 2. At most DIALOG_ANSWER_MAX_BYTES.
 *
 * `choice`, `action`, `label` and `by` at the top are for DISPLAY and for the Mac's log only; the Mac presses from what the
 * signed text says. `by` is the device that answered ("Alex's iPhone").
 *
 * HOW THE MAC VERIFIES (every step must pass, in this order, or it presses NOTHING and writes `dialog-result.json` with
 * `nothing_pressed`, reason `unverified` for steps 1 to 4 and `screen_changed` for step 5, or `already_answered`):
 *
 *  1. `proof.device_id` is a **device paired and not revoked in devices.json** (`$TALOS_APP_HOME/devices.json`: an entry with that
 *     `id`, a `pubkey_jwk`, and no `revoked_at`), and its P-256 public key `K` satisfies `deviceIdFromSpki(K) == proof.device_id`,
 *     where `deviceIdFromSpki(spki)` is `"d_" + first 20 characters of the lowercase RFC 4648 base32 (no padding) of
 *     SHA-256(spki)`, `spki` being the DER SubjectPublicKeyInfo of `K`. The lookup is one function, `pinnedKey(device_id) -> K | nil`,
 *     so where the keys come from can change in one place. (devices.json can be written by any program running as the same user;
 *     the tripwire is what is meant to catch a device added that way. See docs/SECURITY.md.) A Mac whose devices.json is missing,
 *     unreadable or has no such device passes nothing here: the card says "Answer on the Mac".
 *  2. The owner signature checks. `proof.osig` is base64url (no padding) of 64 raw bytes (IEEE P1363, `r || s`, NOT DER). It
 *     is an ECDSA P-256 / SHA-256 signature by `K` over the UTF-8 bytes of the string
 *         "talos-owner/v1" + "\n" + proof.device_id + "\n" + sha256Hex(proof.signed)
 *     where `sha256Hex` is the lowercase hex of SHA-256 over the UTF-8 bytes of `proof.signed` exactly as stored in the file
 *     (do not parse and re-serialize it). The domain string is `OWNER_SIG_DOMAIN` in packages/protocol/src/owner-sig.ts.
 *  3. Parse `proof.signed` as JSON. It must be an object with `type == "card.resolve"`, `action == "primary"`, NO `edited`
 *     key, `device_id == proof.device_id`, and a `choice` that is an integer 0 to 5 (absent only for a login dialog, which is
 *     answered with `action:'open'`). Its `ts` (ISO 8601) must be no more than 15 minutes before the Mac's clock and no more
 *     than 2 minutes after it.
 *  4. `"sha256:" + sha256Hex(proof.binding) == signed.payload_hash`. Parse `proof.binding`: `kind == "dialog"`,
 *     `id == signed.card_id`, `thread_id` is THIS worker's thread, `payload.thread` is this thread, `payload.dialog_id` is the id
 *     of the dialog on the pane now, and `payload.dialog_kind`, `payload.subject` and `payload.options` are EXACTLY equal (same
 *     strings, same order, same count; `subject` null equals null) to the Mac's own in-memory record of that sighting, the one
 *     it wrote to workers.json. A login dialog has no options and no `choice`.
 *     A question's free-text answer carries its words in the signed frame as `text` (one line, 1 to 120 characters, no control or invisible
 *     character): the frame has a `text` if and only if `choice` is the Mac's recorded `free_text` index, and `payload.free_text` equals it.
 *     Several questions (`payload.questions`, which must equal the Mac's record exactly): the signed frame has no `choice` and no `text` but `answers`,
 *     one per question in order, each `{choice}` within that question's options, with `text` if and only if the choice is its `free_text`; the answer
 *     file says `action:'answers'`. The Mac fills each tab and submits only when the review tab lists exactly those answers.
 *  5. `payload.options[signed.choice]` equals, character for character, the label the screen shows now at that place, and the
 *     Mac has not pressed anything for this `dialog_id` before (a press by a popup click, or by an earlier answer, counts).
 *     Then it presses at most once per `dialog_id`. For login nothing is typed: the Mac brings Terminals forward.
 *
 * The Mac may check cheaper things first (the file is regular, small, `dialog_id` is on the pane) but never skips one.
 */
export const DialogAnswer = z
  .strictObject({
    v: z.literal(2),
    dialog_id: DialogId,
    choice: z
      .number()
      .int()
      .min(0)
      .max(DIALOG_MAX_OPTIONS - 1)
      .optional(),
    /** `answers`: several questions; every choice is in the signed frame's `answers`, and nowhere else. */
    action: z.enum(['open', 'answers']).optional(),
    /** The label the owner saw on the button. Display only. */
    label: Label,
    by: z.string().min(1).max(60),
    at: IsoTs,
    control_id: DialogControlId,
    proof: DialogProof,
  })
  .refine(choiceOrOpen, { message: 'exactly one of choice and action' })
export type DialogAnswerT = z.infer<typeof DialogAnswer>

export const DIALOG_OUTCOMES = ['pressed', 'nothing_pressed', 'opened', 'partial'] as const
export const DIALOG_NOTHING_REASONS = ['screen_changed', 'already_answered', 'unverified', 'unconfirmed'] as const
/** Why a usage-limit answer stopped part way (`outcome: 'partial'`): Escape went, so it is never "nothing pressed". */
/** `tabs`: an answer to several questions that stopped part way; nothing was submitted. */
export const DIALOG_PARTIAL_REASONS = ['closed', 'typed', 'cleared', 'tabs'] as const
export const DIALOG_RESULT_SOURCES = ['card', 'mac'] as const
/**
 * `workers/<thread>/dialog-result.json` (the Mac writes, the bridge reads and deletes): what happened. Strict.
 *  - `source: 'card'`: the report on a bridge answer. `control_id` is that answer's and is required. `pressed` carries the
 *    `choice` and the `label` the screen showed (both required); `opened` is the login card's one button; `nothing_pressed`
 *    says why in `reason`: `screen_changed` (the screen did not match, the default), `already_answered` (a popup click or an
 *    earlier answer got there first) or `unverified` (a proof check failed, or that device is not paired and not revoked in devices.json).
 *  - `source: 'mac'`: the owner pressed a button on the Mac popup. No `control_id`. `pressed` (with `choice` and `label`) or
 *    `opened`. The bridge only changes what the card SAYS ("Answered on this Mac") and only once a fresh workers.json shows the
 *    dialog gone, so the Mac writes this file BEFORE it drops the dialog from workers.json.
 * `at` is the Mac's clock when it wrote the file.
 */
export const DialogResult = z
  .strictObject({
    v: z.literal(1),
    dialog_id: DialogId,
    control_id: DialogControlId.optional(),
    source: z.enum(DIALOG_RESULT_SOURCES),
    outcome: z.enum(DIALOG_OUTCOMES),
    choice: z
      .number()
      .int()
      .min(0)
      .max(DIALOG_MAX_OPTIONS - 1)
      .optional(),
    label: Label.optional(),
    reason: z.enum([...DIALOG_NOTHING_REASONS, ...DIALOG_PARTIAL_REASONS]).optional(),
    at: IsoTs,
  })
  .refine((r) => r.source === 'mac' || r.control_id !== undefined, {
    path: ['control_id'],
    message: 'a card result names its answer',
  })
  .refine((r) => r.source === 'card' || (r.outcome !== 'nothing_pressed' && r.outcome !== 'partial'), {
    path: ['outcome'],
    message: 'a popup press is a press',
  })
  .refine(
    (r) =>
      r.outcome === 'partial'
        ? r.reason !== undefined && (DIALOG_PARTIAL_REASONS as readonly string[]).includes(r.reason)
        : r.reason === undefined || (DIALOG_NOTHING_REASONS as readonly string[]).includes(r.reason),
    { path: ['reason'], message: 'a partial answer says how far it got; nothing_pressed says why' },
  )
  .refine((r) => r.outcome !== 'pressed' || (r.choice !== undefined && r.label !== undefined), {
    path: ['label'],
    message: 'a press says which option',
  })
  .refine((r) => r.outcome === 'nothing_pressed' || r.outcome === 'partial' || r.reason === undefined, {
    path: ['reason'],
    message: 'only nothing_pressed and partial have a reason',
  })
export type DialogResultT = z.infer<typeof DialogResult>

/**
 * `workers/<thread>/tabs-wanted.json` (the bridge writes, the Mac reads): a card of several questions could be made for this thread now (the relay
 * takes one, and no question of the hook's waits). Only then does the Mac press the arrows that read the other tabs. The bridge writes it again
 * every TABS_WANTED_REFRESH_MS and takes it away when that stops being true; the Mac ignores one older than TABS_WANTED_MAX_AGE_MS. It answers
 * nothing: written by anything else, the most it does is let the Mac read an ask no person is looking at.
 */
export const TABS_WANTED_FILE = 'tabs-wanted.json'

/**
 * Main's own card and result files, apart from a worker's `dialog-card.json` / `dialog-result.json` in the same folder (the
 * default thread holds both Main's dialog and its worker's). The bridge writes the card file; the Mac writes the result file.
 * Until the Mac app writes `main-dialog-result.json` the bridge also takes Main's result from the shared name.
 */
export const MAIN_DIALOG_CARD_FILE = 'main-dialog-card.json'
export const MAIN_DIALOG_RESULT_FILE = 'main-dialog-result.json'
export const TABS_WANTED_REFRESH_MS = 10_000
export const TABS_WANTED_MAX_AGE_MS = 45_000
export type TabsWantedFileT = { v: 1; thread_id: string; at: string }

export const DIALOG_CARD_STATUSES = ['waiting', 'answered', 'closed', 'expired'] as const
/**
 * `workers/<thread>/dialog-card.json` (the bridge writes, the Mac reads): the card for a dialog exists. Written when the card
 * is made and rewritten when it changes. While a file naming a dialog is there, the Mac does not post its thread line for it.
 * `status`: waiting (nobody answered yet), answered (`by` and `label` say who and what), closed (the dialog went away
 * while waiting), expired (nobody answered in time; the bridge posts the one thread line). The Mac popup shows "Answered on
 * <by>" from it.
 */
export const DialogCardFile = z.object({
  v: z.literal(1),
  dialog_id: DialogId,
  card_id: CardId,
  thread_id: ThreadId.optional(),
  status: z.enum(DIALOG_CARD_STATUSES).default('waiting'),
  by: z.string().max(60).optional(),
  label: Label.optional(),
  at: IsoTs,
})
export type DialogCardFileT = z.infer<typeof DialogCardFile>

/** Parses a dialog file's text with one of the schemas above. Anything that does not fit is null; never throws. */
export function parseDialogFile<S extends z.ZodType>(schema: S, text: string): z.infer<S> | null {
  try {
    const r = schema.safeParse(JSON.parse(text))
    return r.success ? r.data : null
  } catch {
    return null
  }
}

/** Is an answer fresh by its own `at`, on the reader's clock? */
export function dialogFileFresh(at: string, nowMs: number): boolean {
  const t = Date.parse(at)
  return Number.isFinite(t) && nowMs - t <= DIALOG_ANSWER_MAX_AGE_MS && t - nowMs <= DIALOG_ANSWER_MAX_FUTURE_MS
}

/**
 * `workers/<thread>/hook-card.json` (the bridge writes, the Mac reads): asks of this thread's CLI session that its PermissionRequest hook put on a
 * card, one entry per kind of ask, each until its card runs out. The Mac offers no dialog for those, so without this it would post "Talos could not
 * put it on a card" next to the card. Only the kind is named, never the call. When a card ends, `until` becomes HOOK_CARD_LINGER_MS from then (the
 * prompt takes a moment to leave the pane). `pid` is the bridge's: a bridge that died has no open card, whatever its file says. Display only: forged,
 * the most it does is hold that one line back.
 */
export const HOOK_CARD_FILE = 'hook-card.json'
export const HOOK_CARD_KINDS = ['bash', 'file', 'question', 'other'] as const
export type HookCardKindT = (typeof HOOK_CARD_KINDS)[number]
/** Longer than a pane takes to show, and the supervisor to believe, that an answered prompt is gone (`dialog_settle_s` and a look or two). */
export const HOOK_CARD_LINGER_MS = 10_000
/** No hook waits this long: a hold that says more is not one of ours. */
export const HOOK_CARD_MAX_MS = 2 * 3600_000
export const HookCardFile = z.strictObject({
  v: z.literal(1),
  thread_id: ThreadId,
  pid: z.number().int().positive(),
  holds: z.array(z.strictObject({ kind: z.enum(HOOK_CARD_KINDS), until: IsoTs })).max(HOOK_CARD_KINDS.length),
})
export type HookCardFileT = z.infer<typeof HookCardFile>

const HOOK_CARD_TOOLS: ReadonlyMap<string, HookCardKindT> = new Map([
  ['Bash', 'bash'],
  ['Write', 'file'],
  ['Edit', 'file'],
  ['MultiEdit', 'file'],
  ['NotebookEdit', 'file'],
  ['AskUserQuestion', 'question'],
])
export const hookCardKind = (tool: string): HookCardKindT => HOOK_CARD_TOOLS.get(tool) ?? 'other'

/**
 * Does the file say a card is open for the prompt on the pane? `prompt` is the kind the pane reader gave it. One it could not name (`other`: an MCP
 * call, or a header cut off by a short pane) is any ask but a question. The caller has checked the file's thread and that its bridge is alive.
 */
export function hookCardHolds(f: HookCardFileT, prompt: HookCardKindT, nowMs: number): boolean {
  return f.holds.some((h) => {
    const left = Date.parse(h.until) - nowMs
    const same = prompt === 'other' ? h.kind !== 'question' : h.kind === prompt
    return same && left > 0 && left <= HOOK_CARD_MAX_MS
  })
}
