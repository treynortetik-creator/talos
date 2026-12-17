// A built-in the mod does not run (or any built-in while the mod is offline), typed into the session's live pane: the
// owner's `session.control {action:'type_command'}` after osig, dedupe and checkSessionControl. The line goes through the
// same writer the phone terminal types with (term/wiring.ts), `/<name> <args>` first and one Enter after. What the pane
// then printed comes back as ONE system row in the thread. Nothing here is a second way to write to a pane.
import {
  isInteractiveBuiltin,
  leadThreadFor,
  MAIN_TMUX_SESSION,
  redact,
  typedCommandLine,
  WAKE_COMMAND_MAX,
} from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { keyRefusal } from '../supervisor/key-guard.ts'
import { inputBox, stripEscapes } from '../supervisor/screen.ts'
import { sessionOfTarget } from '../term/wiring.ts'
import { configSdkIds, readControl, readWake, writeControl } from '../worker/files.ts'
import { askMainCommand } from './sdk-main-command.ts'

/** The pane of a tmux session, as far as typing a command needs it (a real tmux in production, a fake in tests). */
export interface PaneIO {
  /** The session's live pane id, or null when there is no session or its pane is dead. */
  livePane(session: string, expectedPid?: number): Promise<string | null>
  /** The owner's keys: the normal `send-keys -H` after leaving copy mode, as the terminal view's typing does. */
  write(session: string, paneId: string, bytes: Uint8Array): Promise<boolean>
  /** The screen and a little history as rows, or null when tmux did not answer. */
  capture(session: string, paneId: string): Promise<string[] | null>
  /** The visible screen with its colours (`capture-pane -e`): a draft in the input box is told from its dim placeholder by them. */
  captureEscaped(session: string, paneId: string): Promise<string[] | null>
}

export const TYPED_WORDS = {
  notRunning: "The session isn't running; start it first.",
  threadGone: 'That thread is gone or archived, so nothing was typed.',
  busy: 'A turn is running in the session. Send this again when the turn ends.',
  mainEverywhere: 'This thread is answered by Main, so this changes Main everywhere, for every thread it answers.',
  typeFailed: "Couldn't type into the session.",
  tooLong: 'That command is too long to send.',
  signInElsewhere: 'Sign in to a server from its Sign in card or the Tools tab.',
  enterFailed: "Couldn't press Enter in the session, so the command was not run. The line was cleared.",
  commandPending: 'An earlier command for this thread is still waiting to be read. Try again in a moment.',
  inputNotClear: "The session's input isn't clear: open the terminal to check.",
  interactive: "Opened in the session's terminal: finish it there.",
  typed: (line: string) => `Typed ${line} into the session.`,
  ran: (name: string, out: string) => (out ? `/${name} ran in the session: ${out}` : `/${name} ran in the session.`),
}

/** Polls of the pane after the Enter, `POLL_MS` apart: the output is read once two reads in a row agree, or after the last. */
export const SETTLE_POLLS = 24
export const SETTLE_POLL_MS = 250
const LAST_LINES = 8
const MAX_LINE = 200
const MAX_OUT = 800

// ANSI sequences (CSI and OSC) and any other control character
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b./g
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const CTRL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g
const BOX_ONLY = /^[\s─-╿]*$/
const CHROME = /for shortcuts|esc to interrupt|bypass permissions|accept edits|shift\+tab/i
const PROMPT = /^\s*[│|]\s*>/

/** Clip to at most `max` UTF-16 units without cutting a surrogate pair in half. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const hi = text.charCodeAt(max - 1)
  const cut = hi >= 0xd800 && hi <= 0xdbff ? max - 1 : max
  return text.slice(0, cut)
}

/** The rows a command printed: after the last prompt echoing the full input, minus the input box and status lines. */
export function printedRows(rows: readonly string[], line: string): string[] {
  const clean = rows.map((r) => r.replace(ANSI, '').replace(CTRL, '').trimEnd())
  const from = clean.findLastIndex((r) => r.match(/^\s*[>❯]\s*(.*)$/u)?.[1] === line)
  // the typed line is not on the screen: what is there may be older output, so none of it is shown
  if (from < 0) return []
  // the live input box (its draft and footer below it) is the composer, never the command's output
  const box = inputBox(clean)
  const end = box && box[0] - 1 > from ? box[0] - 1 : clean.length
  return clean
    .slice(from + 1, end)
    .filter((r) => r.trim() !== '' && !BOX_ONLY.test(r) && !CHROME.test(r) && !PROMPT.test(r))
    .map((r) => clip(r.trim(), MAX_LINE))
}

export function printedText(rows: readonly string[], line: string): string {
  return clip(redact(printedRows(rows, line).slice(-LAST_LINES).join('\n')), MAX_OUT)
}

/**
 * True when Claude Code's status line, the row just above its input box, says a turn is running ("esc to interrupt").
 * The words in the agent's own output or in the footer under the box say nothing.
 */
export function paneShowsTurn(rows: readonly string[]): boolean {
  const plain = rows.map(stripEscapes)
  const box = inputBox(plain)
  if (!box) return false
  // the box's top rule is the row before its first line; the status line is the row right above it
  const status = plain[box[0] - 2]
  return status !== undefined && /esc to interrupt/i.test(status)
}

/** A thread the bridge does not know, or an archived one: a stale tab's. It never has a pane, and never borrows Main's. */
export function threadGone(ctx: BridgeContext, thread: string): boolean {
  const cfg = ctx.config.config
  if (thread === cfg.default_thread) return false
  const t = cfg.threads.find((x) => x.id === thread)
  return !t || t.archived === true
}

export function sdkLeadFor(ctx: BridgeContext, thread: string): string | undefined {
  const lead = leadThreadFor(ctx.config.config, thread)
  return lead && configSdkIds(ctx.paths.home).has(lead) ? lead : undefined
}

type Plan = { session: string; paneId: string; main: boolean }

/**
 * The session that answers a thread, and only that one: its own lead's (`t-<lead>`) when the thread, or its parent, has a
 * session of its own, else Main's. A lead whose pane is not live is "not running": it never falls back to Main.
 */
export async function findPane(ctx: BridgeContext, io: PaneIO, thread: string): Promise<Plan | null> {
  if (threadGone(ctx, thread)) return null
  const lead = leadThreadFor(ctx.config.config, thread)
  const session = lead === undefined ? MAIN_TMUX_SESSION : sessionOfTarget(ctx, lead)
  if (!session) return null
  const paneId = await io.livePane(session)
  return paneId ? { session, paneId, main: lead === undefined } : null
}

export type TypedOutcome = {
  result: { ok: boolean; code?: 'worker_unavailable' | 'internal' | 'args_invalid'; text: string }
  /** Reads what the pane printed and posts the one row. Run after the result is recorded; never rejects. */
  after?: () => Promise<void>
}

/**
 * Types one built-in into the thread's live pane. Not running: words, nothing typed. A turn running: words, nothing typed
 * (a queue is not simple here: a second tap after the turn is the owner's one more tap, and nothing is ever typed over a
 * turn). Otherwise the line and one Enter go in, the result is "typed", and `after` posts what the pane printed.
 */
export async function typeCommand(
  ctx: BridgeContext,
  f: { thread_id: string; command: string; args?: string },
): Promise<TypedOutcome> {
  const io = ctx.panes
  if (threadGone(ctx, f.thread_id)) return { result: { ok: false, text: TYPED_WORDS.threadGone } }
  // a sign-in carries a login code and needs its card: only the signed sign-in frames start one (mcp-signin-reads.ts), never a typed line
  if (f.command === 'mcp' && /^\s*(signin|signin-done)(\s|$)/.test(f.args ?? ''))
    return { result: { ok: false, code: 'args_invalid', text: TYPED_WORDS.signInElsewhere } }
  // an SDK thread has no pane: the command goes to its runner as a wake, and the runner answers in the thread (sdk-thread/wiring.ts)
  const lead = sdkLeadFor(ctx, f.thread_id)
  if (lead) return sendToSdkThread(ctx, { ...f, thread_id: lead })
  // Main on the SDK has no pane either (supervisor/main-sdk.ts hosts it): Main's own threads, and the threads Main answers, go to its host
  if (ctx.env?.mainSdk && leadThreadFor(ctx.config.config, f.thread_id) === undefined) return sendToSdkMain(ctx, f)
  const plan = io ? await findPane(ctx, io, f.thread_id) : null
  if (!io || !plan) return { result: { ok: false, code: 'worker_unavailable', text: TYPED_WORDS.notRunning } }
  const { session, paneId } = plan
  const escaped = await io.captureEscaped(session, paneId)
  // the mod belongs to Main: its busy flag speaks for Main's pane only
  if ((plan.main && ctx.mod.liveState()?.busy === true) || (escaped && paneShowsTurn(escaped)))
    return { result: { ok: false, code: 'worker_unavailable', text: TYPED_WORDS.busy } }
  // only into Claude Code's own input box, empty, with no prompt or menu open; anything unreadable is a refusal
  if (keyRefusal(escaped, { type: 'box', holds: 'empty' }) !== null)
    return { result: { ok: false, code: 'worker_unavailable', text: TYPED_WORDS.inputNotClear } }
  const before = await io.capture(session, paneId)
  const line = typedCommandLine(f.command, f.args)
  const enc = new TextEncoder()
  // the line, then Enter as its own write: a program reads one chunk as a paste
  if (!(await io.write(session, paneId, enc.encode(line))))
    return { result: { ok: false, code: 'internal', text: TYPED_WORDS.typeFailed } }
  if (!(await io.write(session, paneId, enc.encode('\r')))) {
    await io.write(session, paneId, Uint8Array.of(0x15)) // Ctrl+U: the typed line must not stay in the box
    return { result: { ok: false, code: 'internal', text: TYPED_WORDS.enterFailed } }
  }
  const interactive = isInteractiveBuiltin(f.command, f.args ?? '')
  const post = (text: string, open: boolean) =>
    postSystemNotice(ctx, text, {
      thread: threadRef(ctx, f.thread_id),
      silent: true,
      ...(open ? { actions: [{ kind: 'open_terminal' as const, thread: f.thread_id }] } : {}),
    })
  return {
    result: { ok: true, text: TYPED_WORDS.typed(line) },
    after: async () => {
      try {
        if (interactive) return void (await post(TYPED_WORDS.interactive, true))
        const rows = await settle(ctx, io, plan, before, line)
        await post(TYPED_WORDS.ran(f.command, printedText(rows ?? [], line)), false)
      } catch (e) {
        ctx.log.warn('typed command row not posted', { error: (e as Error).message })
      }
    },
  }
}

/**
 * A command for an SDK thread: written as a `command` wake the SDK runner reads on its next tick, which types it into the session (or
 * answers why not, in the thread). The owner's answer here is the same "typed" line a pane gives; a line too long to carry is refused.
 */
function sendToSdkThread(ctx: BridgeContext, f: { thread_id: string; command: string; args?: string }): TypedOutcome {
  const line = typedCommandLine(f.command, f.args)
  if (line.length > WAKE_COMMAND_MAX) return { result: { ok: false, code: 'args_invalid', text: TYPED_WORDS.tooLong } }
  // one control slot per thread, and a write replaces it: an acknowledged command still unread is never overwritten
  const waiting = readControl(ctx.paths.home, f.thread_id) ?? readWake(ctx.paths.home, f.thread_id)
  if (waiting && waiting.action !== 'pointer')
    return { result: { ok: false, code: 'worker_unavailable', text: TYPED_WORDS.commandPending } }
  try {
    writeControl(
      ctx.paths.home,
      {
        v: 1,
        thread_id: f.thread_id,
        message_ids: [],
        at: new Date(ctx.clock.now()).toISOString(),
        reason: 'control',
        action: 'command',
        text: line,
        by: 'owner',
      },
      (msg, fields) => ctx.log.warn(msg, fields),
    )
  } catch (e) {
    ctx.log.warn('slash command not written', { error: (e as Error).message })
    return { result: { ok: false, code: 'internal', text: TYPED_WORDS.typeFailed } }
  }
  return { result: { ok: true, text: TYPED_WORDS.typed(line) } }
}

/**
 * A command for SDK Main: the host answers it as a thread runner would (slash.ts) and the bridge waits for that answer. The answer is
 * the result (a refusal keeps the owner's text in the box) and is also posted in the thread the command came from.
 */
async function sendToSdkMain(
  ctx: BridgeContext,
  f: { thread_id: string; command: string; args?: string },
): Promise<TypedOutcome> {
  const line = typedCommandLine(f.command, f.args)
  if (line.length > WAKE_COMMAND_MAX) return { result: { ok: false, code: 'args_invalid', text: TYPED_WORDS.tooLong } }
  const asked = await askMainCommand(ctx, line)
  // a thread Main answers has no session of its own: /model and /effort change Main's saved settings for every thread, so the answer says so
  // (only a command with a value sets one: a bare `/model` or `/effort` is the CLI's own read-out and changes nothing, slash.ts)
  const changesMain =
    asked.ok &&
    (f.command === 'model' || f.command === 'effort') &&
    (f.args ?? '').trim() !== '' &&
    f.thread_id !== ctx.config.config.default_thread
  const answer = changesMain ? { ...asked, text: `${asked.text} ${TYPED_WORDS.mainEverywhere}` } : asked
  return {
    result: { ok: answer.ok, ...(answer.ok ? {} : { code: answer.code ?? 'worker_unavailable' }), text: answer.text },
    after: async () => {
      try {
        await postSystemNotice(ctx, answer.text, { thread: threadRef(ctx, f.thread_id), silent: true })
      } catch (e) {
        ctx.log.warn('typed command row not posted', { error: (e as Error).message })
      }
    },
  }
}

/**
 * Reads the pane until two reads in a row agree (and differ from before the Enter), at most SETTLE_POLLS reads. A screen
 * that shows only the echoed command has no result yet: it keeps polling within the same bound.
 */
async function settle(
  ctx: BridgeContext,
  io: PaneIO,
  p: Plan,
  before: string[] | null,
  line: string,
): Promise<string[] | null> {
  let prev: string | null = null
  let rows: string[] | null = null
  for (let i = 0; i < SETTLE_POLLS; i++) {
    await new Promise<void>((r) => ctx.clock.setTimeout(r, SETTLE_POLL_MS))
    rows = await io.capture(p.session, p.paneId)
    const key = rows?.join('\n') ?? null
    if (
      key !== null &&
      key === prev &&
      key !== (before?.join('\n') ?? null) &&
      printedRows(rows ?? [], line).length > 0
    )
      break
    prev = key
  }
  // a screen still identical to the one before the Enter has no fresh output: never show the earlier command's result as this one's
  return rows && rows.join('\n') === (before?.join('\n') ?? null) ? null : rows
}
