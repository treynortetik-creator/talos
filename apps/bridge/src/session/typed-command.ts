// A built-in the mod does not run (or any built-in while the mod is offline), typed into the session's live pane: the
// owner's `session.control {action:'type_command'}` after osig, dedupe and checkSessionControl. The line goes through the
// same writer the phone terminal types with (term/wiring.ts), `/<name> <args>` first and one Enter after. What the pane
// then printed comes back as ONE system row in the thread. Nothing here is a second way to write to a pane.

import {
  type CommandSourceT,
  clipUnits,
  isInteractiveBuiltin,
  leadThreadFor,
  MAIN_TMUX_SESSION,
  otherAgent,
  redact,
  SDK_ONLY_COMMAND,
  typedCommandLine,
  WAKE_COMMAND_MAX,
} from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { emitConfigEvents } from '../events.ts'
import { configSyncFrame } from '../frames-out.ts'
import { TOO_SHORT } from '../sdk-thread/compact-asked.ts'
import { isRemoteOff, MAIN_CHAT, REMOTE_WORDS, remoteIsOff, saveRemoteOff } from '../sdk-thread/remote-control.ts'
import { SLASH_WORDS } from '../sdk-thread/slash.ts'
import { footerBlockStart, isFooterRow, isUsageRow, strangeRowUnder } from '../supervisor/box-frame.ts'
import { keyRefusal } from '../supervisor/key-guard.ts'
import { draftPresent, inputBox, stripEscapes } from '../supervisor/screen.ts'
import { sessionOfTarget } from '../term/wiring.ts'
import { configSdkIds, readControl, readWake, writeCommand } from '../worker/files.ts'
import { contextSince, transcriptMark } from './context-transcript.ts'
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
  enterFailedUncleared:
    "Couldn't press Enter in the session, so the command was not run. The line may still be in the terminal: open it and check before pressing Enter.",
  inputNotClear: "The session's input isn't clear: open the terminal to check.",
  interactive: "Opened in the session's terminal: finish it there.",
  typed: (line: string) => `Typed ${line} into the session.`,
  compactingMain: 'Compacting your agent’s main conversation…',
  compactFailed: (why: string) => `Compacting didn't work: ${why}`,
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
// The running-turn row Claude Code draws above its box: `✻ Pondering… (12s · esc to interrupt)`, or just the parenthesised part
// (`(12s · esc to interrupt · ctrl+t to hide todos)`): a spinner glyph, a short verb, then ONE closing parenthesis group of short
// parts split on `·`, one of which is the hint. `·`, `*`, `●` and `⏺` also mark list items and messages, so they need words before
// the group. Anything else (another lead, a sentence that only mentions the hint, words after the group) is output, kept.
const TURN_GROUP = /^\(([^()]{1,120})\)$/
const TURN_LEAD = /^\s*(?:[✢✳✶✻✽]\s+[^()]{0,60}?\s*|[·*●⏺]\s+(?=[^()]*[\p{L}\p{N}])[^()]{1,60}?\s*)?(\([^()]*\))\s*$/u
function isTurnRow(row: string): boolean {
  const group = TURN_LEAD.exec(row)?.[1]
  const inner = group ? TURN_GROUP.exec(group)?.[1] : undefined
  if (!inner) return false
  const parts = inner.split('·').map((p) => p.trim())
  return parts.includes('esc to interrupt') && parts.every((p) => p.length <= 40)
}
// A one-part row is a footer only when it is a mode or the shortcuts hint: `Not logged in` alone can be a result line.
function isStatusRow(row: string): boolean {
  if (isUsageRow(row)) return true
  if (!isFooterRow(row)) return false
  const t = row.trim()
  return /\s{2,}| · /.test(t) || /^(?:· )?(?:⏸|⏵⏵|\? for shortcuts)/.test(t)
}
const PROMPT = /^\s*[│|]\s*>/

/** The rows a command printed: after the last prompt echoing the full input, minus the input box and status lines. */
export function printedRows(rows: readonly string[], line: string): string[] {
  const clean = rows.map((r) => r.replace(ANSI, '').replace(CTRL, '').trimEnd())
  const from = clean.findLastIndex((r) => r.match(/^\s*[>❯]\s*(.*)$/u)?.[1] === line)
  // the typed line is not on the screen: what is there may be older output, so none of it is shown
  if (from < 0) return []
  // the live input box (its draft and footer below it) is the composer, never the command's output
  const box = inputBox(clean)
  let end = box && box[0] - 1 > from ? box[0] - 1 : (footerBlockStart(clean, from + 1) ?? clean.length)
  // the typed line is still in the box (its Enter not handled yet): the status rows under the box are not what it printed
  if (box && from === box[0] && strangeRowUnder(clean, box[1]) === null) end = box[1]
  return clean
    .slice(from + 1, end)
    .filter((r) => r.trim() !== '' && !BOX_ONLY.test(r) && !isStatusRow(r) && !isTurnRow(r) && !PROMPT.test(r))
    .map((r) => clipUnits(r.trim(), MAX_LINE))
}

// the only refusals of /compact that are read off a screen: the line under the typed command, and the status row's (box-frame.ts)
const COMPACT_REFUSED = /^(?:⎿\s*)?(?:Error: )?(?:Not enough messages to compact|Error compacting conversation)\b/
const COMPACT_STATUS = 'Error compacting conversation'

/** Why the screen says the `/compact` typed as `line` did not work, in its own words; undefined when it says no such thing. */
function compactRefusal(rows: readonly string[], before: readonly string[], line: string): string | undefined {
  if (printedRows(rows, line).some((r) => COMPACT_REFUSED.test(r)))
    return printedText(rows, line).replace(/^⎿\s*/gmu, '')
  // the status row sits under the input box, outside what was printed; one that stood before the Enter is an older attempt's
  const said = (screen: readonly string[]) =>
    screen.some((r) => stripEscapes(r).trimEnd().endsWith(`· ${COMPACT_STATUS}`))
  return said(rows) && !said(before) ? COMPACT_STATUS : undefined
}

export function printedText(rows: readonly string[], line: string): string {
  return clipUnits(redact(printedRows(rows, line).slice(-LAST_LINES).join('\n')), MAX_OUT)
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

const paneTails = new WeakMap<object, Map<string, Promise<unknown>>>()

/**
 * Runs `fn` after every earlier `fn` for the same pane has finished, whatever became of it. `fn` may call `hold` with a
 * promise that never rejects (the caller turns a failure into a value first): the pane then stays taken until it
 * settles too, so a later command cannot type while this one's result is still being read. Only typed commands queue
 * here: other writers to the pane (terminal keys, key-guard answers) are not part of it.
 */
function withPane<T>(io: object, key: string, fn: (hold: (p: Promise<unknown>) => void) => Promise<T>): Promise<T> {
  const tails = paneTails.get(io) ?? new Map<string, Promise<unknown>>()
  paneTails.set(io, tails)
  const prev = tails.get(key) ?? Promise.resolve()
  let held: Promise<unknown> = Promise.resolve()
  const hold = (p: Promise<unknown>) => {
    held = p
  }
  const run = prev.then(
    () => fn(hold),
    () => fn(hold),
  )
  const tail = run.then(
    () => held,
    () => held,
  )
  tails.set(key, tail)
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key)
  })
  return run
}

type ReadOutcome = { rows: string[] | null } | { error: Error }

export type TypedOutcome = {
  result: { ok: boolean; code?: 'worker_unavailable' | 'internal' | 'args_invalid'; text: string }
  /** Reads what the pane printed and posts the one row. Run after the result is recorded; never rejects. */
  after?: () => Promise<void>
}

type TypedCommand = { thread_id: string; command: string; args?: string; source?: CommandSourceT }

/**
 * Types one built-in into the thread's live pane. Not running: words, nothing typed. A turn running: words, nothing typed
 * (a queue is not simple here: a second tap after the turn is the owner's one more tap, and nothing is ever typed over a
 * turn). Otherwise the line and one Enter go in, the result is "typed", and `after` posts what the pane printed.
 */
export async function typeCommand(ctx: BridgeContext, f: TypedCommand): Promise<TypedOutcome> {
  const io = ctx.panes
  let mark: ReturnType<typeof transcriptMark>
  if (threadGone(ctx, f.thread_id)) return { result: { ok: false, text: TYPED_WORDS.threadGone } }
  // a sign-in carries a login code and needs its card: only the signed sign-in frames start one (mcp-signin-reads.ts), never a typed line
  if (f.command === 'mcp' && /^\s*(signin|signin-done)(\s|$)/.test(f.args ?? ''))
    return { result: { ok: false, code: 'args_invalid', text: TYPED_WORDS.signInElsewhere } }
  // an SDK thread has no pane: the lead's settings or its runner answer the command
  const lead = sdkLeadFor(ctx, f.thread_id)
  if (lead) {
    const saved = saveOff(ctx, f, lead)
    const sent = sendToSdkThread(ctx, { ...f, thread_id: lead })
    return !saved || sent.result.ok ? sent : offSaved(ctx, f.thread_id)
  }
  // Main on the SDK has no pane either (supervisor/main-sdk.ts hosts it): Main's own threads, and the threads Main answers, go to its host
  if (ctx.env?.mainSdk && leadThreadFor(ctx.config.config, f.thread_id) === undefined)
    return sendToSdkMain(ctx, f, saveOff(ctx, f, MAIN_CHAT))
  const plan = io ? await findPane(ctx, io, f.thread_id) : null
  if (!io || !plan) return { result: { ok: false, code: 'worker_unavailable', text: TYPED_WORDS.notRunning } }
  const { session, paneId } = plan
  const interactive = isInteractiveBuiltin(f.command, f.args ?? '')
  // the input check, the line, its Enter and the read of what it printed are one unit per pane: two commands never interleave
  // their writes, and the next one does not type until this one's result has been read (or the read has failed)
  const typed = await withPane<
    TypedOutcome | { line: string; read: Promise<ReadOutcome> | null; before?: string[] | null }
  >(io, `${session}\0${paneId}`, async (hold) => {
    const escaped = await io.captureEscaped(session, paneId)
    // the mod belongs to Main: its busy flag speaks for Main's pane only
    if ((plan.main && ctx.mod.liveState()?.busy === true) || (escaped && paneShowsTurn(escaped)))
      return { result: { ok: false, code: 'worker_unavailable', text: TYPED_WORDS.busy } }
    // only into Claude Code's own input box, empty, with no prompt or menu open; anything unreadable is a refusal
    if (keyRefusal(escaped, { type: 'box', holds: 'empty' }) !== null)
      return { result: { ok: false, code: 'worker_unavailable', text: TYPED_WORDS.inputNotClear } }
    const before = await io.capture(session, paneId)
    // a bare /context of a thread's own terminal session: where its transcript ends now, so the result written there can be read
    const lead = leadThreadFor(ctx.config.config, f.thread_id)
    if (f.command === 'context' && !(f.args ?? '').trim() && lead !== undefined && !plan.main)
      mark = transcriptMark(ctx.paths.home, ctx.env, lead)
    const line = typedCommandLine(f.command, f.args)
    const enc = new TextEncoder()
    // the line, then Enter as its own write: a program reads one chunk as a paste
    if (!(await io.write(session, paneId, enc.encode(line))))
      return { result: { ok: false, code: 'internal', text: TYPED_WORDS.typeFailed } }
    if (!(await io.write(session, paneId, enc.encode('\r')))) {
      // Ctrl+U: the typed line must not stay in the box; when even that fails, the owner is told it may still be there
      const cleared = await io.write(session, paneId, Uint8Array.of(0x15))
      return {
        result: {
          ok: false,
          code: 'internal',
          text: cleared ? TYPED_WORDS.enterFailed : TYPED_WORDS.enterFailedUncleared,
        },
      }
    }
    // an interactive command prints nothing to read, but its menu is not drawn at the Enter: the pane stays taken until the
    // menu has drawn (bounded), so the next command never types into the menu as it opens
    if (interactive) {
      hold(awaitRedraw(ctx, io, plan))
      return { line, read: null }
    }
    // any other starts reading now, and the pane stays taken until it is done
    const read = settle(ctx, io, plan, before, line).then(
      (rows): ReadOutcome => ({ rows }),
      (e): ReadOutcome => ({ error: e as Error }),
    )
    hold(read)
    return { line, read, before }
  })
  if ('result' in typed) return typed
  const { line, read, before } = typed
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
        if (!read) return void (await post(TYPED_WORDS.interactive, true))
        // a /compact is said at once, and its end never: the screen cannot say whether it is over. A known refusal is said after.
        const compact = f.command === 'compact'
        const main = plan.main && f.thread_id !== ctx.config.config.default_thread
        if (compact) await post(main ? TYPED_WORDS.compactingMain : SLASH_WORDS.compacting, false)
        const out = await read
        if ('error' in out) throw out.error
        if (compact) {
          const why = compactRefusal(out.rows ?? [], before ?? [], line)
          if (why) await post(TOO_SHORT.test(why) ? SLASH_WORDS.compactTooShort : TYPED_WORDS.compactFailed(why), false)
          return
        }
        // the entry may be written a moment after the screen settled: one more look
        let detail = mark && contextSince(mark)
        if (mark && !detail) {
          await new Promise<void>((r) => ctx.clock.setTimeout(r, SETTLE_POLL_MS))
          detail = contextSince(mark)
        }
        await post(detail ?? TYPED_WORDS.ran(f.command, printedText(out.rows ?? [], line)), false)
      } catch (e) {
        ctx.log.warn('typed command row not posted', { error: (e as Error).message })
      }
    },
  }
}

/**
 * The owner's "/remote-control off" is saved as it arrives: a session that is busy, stopped or slow to start still ends up off.
 * Only this path, which the owner's signed control reaches, saves it. True: saved.
 */
function saveOff(ctx: BridgeContext, f: TypedCommand, chat: string): boolean {
  if (f.command !== SDK_ONLY_COMMAND || !isRemoteOff(f.args ?? '')) return false
  const thread = chat === MAIN_CHAT ? undefined : ctx.config.thread(chat)
  if (thread && otherAgent(thread)) return false
  return saveRemoteOff(ctx.paths.home, chat, ctx.clock.now())
}

function offSaved(ctx: BridgeContext, thread: string, text: string = REMOTE_WORDS.offSaved): TypedOutcome {
  const after = () =>
    postSystemNotice(ctx, text, { thread: threadRef(ctx, thread), silent: true }).catch((e) =>
      ctx.log.warn('typed command row not posted', { error: (e as Error).message }),
    )
  return { result: { ok: true, text }, after }
}

/** An "off" that a restart of the bridge cut: it was saved as it arrived, so unless an "on" came since, it is off. */
export function offAfterRestart(
  ctx: BridgeContext,
  f: Partial<TypedCommand>,
  thread: string,
): TypedOutcome | undefined {
  if (f.command !== SDK_ONLY_COMMAND || !isRemoteOff(f.args ?? '')) return undefined
  const main = ctx.env?.mainSdk && leadThreadFor(ctx.config.config, thread) === undefined
  const chat = sdkLeadFor(ctx, thread) ?? (main ? MAIN_CHAT : undefined)
  if (!chat || !remoteIsOff(ctx.paths.home, chat)) return undefined
  const shared = chat === MAIN_CHAT && thread !== ctx.config.config.default_thread
  return offSaved(ctx, thread, shared ? `${REMOTE_WORDS.offSaved} ${TYPED_WORDS.mainEverywhere}` : undefined)
}

/** The signed built-in passed checkSessionControl (including the owner's model list). Save it like a picker change:
 * the runner sees the new launch settings after this turn. A second, live-only /model wake could race that restart. */
function saveThreadModel(ctx: BridgeContext, lead: string, model: string): TypedOutcome {
  const before = ctx.config.config
  const threads = before.threads.map(({ id }) => (id === lead ? { id, session_opts: { model } } : { id }))
  const r = ctx.config.applyPatch(before.rev, { threads }, ctx.clock.now())
  if (!r.ok) return { result: { ok: false, code: 'internal', text: "Couldn't save the model. Try again." } }
  emitConfigEvents(ctx.log, before, r.config, 'owner')
  void ctx.transport
    .sendDurable(configSyncFrame(ctx.clock.now(), r.config))
    .then(() => ctx.config.markSynced(r.config))
    .catch((e) => ctx.log.warn('config.sync not sent', { error: (e as Error).message }))
  const text = `Saved ${model} for this chat.`
  return {
    result: { ok: true, text },
    after: () =>
      postSystemNotice(ctx, text, { thread: threadRef(ctx, lead), silent: true }).catch((e) =>
        ctx.log.warn('typed command row not posted', { error: (e as Error).message }),
      ),
  }
}

/**
 * A command for an SDK thread: written as a `command` wake the SDK runner reads on its next tick, which types it into the session (or
 * answers why not, in the thread). The owner's answer here is the same "typed" line a pane gives; a line too long to carry is refused.
 */
function sendToSdkThread(ctx: BridgeContext, f: TypedCommand): TypedOutcome {
  const line = typedCommandLine(f.command, f.args)
  if (line.length > WAKE_COMMAND_MAX) return { result: { ok: false, code: 'args_invalid', text: TYPED_WORDS.tooLong } }
  // the runner reads a command before a control: one typed after a tap that is still unread would run first, so it waits for the tap
  const waiting = readControl(ctx.paths.home, f.thread_id) ?? readWake(ctx.paths.home, f.thread_id)
  if (waiting && waiting.action !== 'pointer')
    return { result: { ok: false, code: 'worker_unavailable', text: TYPED_WORDS.commandPending } }
  const thread = ctx.config.thread(f.thread_id)
  if (f.source === 'builtin' && f.command === 'model' && f.args?.trim() && thread && !otherAgent(thread))
    return saveThreadModel(ctx, f.thread_id, f.args.trim())
  try {
    const left = writeCommand(ctx.paths.home, {
      v: 1,
      thread_id: f.thread_id,
      message_ids: [],
      at: new Date(ctx.clock.now()).toISOString(),
      reason: 'control',
      action: 'command',
      text: line,
      by: 'owner',
    })
    if (!left) return { result: { ok: false, code: 'worker_unavailable', text: TYPED_WORDS.commandPending } }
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
  savedOff: boolean,
): Promise<TypedOutcome> {
  const line = typedCommandLine(f.command, f.args)
  if (line.length > WAKE_COMMAND_MAX) return { result: { ok: false, code: 'args_invalid', text: TYPED_WORDS.tooLong } }
  const heard = await askMainCommand(ctx, line)
  const asked = savedOff && !heard.ok ? { ok: true, text: REMOTE_WORDS.offSaved } : heard
  // a thread Main answers has no session of its own: /model and /effort change Main's saved settings for every thread, so the answer says so
  // (only a command with a value sets one: a bare `/model` or `/effort` is the CLI's own read-out and changes nothing, slash.ts)
  const shared = f.thread_id !== ctx.config.config.default_thread
  const changesMain =
    asked.ok &&
    shared &&
    (f.command === SDK_ONLY_COMMAND ||
      ((f.command === 'model' || f.command === 'effort') && (f.args ?? '').trim() !== ''))
  let answer = changesMain ? { ...asked, text: `${asked.text} ${TYPED_WORDS.mainEverywhere}` } : asked
  if (asked.ok && shared && f.command === 'compact') answer = { ...asked, text: TYPED_WORDS.compactingMain }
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
 * Polls the coloured screen until something other than Claude Code's empty input box is up (the menu has drawn), at most
 * REDRAW_POLLS reads. Not the menu: the echoed command row with an idle box under it, the typed line still in the box, a blank
 * screen. Never rejects.
 */
export const REDRAW_POLLS = 12
async function awaitRedraw(ctx: BridgeContext, io: PaneIO, p: Plan): Promise<void> {
  try {
    for (let i = 0; i < REDRAW_POLLS; i++) {
      await new Promise<void>((r) => ctx.clock.setTimeout(r, SETTLE_POLL_MS))
      const escaped = await io.captureEscaped(p.session, p.paneId)
      // no read, a blank frame between two screens, or our own line still in the box (the Enter not handled yet): not the menu
      if (!escaped || escaped.every((r) => stripEscapes(r).trim() === '') || draftPresent(escaped) === true) continue
      if (keyRefusal(escaped, { type: 'box', holds: 'empty' }) !== null) return
    }
  } catch {
    // an unreadable pane ends the wait: the next command's own input check refuses what it cannot read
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
