// Needs-you prompts on the phone (docs/OPTION-C.md "Needs-you prompts"). A thread session's Claude Code pane shows a known
// dialog (trust this folder, allow an MCP server, sign in); the bridge turns what the Mac read from the screen into a
// `kind:'dialog'` card, and the owner answers with a tap on any device. The bridge, never the agent, handles the answer: it
// records it first-wins, hands it to the Mac in a file, and the Mac presses the key.
//
// The card mirrors the dialog. `options` are the labels exactly as read from the screen, in screen order, and the bound
// payload carries them, so payload_hash covers every button. Subject and labels come from a repository the owner may not
// control: they are plain text everywhere, with hidden characters shown (`dialogVisibleText`), never markdown or HTML.
import { z } from 'zod'
import { jcs, payloadHash } from './canonical.ts'
import {
  accountSwitchOptionsFit,
  DIALOG_ANSWER_MAX_BYTES,
  DIALOG_BINDING_MAX,
  DIALOG_TTL_S,
  DialogFacts,
  DialogId,
  DialogKind,
  type DialogKindT,
  DialogQuestions,
  type DialogQuestionT,
  FreeText,
  GENERIC_SELECT_REFINE,
  genericSelectFits,
  LaunchChanged,
  optionsFitKind,
  questionsFit,
  usageLimitOptionsFit,
  type WorkerDialogT,
} from './dialog-files.ts'
import { IsoTs, ThreadId } from './ids.ts'
import { bindingFrom, type CardT } from './models.ts'
import { INVISIBLE_OR_BIDI } from './permission.ts'
import { SIGNIN_URL_MAX, signInUrlAllowed } from './signin-rules.ts'

/** The relay feature that says it knows `kind:'dialog'` and the app it ships can draw one. The bridge makes none without it. */
export const NEEDS_YOU_FEATURE = 'needs-you/1'

/** The one development channel Talos adds to Main's launch (the Mac's `AutoConfirmGuard.talosChannel`). */
export const TALOS_DEV_CHANNEL = 'server:talos-app'

/**
 * In a bridge's `hello.client.features` and, only to such a bridge, in `ready.features` (past the 20 an older reader takes): the relay passes a
 * signed `card.resolve` with `answers` and ships a web app that draws a card of several questions. The bridge makes no such card without it.
 */
export const ASK_TABS_FEATURE = 'ask-tabs/1'

/**
 * In a bridge's `hello.client.features` and, only to such a bridge, in `ready.features` (past the 20 an older reader takes): the relay takes a card
 * of kind `generic_select` and ships a web app that draws it. The bridge makes no such card without it.
 */
export const GENERIC_SELECT_FEATURE = 'generic-select/1'

/**
 * The same for a card of kind `account_switch` (Claude Code's "This session belongs to another account" question, issue 1288): the relay takes
 * it and the web app draws it. The bridge makes no such card without it; the thread's line says the question waits.
 */
export const ACCOUNT_SWITCH_FEATURE = 'account-switch/1'

/**
 * In `ready.features`: the relay passes a signed `card.resolve` with `attachments` (the photos and files of a question's own-words answer). An
 * older relay refuses the whole frame.
 */
export const ASK_FILES_FEATURE = 'ask-files/1'

/**
 * How the bridge names a question card whose answer may carry files (then a ULID). The card says it, not the bridge's hello, whose list is full:
 * a question read off the pane, whose answer the Mac types there, and a question of an older bridge have other ids.
 */
export const ASK_FILES_DIALOG_PREFIX = 'askf'
const ASK_FILES_DIALOG_ID = new RegExp(`^${ASK_FILES_DIALOG_PREFIX}[0-9A-HJKMNP-TV-Z]{26}$`)

/** Whether a question's own-words answer can carry files. */
export const askTakesFiles = (d: Pick<DialogCardPayloadT, 'dialog_id' | 'dialog_kind' | 'free_text'>): boolean =>
  d.dialog_kind === 'agent_question' && d.free_text !== undefined && ASK_FILES_DIALOG_ID.test(d.dialog_id)

/**
 * What a question's card says once the agent has the answer: how many photos and files went with it. The app compares this with what it sent
 * to know whether its files went, so both sides take the words from here.
 */
export const questionSentText = (files: number): string =>
  files === 0 ? 'Answer sent' : `Answer sent with ${files} ${files === 1 ? 'file' : 'files'}`

/** The button of a card with several questions, and what its answer is called on the Mac (the review tab's own row). */
export const DIALOG_SUBMIT_LABEL = 'Submit answers'
export const DIALOG_TABS_SEND_LABEL = 'Send your answers'
export const DIALOG_TABS_ANSWERED_TEXT = 'Your answers were submitted'
export const DIALOG_TABS_STOPPED_TEXT =
  'Stopped part way, so nothing was submitted. Some questions may be filled in: finish at the Mac.'

export const DIALOG_OPEN_LABEL = 'Open on the Mac'
export const DIALOG_FOOTNOTE = 'Your Mac presses the key for you. The session answers your message once it is in.'
export const DIALOG_PRESSING_TEXT = 'Pressing the key on your Mac…'
/** The same moment on a question card: the owner answered a question, and no key is his concern. */
export const DIALOG_ANSWERING_TEXT = 'Sending your answer…'
export const DIALOG_NOTHING_PRESSED_TITLE = 'Nothing pressed'
export const DIALOG_CLOSED_TEXT = "The session isn't waiting on this anymore."
export const DIALOG_OPENED_TEXT = 'Opened on the Mac'
/** The Mac pressed nothing because it could not check the answer is the owner's (no pin for the device, or a proof check failed). */
export const DIALOG_UNVERIFIED_TEXT = 'Answer on the Mac'
/** A popup click or an earlier answer got there first, so the Mac pressed nothing for this one. */
export const DIALOG_ALREADY_ANSWERED_TEXT = 'Already answered at the Mac first.'
/** The Mac pressed something other than what was answered, or did not report. Nothing is claimed. */
export const DIALOG_MISMATCH_TEXT = 'Your Mac reported pressing something different. Check the session in Terminals.'
/** The Mac sent the key and has not seen it take (a timeout, or the prompt is still on screen). Not an answer that stood: the prompt comes back as a new card. */
export const DIALOG_SENT_UNCONFIRMED_TEXT =
  "Sent, but your Mac hasn't seen it take yet. If the prompt comes back, answer it again."
export const DIALOG_UNCONFIRMED_TEXT =
  "Your Mac didn't confirm that it pressed the key. Check the session in Terminals."

/**
 * The words every surface says for a dialog, in one table: the phone and web card (`composeDialogCard`) and the Mac popup read it. The
 * heading and the one-line explanation are per kind; `{thread}` is the thread's name (its hidden characters shown). The footers belong to
 * the surface (the card's footnote, the popup's footer). The table is committed as fixtures/needs-you/wording.json and the Mac app's tests
 * assert the popup's text equals it, so the two cannot drift. "Sign in", never "log in".
 */
export const DIALOG_WORDING = {
  title: {
    trust: 'Trust this folder?',
    mcp_consent: 'Allow this connected tool?',
    login: '{thread} needs you to sign in',
    dev_channels: "Allow Talos's development channel?",
    bypass: 'Run with permission checks off?',
    tool_permission: 'Allow this tool request?',
    agent_question: 'A question from {thread}',
    usage_limit: "{thread}'s session hit its usage limit",
    generic_select: "A menu in {thread}'s session",
    account_switch: "{thread}'s session was started on another account",
  },
  /** The heading when the server is known: `Use github?`. `{server}` is the name as read (hidden characters shown, cut at 60). */
  titleNamed: { mcp_consent: 'Use {server}?' },
  sentence: {
    trust:
      "{thread}'s session wants to work in this folder. Claude will be able to read, change and run files in it, and in folders inside it.",
    mcp_consent: "{thread}'s session wants to turn on this connected tool for its folder.",
    login: "{thread}'s session needs you to sign in to Claude on the Mac.",
    dev_channels: 'Your agent needs this to talk to the Talos app.',
    bypass:
      "{thread}'s session was started with permission checks off. It will run commands and change files without asking you first. Accept only if you meant that.",
    tool_permission:
      "{thread}'s session asks to use the tool shown. Allow once lets it run this one time. Standing permissions are only given at the Mac.",
    agent_question: '{thread} is asking you to choose. Your answer goes straight to your agent.',
    usage_limit:
      "{thread}'s session can't go on until the limit resets or you switch to another model. Stop and wait ends its current turn. Switch model opens the model list in the session. Nothing here spends money.",
    generic_select: "{thread}'s session is waiting on a menu. Your pick goes straight into the session.",
    account_switch:
      "{thread}'s session was saved under one Claude account and Claude is now signed in as another. Continue keeps the same session and stops asking for this pair of accounts. It never copies the session or signs out.",
  },
  /** The one warning line of a high-risk generic menu card, by the menu's class (apps/bridge/src/generic-menu.ts picks it). */
  menuWarning: {
    grant: 'This gives the agent more access.',
    money: 'This can change what you spend.',
    destructive: 'This can delete or lose work.',
    outward: 'This sends or publishes something.',
    account: 'This changes your account or sign-in.',
    unknown: "Talos doesn't know this menu. Read it before you pick.",
  },
  /** The sentence when the card has no Switch model button (a limit another model does not lift). */
  sentenceUsageLimitWaitOnly:
    "{thread}'s session can't go on until the limit resets. Stop and wait ends its current turn. Nothing here spends money.",
  /** What a usage-limit answer that stopped part way says (the Mac's `UsageStop`): never "nothing pressed", because Escape went. */
  usageStopped: {
    closed: 'Closed the limit menu. Switch model at the Mac.',
    typed: 'Closed the limit menu; /model was typed but not sent. Finish at the Mac or clear it.',
    cleared: 'Closed the limit menu; /model was typed and cleared again. Switch model at the Mac.',
  },
  /** The sentence for a thread session's development-channels question (Main's is `sentence.dev_channels`). */
  sentenceThreadDevChannels:
    "{thread}'s session was started with a development channel, and Claude Code asks before it loads it.",
  /** The lines the development-channels card adds under its sentence: a channel Talos did not add, and a start command the owner has not confirmed. */
  devChannels: {
    alsoLoads: "Also loads {channels}, which Talos didn't add.",
    launchChanged: "Your agent's start command changed since you last confirmed it.",
    launchChangedWhat: 'Changed: {what}.',
    launchUnconfirmed: "Your agent's start command isn't confirmed on this Mac yet.",
  },
  footer: {
    card: DIALOG_FOOTNOTE,
    popup: 'Also on your phone. Answer either one.',
    /** Main's development-channels popup: the phone gets only a notice (no bridge runs while Main waits), so the answer is here. */
    popupMain: 'Your phone is told to come here.',
    /** The same popup when the phone was not told (the owner started Main at the Mac). */
    popupMainHere: 'Answer it here.',
  },
  /**
   * The one line the Mac posts to the default thread, by itself, when Main waits on its development-channels warning. Main's own bridge is
   * Main's child, so none runs then and no card can be posted: this needs no bridge, and the answer is the Mac popup's button.
   */
  phone: { devChannelsWaiting: 'Main is waiting at your Mac: answer the Talos popup there.' },
} as const

/** What the thread waits for, after "This thread is waiting for you" (the same words as worker-notices.ts). */
const DIALOG_ASKS: Record<DialogKindT, string> = {
  trust: 'to say whether to trust a folder',
  mcp_consent: 'to approve a connected app',
  login: 'to sign in',
  dev_channels: 'to confirm a warning at start-up',
  bypass: 'to say whether Claude may work without asking you first',
  tool_permission: 'to say yes or no to something your agent wants to do',
  agent_question: 'to answer a question from Claude',
  usage_limit: 'to choose what to do at the usage limit',
  generic_select: 'to choose from a menu',
  account_switch: 'to answer a question about a change of account',
}

/** What a dialog card binds: the dialog, nothing else. */
export const DialogCardPayload = z
  .strictObject({
    dialog_id: DialogId,
    thread: ThreadId,
    dialog_kind: DialogKind,
    ...DialogFacts,
    launch_changed: LaunchChanged.optional(),
    /** A question's free-text option (its index in `options`): the card draws a text field for it. */
    free_text: FreeText.optional(),
    /** A sign-in card (signin-card.ts): Claude's sign-in link; the card takes a code. */
    signin_url: z.string().max(SIGNIN_URL_MAX).refine(signInUrlAllowed, 'not a Claude sign-in link').optional(),
    /** Several questions at once: the card shows each and takes one answer for all of them. */
    questions: DialogQuestions.optional(),
    expires_at: IsoTs,
  })
  .refine((d) => d.signin_url === undefined || d.dialog_kind === 'login', {
    path: ['signin_url'],
    message: 'only a login card has a sign-in link',
  })
  .refine(questionsFit, {
    path: ['questions'],
    message: 'several questions are one question dialog with nothing of its own',
  })
  .refine(optionsFitKind, {
    path: ['options'],
    message: 'a login dialog has no options; the others have at least one',
  })
  .refine((d) => d.free_text === undefined || (d.dialog_kind === 'agent_question' && d.free_text < d.options.length), {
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
export type DialogCardPayloadT = z.infer<typeof DialogCardPayload>

/**
 * Text from the screen or a repository, made safe to show on one line: every invisible, direction-changing or control
 * character becomes `⟦U+XXXX⟧`, and so do the marker brackets themselves, so no label can print a marker of its own. The app
 * draws the same style (`revealHidden`), so a card reads the same wherever the text was made.
 */
const MARKED = new RegExp(`${INVISIBLE_OR_BIDI.source}|[\u27e6\u27e7]`, 'gu')
export function dialogVisibleText(text: string): string {
  return text.replace(MARKED, (run) =>
    [...run]
      .map((ch) => `\u27e6U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}\u27e7`)
      .join(''),
  )
}

const name = (threadName: string): string => dialogVisibleText(threadName).trim() || 'A thread'

const fill = (text: string, thread: string): string => text.replaceAll('{thread}', () => thread)

const cut60 = (text: string): string => {
  const n = [...text]
  return n.length > 60 ? `${n.slice(0, 60).join('')}\u2026` : n.join('')
}

/**
 * The heading of the card (a card title is at most 120 characters, so a long thread name or server name is cut). An MCP question
 * whose server was read says which: "Use github?".
 */
export function dialogTitle(kind: DialogKindT, threadName: string, subject: string | null = null): string {
  const server =
    kind === 'mcp_consent' && subject !== null && subject.trim() !== '' ? cut60(dialogVisibleText(subject)) : null
  if (server !== null) return DIALOG_WORDING.titleNamed.mcp_consent.replaceAll('{server}', () => server)
  return fill(DIALOG_WORDING.title[kind], cut60(name(threadName)))
}

/** The channels a `dev_channels` dialog's subject names, in the order the screen showed them. */
const devChannelsOf = (subject: string | null): string[] =>
  (subject ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean)

/**
 * The body under the title. Plain text. A `dev_channels` card adds a line naming any channel other than Talos's own, and, when
 * the guard refused because the start command is not the confirmed one, one line saying so (and which pieces differ).
 */
export function dialogBody(
  kind: DialogKindT,
  threadName: string,
  more: {
    subject?: string | null
    launch_changed?: readonly string[] | undefined
    main?: boolean
    options?: readonly string[]
  } = {},
): string {
  // a usage-limit card only talks of switching model when that button is on it
  const sentence =
    kind === 'dev_channels' && more.main === false
      ? DIALOG_WORDING.sentenceThreadDevChannels
      : kind === 'usage_limit' && more.options !== undefined && !more.options.includes('Switch model')
        ? DIALOG_WORDING.sentenceUsageLimitWaitOnly
        : DIALOG_WORDING.sentence[kind]
  const lines = [fill(sentence, name(threadName))]
  if (kind === 'dev_channels') {
    const w = DIALOG_WORDING.devChannels
    const others = devChannelsOf(more.subject ?? null).filter((c) => c !== TALOS_DEV_CHANNEL)
    if (others.length > 0)
      lines.push(w.alsoLoads.replace('{channels}', () => others.map((c) => dialogVisibleText(c)).join(', ')))
    const lc = more.launch_changed
    // the launch-confirmation lines are about Main's own start command only
    if (more.main !== false && lc !== undefined) lines.push(lc.length === 0 ? w.launchUnconfirmed : w.launchChanged)
    if (more.main !== false && lc !== undefined && lc.length > 0)
      lines.push(w.launchChangedWhat.replace('{what}', () => lc.join(', ')))
  }
  return lines.join(' ')
}

/** The card the screen did not match when the Mac went to answer it. */
export function dialogNothingPressedText(threadName: string): string {
  return `${name(threadName)}'s screen showed something different when Talos went to answer, so it left it alone. A new card comes if it still needs you.`
}

/** Where the session waiting on a dialog runs: the Mac app's own Terminals, or a Linux supervisor's tmux (its machine, its attach command). */
export type DialogWhere = { kind: 'mac' } | { kind: 'linux'; machine: string; attach: string }

/**
 * The one thread line when a dialog waits out its day (and is not offered again). It is posted IN the thread, so it says "This thread" and
 * never names the thread; the rest is the supervisor's own wording for the same prompt (SupervisorNotice.swift on the Mac,
 * worker-notices.ts on Linux), so the owner reads one meaning wherever the session runs.
 */
export function dialogFallbackLine(kind: DialogKindT, where: DialogWhere): string {
  const what = `This thread is waiting for you ${DIALOG_ASKS[kind]}.`
  // signed out: Talos signs in itself, in the app (the Mac) or on the computer's own sign-in (Linux); no terminal, no command
  if (kind === 'login')
    return where.kind === 'mac'
      ? `${what} Choose Sign in to Claude in the Talos menu on your Mac.`
      : `${what} Talos started the sign-in on ${where.machine}; its link is in this thread.`
  // the converted questions (a card with buttons): nothing here sends the owner to a terminal. The card is the way to answer; once it has
  // expired nothing is pressed, and the line says so
  if (
    kind === 'mcp_consent' ||
    kind === 'dev_channels' ||
    kind === 'bypass' ||
    kind === 'tool_permission' ||
    kind === 'agent_question' ||
    kind === 'usage_limit' ||
    kind === 'generic_select' ||
    kind === 'account_switch'
  )
    return `${what} Its card expired without an answer, so nothing was pressed.`
  // the folder question, the one that has to be answered on the agent's own screen
  return where.kind === 'mac'
    ? "This thread is waiting for you: should it trust this folder? Answer on your Mac: Settings → This Mac → Setup → Show my agent's screen, then pick this thread."
    : `${what} Attach on ${where.machine} to answer: ${where.attach}`
}

/**
 * A button's words: the screen's own, hidden characters shown, except that Claude Code's "MCP server" is a connected tool here (the Mac popup's
 * `shownLabel` is this rule). What is signed and pressed is the option itself, never these words.
 */
export function dialogShownLabel(kind: DialogKindT, label: string): string {
  const t = dialogVisibleText(label)
  return kind === 'mcp_consent' ? t.replaceAll('MCP server', 'connected tool') : t
}

/**
 * What the answered card says about the choice. A natural past tense where there is one ("Trusted ~/Documents/x"), else the
 * option's own label. Always visible text: a hidden character in the folder or label shows as [U+XXXX].
 */
export function dialogAnswerText(kind: DialogKindT, subject: string | null, label: string): string {
  if (kind === 'trust' && /^yes\b/i.test(label.trim())) return `Trusted ${dialogVisibleText(subject ?? 'this folder')}`
  if (kind === 'bypass')
    return /^yes\b/i.test(label.trim())
      ? 'Accepted: running with permission checks off'
      : 'Exited: the session was stopped'
  if (kind === 'tool_permission') return label === 'Allow once' ? 'Allowed once' : 'Denied'
  if (kind === 'usage_limit')
    return label === 'Switch model'
      ? 'Asked the session to switch model'
      : 'Stopped. Send a message after the limit resets to go on.'
  return dialogShownLabel(kind, label)
}

/** The longest free-text answer: what one row of the pane can show back, so the Mac can confirm the words before it presses Enter. */
export const DIALOG_TEXT_MAX = 120

/**
 * The owner's words for a question's free-text option, as the Mac will type them: one line of 1 to 120 characters with no control, invisible
 * or direction-changing character. Refused, never cleaned up: what is typed into the session is what the owner wrote (the Mac's
 * `PaneSelect.cleanAnswerText` is this rule). Null when it is not that.
 */
export function cleanDialogText(text: string): string | null {
  const t = text.trim()
  const n = [...t].length
  if (n < 1 || n > DIALOG_TEXT_MAX) return null
  // INVISIBLE_OR_BIDI takes every C0 and C1 control (a newline, a tab, an escape) as well as the hidden and direction-changing characters
  if (new RegExp(INVISIBLE_OR_BIDI.source, 'u').test(t)) return null
  return t
}

/** Columns, counted as the Mac counts them (`PaneTabs.textWidth`): everything from U+1100 up as two. */
export const dialogTextWidth = (text: string): number =>
  [...text].reduce((n, ch) => n + ((ch.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1), 0)

/** The two rows Claude Code adds under a tab's own options, by their names on the pane. */
const PANE_ROWS = ['Type something.', 'Chat about this']
const squashed = (text: string): string => text.replace(/[\s\u2502]/gu, '')

/**
 * Why the Mac could not type `text` into a question's free-text row and know it again, or null when it can (the Mac's `PaneTabs.takes`): `row`,
 * it reads as one of the rows already there, spaces aside, or carries a mark the Mac refuses a row for; `wide`, it is longer than the pane's row.
 */
export function dialogTabTextProblem(q: DialogQuestionT, text: string): 'row' | 'wide' | null {
  const rows = [...q.options.filter((_, i) => i !== q.free_text), ...PANE_ROWS]
  if (rows.some((r) => squashed(r) === squashed(text))) return 'row'
  if (text.startsWith('[') || text.endsWith('\u2714') || text.includes('\u2502')) return 'row'
  return dialogTextWidth(text) > (q.text_max ?? DIALOG_TEXT_MAX) ? 'wide' : null
}

export type DialogTabAnswerT = { choice: number; text?: string | undefined }

/**
 * Whether `answers` answers every one of `questions`: one each, in order, a choice that is one of that question's options, and words (one clean line,
 * as `cleanDialogText` keeps it) exactly when the choice is its free-text option.
 */
export function dialogAnswersFit(
  questions: readonly DialogQuestionT[],
  answers: unknown,
): answers is DialogTabAnswerT[] {
  if (!Array.isArray(answers) || answers.length !== questions.length) return false
  return questions.every((q, i) => {
    const a = answers[i] as { choice?: unknown; text?: unknown } | null
    if (typeof a !== 'object' || a === null || Object.keys(a).some((k) => k !== 'choice' && k !== 'text')) return false
    const c = a.choice
    if (!Number.isInteger(c) || (c as number) < 0 || (c as number) >= q.options.length) return false
    if (c !== q.free_text) return a.text === undefined
    return typeof a.text === 'string' && cleanDialogText(a.text) === a.text && dialogTabTextProblem(q, a.text) === null
  })
}

/** The option the owner chose, if the index is one of the card's. */
export function dialogChoiceLabel(
  d: Pick<DialogCardPayloadT, 'dialog_kind' | 'options'>,
  choice: number,
): string | null {
  return d.dialog_kind === 'login' ? null : (d.options[choice] ?? null)
}

/** Room an answer file needs besides the card's binding: the signed frame with four of the longest answers, the signature and the labels. */
const ANSWER_REST_BYTES = 3500

/** Whether an answer file can carry this binding: within the proof's own limit, and, escaped again as the file holds it, within the file's. */
const answerFileHolds = (binding: string): boolean =>
  binding.length <= DIALOG_BINDING_MAX &&
  new TextEncoder().encode(JSON.stringify(binding)).length <= DIALOG_ANSWER_MAX_BYTES - ANSWER_REST_BYTES

/** How a generic menu was judged: its class, and the line the card carries. A null line is a harmless menu, an ordinary card. */
export type GenericMenuWarning = {
  menu: keyof typeof DIALOG_WORDING.menuWarning | 'harmless'
  warning: string | null
}

export type ComposeDialogCardInput = {
  card_id: string
  dialog: WorkerDialogT
  thread_id: string
  thread_name: string
  now: number
  /** The dialog is Main's own (`supervisor.main_dialog`). Only the development-channels words differ; Main's is the default. */
  main?: boolean
  /** A generic menu's judgement. Left out, a generic menu card is high risk with the unknown-menu line. */
  menu?: GenericMenuWarning
}

/**
 * The pending card for a dialog, or null when it cannot be one (already past its time). Pure: the caller writes it to the
 * ledger before sending `card.create`. The card never lives longer than DIALOG_TTL_S from now, whatever the file says.
 */
export function composeDialogCard(input: ComposeDialogCardInput): CardT | null {
  const d = input.dialog
  const expiresMs = Math.min(Date.parse(d.expires_at), input.now + DIALOG_TTL_S * 1000)
  if (!Number.isFinite(expiresMs) || expiresMs <= input.now) return null
  const payload: DialogCardPayloadT = {
    dialog_id: d.id,
    thread: input.thread_id,
    dialog_kind: d.kind,
    subject: d.subject,
    options: d.options,
    ...(d.launch_changed === undefined ? {} : { launch_changed: d.launch_changed }),
    ...(d.free_text === undefined ? {} : { free_text: d.free_text }),
    ...(d.questions === undefined ? {} : { questions: d.questions }),
    expires_at: new Date(expiresMs).toISOString(),
  }
  if (!DialogCardPayload.safeParse(payload).success) return null
  const warning =
    d.kind !== 'generic_select'
      ? null
      : input.menu === undefined
        ? DIALOG_WORDING.menuWarning.unknown
        : input.menu.warning
  const card: CardT = {
    id: input.card_id,
    thread_id: input.thread_id,
    kind: 'dialog',
    title: dialogTitle(d.kind, input.thread_name, d.subject),
    // one line for lists and notifications; nothing from the screen goes in it
    summary: `${name(input.thread_name)}'s session is waiting for you.`,
    destination: [],
    body: dialogBody(d.kind, input.thread_name, {
      subject: d.subject,
      launch_changed: d.launch_changed,
      main: input.main ?? d.kind === 'dev_channels',
      options: d.options,
    }),
    body_format: 'plain',
    fields: [],
    attachments: [],
    primary_label: d.kind === 'login' ? DIALOG_OPEN_LABEL : 'Answer',
    kill_label: '',
    allow_edit: false,
    allow_revise: false,
    // a high-risk card is answered in the app only: the relay and the bridge refuse it from a notification
    risk: warning === null ? 'low' : 'high',
    ...(warning === null ? {} : { warning }),
    origin: 'background',
    payload,
    payload_hash: `sha256:${'0'.repeat(64)}`,
    state: 'pending',
    created_at: new Date(input.now).toISOString(),
    expires_at: payload.expires_at,
  }
  card.payload_hash = payloadHash(bindingFrom(card))
  // several long questions can be more than an answer file carries: no card, rather than one whose answer is always refused
  if (d.questions !== undefined && !answerFileHolds(jcs(bindingFrom(card)))) return null
  return card
}

/** The bound dialog, if the card is a dialog card whose payload fits. */
export function dialogOf(card: Pick<CardT, 'kind' | 'payload'>): DialogCardPayloadT | null {
  if (card.kind !== 'dialog') return null
  const r = DialogCardPayload.safeParse(card.payload)
  return r.success ? r.data : null
}
