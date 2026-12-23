// Needs-you prompts (docs/OPTION-C.md "Needs-you prompts"). The desktop supervisor records a known Claude Code dialog of a
// thread session in workers.json; this makes a `kind:'dialog'` card from it, takes the owner's tap (first answer wins, in the
// ledger), writes the answer file the Mac presses from, and closes the card from the Mac's report. The agent is never told:
// this is the bridge's own card, answered by a key press, not by a message.
//
// Nothing in the files here is trusted to say who answered: anything running as the same user can write them. The answer file
// carries the owner's own signature on the tap (`proof`), which the Mac checks before it presses; every other file only changes
// what a card SAYS. They are read like untrusted text: a regular file, no link followed (the folders too), a size cap, strict
// fields, and a time check.
import { lstatSync, mkdirSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  ACCOUNT_SWITCH_FEATURE,
  ASK_TABS_FEATURE,
  buildDialogProof,
  cleanDialogText,
  clipUnits,
  composeDialogCard,
  DIALOG_ALREADY_ANSWERED_TEXT,
  DIALOG_ANSWER_MAX_BYTES,
  DIALOG_CARD_ANSWERED_EVENT,
  DIALOG_CARD_POSTED_EVENT,
  DIALOG_CLOSED_TEXT,
  DIALOG_FILE_MAX_BYTES,
  DIALOG_MISMATCH_TEXT,
  DIALOG_OPEN_LABEL,
  DIALOG_OPENED_TEXT,
  DIALOG_RESULT_WAIT_MS,
  DIALOG_SENT_UNCONFIRMED_TEXT,
  DIALOG_SUBMIT_LABEL,
  DIALOG_TABS_ANSWERED_TEXT,
  DIALOG_TABS_STOPPED_TEXT,
  DIALOG_UNCONFIRMED_TEXT,
  DIALOG_UNVERIFIED_TEXT,
  DIALOG_WORDING,
  DialogAnswer,
  type DialogAnswerT,
  DialogCardFile,
  type DialogCardFileT,
  type DialogKindT,
  DialogResult,
  type DialogResultT,
  type DialogWhere,
  dialogAnswersFit,
  dialogAnswerText,
  dialogFallbackLine,
  dialogFileFresh,
  dialogNothingPressedText,
  dialogOf,
  type ErrorCodeT,
  type Frame,
  GENERIC_SELECT_FEATURE,
  MAIN_DIALOG_CARD_FILE,
  MAIN_DIALOG_RESULT_FILE,
  NEEDS_YOU_FEATURE,
  newId,
  parseDialogFile,
  supervisorFresh,
  TABS_WANTED_FILE,
  TABS_WANTED_REFRESH_MS,
  type TabsWantedFileT,
  verifyDialogAnswer,
  WORKER_FILES,
  type WorkersFileT,
} from '@talos-app/protocol'
import type { LedgerRow } from './cards-ledger.ts'
import { type BridgeContext, postSystemNotice, threadRef } from './context.ts'
import { emitEvent } from './events.ts'
import { cardCreateFrame, cardUpdateFrame } from './frames-out.ts'
import { removeFile, writeFileAtomic } from './fsutil.ts'
import { genericMenuRisk } from './generic-menu.ts'
import { say } from './owner-words.ts'
import { readRegularFile } from './safe-open.ts'
import { SignInCards } from './signin-card.ts'
import { assertFrameFits } from './transport.ts'
import { WorkersReader } from './worker/files.ts'

type Dialog = NonNullable<WorkersFileT['threads'][string]['dialog']>
type Of<T extends Frame['type']> = Extract<Frame, { type: T }>

/** How often files the Mac writes are looked at while a dialog card is open. workers.json changes poke the bridge sooner. */
const WATCH_MS = 1000
/** Records of finished dialogs are kept this long, so a dialog id seen again is never carded twice. */
const KEEP_MS = 2 * 24 * 3600_000
const NOT_HANDED_OVER = () =>
  say({
    mac: "Couldn't hand your answer to the Mac. Nothing was pressed.",
    linux: "Couldn't hand your answer to your computer. Nothing was pressed.",
  })
/** Who pressed the dialog's key, as the card says it. */
const PRESSED_BY = () => say({ mac: 'this Mac', linux: 'this computer' })
const KEY = 'dlg:'
/**
 * After a card runs out, how long the bridge waits for the Mac to offer the same question again (a new dialog id) before it says the
 * question is waiting at the Mac. The Mac looks every second or so; this is slack for a busy one.
 */
export const REOFFER_GRACE_MS = 30_000
/** A replacement card owed for a card that ended without an answer is only made within this long of it ending (a Mac that is away for longer gets a new id anyway). */
const REDO_WINDOW_MS = 10 * 60_000

type Phase = 'waiting' | 'answering' | 'done' | 'closed' | 'expired'
type Rec = {
  card_id: string
  thread: string
  kind: DialogKindT
  phase: Phase
  /** When the record last changed (ms). */
  at: number
  control_id?: string
  /** What the answer chose: the option index (null: the login card's one button) and its label as the owner saw it. */
  choice?: number | null
  label?: string
  /** When the answer was recorded (ms). The Mac has DIALOG_RESULT_WAIT_MS from here. */
  answered_at?: number
  /** The owner pressed an option on the Mac popup (the Mac says so in a result); display only, applied once the dialog is gone. */
  mac?: { choice: number | null; label: string | null; at?: string }
  /** The thread line for an expired dialog was posted (or tried: at most once). */
  line?: true
  /** The dialog is Main's own (`supervisor.main_dialog`), answered through Main's answer file; any other is the thread session's. */
  main?: true
  /** The card ended WITHOUT an answer taking effect (no report from the Mac, nothing pressed, an answer that could not be handed over, or a tap
   * too old for the card) before its time was up: if this very dialog id is still on the pane, ONE replacement card is owed (`remint`). */
  redo?: true
  /** This card is that one replacement: there is never a second. */
  again?: true
  /** The dialog was gone or replaced by the time its expiry line was due: no line is owed for it. */
  noLine?: true
}

export type DialogPrecheck =
  | { handled: false }
  | { handled: true; ok: false; code: ErrorCodeT; reason: string }
  | { handled: true; ok: true; choice: number | null; by: string }

/** Main's answer has a file of its own: a worker on the default thread uses `dialog-answer.json` in the same folder. */
/**
 * Where a thread's session waits: the bridge runs on the machine its supervisor does, so a Mac is the Mac app's Terminals and
 * anything else is the Linux supervisor's tmux (the same machine name and attach command its own lines give).
 */
const dialogWhere = (thread: string): DialogWhere =>
  process.platform === 'darwin'
    ? { kind: 'mac' }
    : { kind: 'linux', machine: hostname(), attach: `talos-app supervise attach ${thread}` }

/** Main's own dialog has an answer file of its own; a thread session's development-channels question (or any other) uses the thread's. */
const answerFile = (main: boolean | undefined): string =>
  main ? WORKER_FILES.mainDialogAnswer : WORKER_FILES.dialogAnswer

/** The dialogs Main publishes as `supervisor.main_dialog`: its development-channels warning, and a tool permission, question or usage-limit menu on its pane. */
const MAIN_DIALOG_KINDS: ReadonlySet<DialogKindT> = new Set([
  'dev_channels',
  'tool_permission',
  'agent_question',
  'usage_limit',
  'generic_select',
])

export class DialogCards {
  private relayOk = false
  /** The relay also takes a card of several questions. */
  private relayTabs = false
  /** The relay also takes a generic menu card. */
  private relayGeneric = false
  private relayAccountSwitch = false
  /** thread -> when its `tabs-wanted.json` was last written by this process; a thread with no entry has none of ours. */
  private readonly tabsWanted = new Map<string, number>()
  private stopped = false
  private timer: unknown
  private readonly reader: WorkersReader
  /** A login dialog with a sign-in link: its card takes a code, and its files are its own (signin-card.ts). */
  private readonly signIn: SignInCards

  constructor(private readonly ctx: BridgeContext) {
    this.reader = new WorkersReader(ctx.paths.home)
    this.signIn = new SignInCards(ctx, (id) => this.deviceLabel(id))
  }

  /** Called with every `ready`: a relay that does not list needs-you/1 would refuse the card kind, so none is made. */
  setRelayFeatures(features: readonly string[]): void {
    this.relayOk = features.includes(NEEDS_YOU_FEATURE)
    this.signIn.setRelayFeatures(features)
    this.relayTabs = features.includes(ASK_TABS_FEATURE)
    this.relayGeneric = features.includes(GENERIC_SELECT_FEATURE)
    this.relayAccountSwitch = features.includes(ACCOUNT_SWITCH_FEATURE)
    this.publishTabsWanted()
  }

  /** The relay socket closed (signin-card.ts). */
  relayGone(): void {
    this.signIn.relayGone()
  }

  stop(): void {
    this.stopped = true
    this.signIn.stop()
    if (this.timer !== undefined) this.ctx.clock.clearTimeout(this.timer)
    this.timer = undefined
    for (const thread of this.tabsWanted.keys()) this.removeOwn(thread, TABS_WANTED_FILE)
    this.tabsWanted.clear()
  }

  // ---- whether a card of several questions is wanted -----------------------------------------------------------

  /**
   * Tells the Mac, per thread, whether it may read an ask's other tabs (`TABS_WANTED_FILE`). Looked at on every tick, at every `ready`, by the
   * hook's question cards the moment they take an ask (so the Mac stops before that ask's screen closes under its arrows), and when a remote
   * terminal view that can type is being opened.
   */
  publishTabsWanted(file: WorkersFileT | null = this.reader.read()): void {
    const { ctx } = this
    if (ctx.mode !== 'live' || this.stopped) return
    const now = ctx.clock.now()
    const able = this.relayOk && this.relayTabs && file !== null && supervisorFresh(file, now)
    const threads = new Set([...Object.keys(file?.threads ?? {}), ctx.config.config.default_thread])
    for (const thread of new Set([...threads, ...this.tabsWanted.keys()])) {
      // someone who can type from a phone or a browser counts as a person at the pane (`main` is the default thread's pane)
      const typing =
        ctx.term?.typingInto(thread) || (thread === ctx.config.config.default_thread && ctx.term?.typingInto('main'))
      const wanted =
        able && threads.has(thread) && !!ctx.config.thread(thread) && !ctx.questions?.pendingFor(thread) && !typing
      if (!wanted) {
        this.removeOwn(thread, TABS_WANTED_FILE) // one left by an earlier run too
        this.tabsWanted.delete(thread)
        continue
      }
      const at = this.tabsWanted.get(thread)
      if (at !== undefined && now - at < TABS_WANTED_REFRESH_MS) continue
      const body: TabsWantedFileT = { v: 1, thread_id: thread, at: new Date(now).toISOString() }
      try {
        this.writeFile(thread, TABS_WANTED_FILE, body)
        this.tabsWanted.set(thread, now)
      } catch (e) {
        ctx.log.warn('tabs wanted file not written', { thread, error: (e as Error).message })
      }
    }
  }

  // ---- records -------------------------------------------------------------------------------------------------

  private rec(dialogId: string): Rec | undefined {
    const raw = this.ctx.store.kvGet(KEY + dialogId)
    if (!raw) return undefined
    try {
      return JSON.parse(raw) as Rec
    } catch {
      return undefined
    }
  }
  private save(dialogId: string, rec: Rec): void {
    rec.at = this.ctx.clock.now()
    this.ctx.store.kvSet(KEY + dialogId, JSON.stringify(rec))
  }
  private all(): Array<[string, Rec]> {
    const out: Array<[string, Rec]> = []
    for (const key of this.ctx.store.kvKeys(KEY)) {
      const rec = this.rec(key.slice(KEY.length))
      if (rec) out.push([key.slice(KEY.length), rec])
    }
    return out
  }
  private byCard(cardId: string): [string, Rec] | undefined {
    return this.all().find(([, r]) => r.card_id === cardId)
  }

  // ---- files ---------------------------------------------------------------------------------------------------

  private path(thread: string, name: string): string {
    return join(this.ctx.paths.home, 'workers', thread, name)
  }
  /**
   * The folder `workers/<thread>` with no link in it. `workers` and the thread folder are looked at with lstat: a link there
   * (made by anything running as this user) would send a read or a write somewhere else, so it is refused. `create` makes the
   * folders that are missing (0700); an existing folder is never chmod-ed.
   */
  private folder(thread: string, create: boolean): boolean {
    const home = this.ctx.paths.home
    for (const dir of [join(home, 'workers'), join(home, 'workers', thread)]) {
      let st: ReturnType<typeof lstatSync> | undefined
      try {
        st = lstatSync(dir)
      } catch {
        st = undefined
      }
      if (!st) {
        if (!create) return false
        mkdirSync(dir, { mode: 0o700 })
      } else if (st.isSymbolicLink() || !st.isDirectory()) return false
    }
    return true
  }
  private readFile<T>(
    thread: string,
    name: string,
    schema: Parameters<typeof parseDialogFile>[0],
    max: number,
  ): T | null {
    if (!this.folder(thread, false)) return null
    const path = this.path(thread, name)
    try {
      if (!lstatSync(path).isFile()) return null // a link, a pipe or a folder is not a file of ours
    } catch {
      return null
    }
    const buf = readRegularFile(path, max)
    return buf ? (parseDialogFile(schema, buf.toString('utf8')) as T | null) : null
  }
  private writeFile(thread: string, name: string, body: unknown): void {
    if (!this.folder(thread, true)) throw new Error(`workers/${thread} is a link or not a folder`)
    writeFileAtomic(this.path(thread, name), `${JSON.stringify(body)}\n`, 0o600)
  }
  private removeOwn(thread: string, name: string): void {
    if (this.folder(thread, false)) removeFile(this.path(thread, name))
  }
  /** The card file the Mac reads (Main's also in the shared one for an older Mac). Best effort: a failed write is logged, the card itself stands. */
  private writeCardFile(
    thread: string,
    dialogId: string,
    cardId: string,
    patch: Partial<DialogCardFileT> = {},
    main?: boolean,
  ): void {
    try {
      const body: DialogCardFileT = DialogCardFile.parse({
        v: 1,
        dialog_id: dialogId,
        card_id: cardId,
        thread_id: thread,
        status: 'waiting',
        at: new Date(this.ctx.clock.now()).toISOString(),
        ...patch,
      })
      if (!main) {
        this.writeFile(thread, WORKER_FILES.dialogCard, body)
        return
      }
      this.writeFile(thread, MAIN_DIALOG_CARD_FILE, body)
      // A Mac that predates the split reads Main's card state in the shared file (it decides from it whether to post its own
      // line), so Main's card goes there too, unless the shared file holds a worker's card that still waits.
      const there = this.readFile<DialogCardFileT>(
        thread,
        WORKER_FILES.dialogCard,
        DialogCardFile,
        DIALOG_FILE_MAX_BYTES,
      )
      if (!(there && there.dialog_id !== dialogId && there.status === 'waiting'))
        this.writeFile(thread, WORKER_FILES.dialogCard, body)
    } catch (e) {
      this.ctx.log.warn('dialog card file not written', { thread, error: (e as Error).message })
    }
  }
  /**
   * The Mac's result for this dialog. Main's own is `main-dialog-result.json`; until the Mac app writes that name it still
   * writes the shared `dialog-result.json`, so Main also looks there. A file naming another dialog is never taken (it may be
   * a worker's on the same default thread), so it is neither returned nor removed.
   */
  private readResult(
    thread: string,
    dialogId: string,
    main: boolean | undefined,
  ): { r: DialogResultT; name: string } | null {
    for (const name of main ? [MAIN_DIALOG_RESULT_FILE, WORKER_FILES.dialogResult] : [WORKER_FILES.dialogResult]) {
      const r = this.readFile<DialogResultT>(thread, name, DialogResult, DIALOG_FILE_MAX_BYTES)
      if (r && r.dialog_id === dialogId) return { r, name }
    }
    return null
  }

  // ---- the diff ------------------------------------------------------------------------------------------------

  /** Called from the bridge's poll (and by a timer while a dialog card is open). */
  tick(): void {
    const { ctx } = this
    if (ctx.mode !== 'live' || this.stopped) return
    const now = ctx.clock.now()
    const file = this.reader.read()
    const fresh = supervisorFresh(file, now)
    this.publishTabsWanted(file)
    const records = this.all()
    for (const [id, rec] of records) {
      if (rec.phase === 'waiting') this.progressWaiting(id, rec, file, fresh)
      else if (rec.phase === 'answering') this.progressAnswering(id, rec, now)
      else if (rec.redo && now - rec.at <= REDO_WINDOW_MS) this.remint(id, file, fresh)
      else if (rec.phase === 'expired' && !rec.line && !rec.noLine) {
        if (now - rec.at >= REOFFER_GRACE_MS) void this.expiryLine(id)
      } else if (now - rec.at > KEEP_MS) ctx.store.kvDelete(KEY + id)
    }
    if (fresh && file && this.relayOk) this.mintNew(file)
    const signingIn = this.signIn.tick()
    this.watch(
      signingIn ||
        records.some(
          ([, r]) =>
            r.phase === 'waiting' ||
            r.phase === 'answering' ||
            (r.phase === 'expired' && !r.line && !r.noLine && !r.redo),
        ),
    )
  }

  private watch(wanted: boolean): void {
    if (!wanted || this.stopped || this.timer !== undefined) return
    this.timer = this.ctx.clock.setTimeout(() => {
      this.timer = undefined
      this.tick()
    }, WATCH_MS)
  }

  private progressWaiting(id: string, rec: Rec, file: WorkersFileT | null, fresh: boolean): void {
    // The ledger moved on without this record: the answer was taken and the bridge stopped before it was recorded as handed
    // over, so nothing was written for the Mac and nothing will be. (A card that expired is settled by onCardExpired, which runs
    // in the same turn.)
    const row = this.ctx.ledger.get(rec.card_id)
    if (row && row.state !== 'pending') {
      if (row.state === 'resolved') this.fail(row, NOT_HANDED_OVER())
      this.save(id, { ...rec, phase: row.state === 'resolved' ? 'done' : 'closed' })
      return
    }
    this.takeMacResult(id, rec)
    // only a fresh file can say the dialog is gone: a torn or old one proves nothing
    if (!fresh || !file) return
    if (this.liveDialog(file, rec.thread, id)) return
    const now = this.rec(id)
    if (now?.phase !== 'waiting') return
    if (now.mac) this.finishByMac(id, now)
    else this.close(id, now)
  }

  /**
   * A dialog on a thread's pane in this workers.json, by id: the worker's own, or, on the default thread, Main's (`supervisor.main_dialog`:
   * Main has no entry of its own, and its card goes to the default thread). Looked up side by side, so a worker's dialog on the default
   * thread never hides Main's. Main publishes only `dev_channels`, `tool_permission`, `agent_question`, `usage_limit` and `generic_select` (the source decides which answer file a
   * tap goes to, never the kind: a thread session can ask the same question).
   */
  private liveDialog(file: WorkersFileT | null, thread: string, id: string): Dialog | undefined {
    return this.liveSource(file, thread, id)?.dialog
  }

  private liveSource(
    file: WorkersFileT | null,
    thread: string,
    id: string,
  ): { dialog: Dialog; main: boolean } | undefined {
    const own = file?.threads[thread]?.dialog
    if (own?.id === id) return { dialog: own, main: false }
    const main = file?.supervisor.main_dialog
    if (main?.id === id && MAIN_DIALOG_KINDS.has(main.kind) && thread === this.ctx.config.config.default_thread)
      return { dialog: main, main: true }
    return undefined
  }

  private mintNew(file: WorkersFileT): void {
    const found: Array<[string, Dialog, boolean]> = []
    for (const [thread, entry] of Object.entries(file.threads))
      if (entry.dialog) found.push([thread, entry.dialog, false])
    const main = file.supervisor.main_dialog
    if (main && MAIN_DIALOG_KINDS.has(main.kind)) found.push([this.ctx.config.config.default_thread, main, true])
    for (const [thread, d, isMain] of found) {
      if (this.rec(d.id) || !this.ctx.config.thread(thread)) continue
      // without the relay's word for it no card is made and no card file written, so the Mac posts its own line
      if (!this.relayTakes(d)) continue
      // an open AskUserQuestion is already mirrored by the hook's question cards (permission/question.ts): no second card for it
      if (d.kind === 'agent_question' && this.ctx.questions?.pendingFor(thread)) continue
      this.mint(thread, d, isMain, false).catch((e) =>
        this.ctx.log.warn('dialog card not made', { thread, error: (e as Error).message }),
      )
    }
  }

  /** Whether the relay takes a card of this dialog: the later card shapes each have a feature of their own. */
  private relayTakes(d: Dialog): boolean {
    if (d.questions !== undefined && !this.relayTabs) return false
    if (d.kind === 'account_switch') return this.relayAccountSwitch
    return d.kind !== 'generic_select' || this.relayGeneric
  }

  /**
   * A card ended without an answer taking effect, but its question may still be on the pane under the same id with time left (an offer that
   * nobody ends: the Mac was away, or an older Mac that never ends one). ONE replacement card is made for that same dialog id: an answer is still
   * only taken for the id on the pane now, the old card is over, so two are never live. Nothing is made for a dialog that is gone, one on its
   * last seconds (the Mac offers it again under a new id and the poll makes that card), a stale file, or a relay without the card kind.
   */
  private remint(id: string, file: WorkersFileT | null, fresh: boolean): void {
    if (!fresh || !file || !this.relayOk) return
    const owed = this.rec(id)
    if (!owed?.redo || owed.again) return
    const { redo: _owed, ...rest } = owed
    const src = this.liveSource(file, owed.thread, id)
    if (
      !src ||
      !this.relayTakes(src.dialog) ||
      Date.parse(src.dialog.expires_at) - this.ctx.clock.now() <= REOFFER_GRACE_MS ||
      !this.ctx.config.thread(owed.thread)
    ) {
      this.save(id, rest)
      return
    }
    this.save(id, rest) // the debt is paid before the card is made: a second look finds nothing owed
    this.mint(owed.thread, src.dialog, src.main, true).catch((e) =>
      this.ctx.log.warn('replacement dialog card not made', { thread: owed.thread, error: (e as Error).message }),
    )
  }

  private async mint(thread: string, d: Dialog, isMain: boolean, again: boolean): Promise<void> {
    const { ctx } = this
    const now = ctx.clock.now()
    const card = composeDialogCard({
      card_id: newId('c'),
      dialog: d,
      thread_id: thread,
      // Main has no thread of its own: its card is in the default thread, and speaks of Main
      thread_name: isMain ? 'Main' : threadRef(ctx, thread).name,
      now,
      main: isMain,
      ...(d.kind === 'generic_select' && d.subject !== null ? { menu: genericMenuRisk(d.subject, d.options) } : {}),
    })
    if (!card) return
    assertFrameFits(cardCreateFrame(now, card))
    // the record first: a second look at the same file while this one is being sent finds it and makes nothing
    this.save(d.id, {
      card_id: card.id,
      thread,
      kind: d.kind,
      phase: 'waiting',
      at: now,
      ...(isMain ? { main: true as const } : {}),
      ...(again ? { again: true as const } : {}),
    })
    ctx.ledger.create(card, 'bridge')
    try {
      await ctx.transport.sendDurable(cardCreateFrame(now, card))
    } catch (e) {
      ctx.ledger.expire(card.id)
      this.save(d.id, {
        card_id: card.id,
        thread,
        kind: d.kind,
        phase: 'closed',
        at: now,
        ...(isMain ? { main: true as const } : {}),
        ...(again ? { again: true as const } : {}),
      })
      throw e
    }
    ctx.expiry?.sync()
    // Only while the card still waits: the dialog may have gone, been answered or expired while the create was in flight, and
    // the file already says so. Writing "waiting" over that would show the Mac a card that is gone.
    if (this.rec(d.id)?.phase === 'waiting' && ctx.ledger.get(card.id)?.state === 'pending')
      this.writeCardFile(thread, d.id, card.id, {}, isMain)
    emitEvent(ctx.log, DIALOG_CARD_POSTED_EVENT, { dialog_kind: d.kind, thread_id: thread, card_id: card.id })
    this.watch(true)
  }

  /** The dialog is gone (answered in Terminal, or the session ended) and nobody answered: the card says so. */
  private close(id: string, rec: Rec): void {
    const { ctx } = this
    const row = ctx.ledger.get(rec.card_id)
    if (row?.state === 'pending' && ctx.ledger.supersede(rec.card_id)) {
      ctx.expiry?.cancel(rec.card_id)
      const at = new Date(ctx.clock.now()).toISOString()
      this.send(
        cardUpdateFrame(ctx.clock.now(), {
          card_id: rec.card_id,
          state: 'superseded',
          result: { ok: true, text: DIALOG_CLOSED_TEXT, at, ran: false },
          reason: 'dialog_gone',
        }),
      )
    }
    this.save(id, { ...rec, phase: 'closed' })
    this.writeCardFile(rec.thread, id, rec.card_id, { status: 'closed' }, rec.main)
  }

  private send(frame: Of<'card.update'>): void {
    this.ctx.transport
      .sendDurable(frame)
      .catch((e) => this.ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }

  // ---- the owner's tap -----------------------------------------------------------------------------------------

  /**
   * Before the ledger sees a `card.resolve` for a dialog card: a choice that is not one of the card's buttons, a Kill, a Revise,
   * or a dialog that a fresh workers.json shows is no longer the one on the pane is refused WITHOUT touching the ledger. A file
   * that is missing, torn or old proves nothing, so it never refuses a tap (the Mac makes its own check). A card that is no
   * longer pending is left to the ledger, which answers card_not_pending (first answer wins) or card_expired.
   */
  precheck(
    f: {
      card_id: string
      action: 'primary' | 'kill' | 'revise'
      choice?: number | undefined
      text?: string | undefined
      answers?: unknown
      edited?: unknown
    },
    deviceId: string,
  ): DialogPrecheck {
    const signIn = this.signIn.precheck(f, deviceId)
    if (signIn.handled) return signIn
    const row = this.ctx.ledger.get(f.card_id)
    if (row?.binding.kind !== 'dialog') return { handled: false }
    const by = this.deviceLabel(deviceId)
    if (row.state !== 'pending') return { handled: true, ok: true, choice: f.choice ?? null, by }
    const bad = (reason: string): DialogPrecheck => ({ handled: true, ok: false, code: 'bad_frame', reason })
    const d = dialogOf(row.binding)
    if (!d) return bad('This card cannot be answered.')
    if (f.action !== 'primary' || f.edited !== undefined) return bad('This card is answered with a button.')
    if (d.questions !== undefined) {
      if (f.choice !== undefined || f.text !== undefined || !dialogAnswersFit(d.questions, f.answers))
        return bad('Answer every question on this card.')
    } else if (f.answers !== undefined) return bad('This card has one question.')
    else if (
      d.dialog_kind === 'login' ? f.choice !== undefined : f.choice === undefined || f.choice >= d.options.length
    )
      return bad('That is not one of the buttons on this card.')
    // a question's free-text option takes the owner's words, and no other option takes any (the Mac types exactly what was signed)
    if (f.choice !== undefined && f.choice === d.free_text) {
      if (f.text === undefined || cleanDialogText(f.text) !== f.text) return bad('Type your answer in the box.')
    } else if (f.text !== undefined) return bad('That button takes no text.')
    const found = this.rec(d.dialog_id)
    const file = this.reader.read()
    const gone =
      file !== null && supervisorFresh(file, this.ctx.clock.now()) && !this.liveDialog(file, d.thread, d.dialog_id)
    if (found?.phase !== 'waiting' || gone) {
      if (found?.phase === 'waiting') this.close(d.dialog_id, found)
      return {
        handled: true,
        ok: false,
        code: 'card_not_pending',
        reason: "The session isn't waiting on this any more.",
      }
    }
    return { handled: true, ok: true, choice: f.choice ?? null, by }
  }

  /** The device that tapped, by the name it was paired under. */
  deviceLabel(deviceId: string): string {
    const name = this.ctx.devices.get(deviceId)?.name
    return clipUnits(name?.trim() || 'a paired device', 60)
  }

  /**
   * The ledger accepted the answer (this one won). Hands it to the Mac with the owner's own signed tap as its proof. `raw` is
   * the frame exactly as it arrived (`it.raw`): the signature covers those bytes, not a parsed copy. The record says
   * "answering" BEFORE the file is written, so a stop in between can never be told as "nothing was pressed" while the Mac presses.
   */
  async onResolved(row: LedgerRow, choice: number | null, raw: Record<string, unknown>): Promise<void> {
    if (await this.signIn.onResolved(row, raw)) return this.watch(true)
    const { ctx } = this
    const d = dialogOf(row.binding)
    const found = d ? this.rec(d.dialog_id) : undefined
    if (!d || !found) {
      this.fail(row, NOT_HANDED_OVER())
      return
    }
    const proof = buildDialogProof(raw, row.binding)
    const tabs = d.questions !== undefined
    const label = tabs ? DIALOG_SUBMIT_LABEL : choice === null ? DIALOG_OPEN_LABEL : (d.options[choice] ?? '')
    // several questions: the Mac reports the review tab's own first row once it has submitted them all
    const reported = tabs ? 0 : choice
    const nowMs = ctx.clock.now()
    const controlId = newId('c').replace(/^c_/, 'dc_')
    this.save(d.dialog_id, {
      ...found,
      phase: 'answering',
      control_id: controlId,
      choice: reported,
      label,
      answered_at: nowMs,
    })
    const answer: DialogAnswerT | undefined = proof
      ? {
          v: 2,
          dialog_id: d.dialog_id,
          ...(tabs ? { action: 'answers' as const } : choice === null ? { action: 'open' as const } : { choice }),
          label,
          by: row.resolution?.by ?? this.deviceLabel(proof.device_id),
          at: new Date(nowMs).toISOString(),
          control_id: controlId,
          proof,
        }
      : undefined
    try {
      const checked = DialogAnswer.parse(answer)
      if (Buffer.byteLength(JSON.stringify(checked)) > DIALOG_ANSWER_MAX_BYTES) throw new Error('answer too large')
      // the check the Mac will make, made here first: an answer that would not pass is not handed over
      const file = this.reader.read()
      const live = this.liveDialog(file, d.thread, d.dialog_id)
      const verdict = await verifyDialogAnswer(checked, {
        pinnedKey: (id) => ctx.devices.pinnedKey(id),
        nowMs: ctx.clock.now(),
        thread: d.thread,
        pane: live
          ? {
              dialog_id: live.id,
              dialog_kind: live.kind,
              subject: live.subject,
              options: live.options,
              launch_changed: live.launch_changed,
              free_text: live.free_text,
              questions: live.questions,
            }
          : {
              dialog_id: d.dialog_id,
              dialog_kind: d.dialog_kind,
              subject: d.subject,
              options: d.options,
              launch_changed: d.launch_changed,
              free_text: d.free_text,
              questions: d.questions,
            },
      })
      if (!verdict.ok) throw new Error(`proof check: ${verdict.why}`)
      this.writeFile(d.thread, answerFile(found.main), checked)
    } catch (e) {
      ctx.log.warn('dialog answer not written', { thread: d.thread, error: (e as Error).message })
      const was = this.rec(d.dialog_id) ?? found
      this.save(d.dialog_id, { ...was, phase: 'done', ...(was.again ? {} : { redo: true as const }) })
      this.fail(row, NOT_HANDED_OVER())
      return
    }
    this.writeCardFile(d.thread, d.dialog_id, row.id, { status: 'answered', by: answer?.by, label }, found.main)
    emitEvent(ctx.log, DIALOG_CARD_ANSWERED_EVENT, {
      dialog_kind: d.dialog_kind,
      thread_id: d.thread,
      card_id: row.id,
      choice,
    })
    this.watch(true)
  }

  /** The answer could not be handed to the Mac: the card ends failed, with nothing run. */
  private fail(row: LedgerRow, text: string): void {
    const { ctx } = this
    if (!ctx.ledger.finish(row.id, false)) return
    this.send(
      cardUpdateFrame(ctx.clock.now(), {
        card_id: row.id,
        state: 'failed',
        result: { ok: false, text, at: new Date(ctx.clock.now()).toISOString(), ran: false },
      }),
    )
  }

  // ---- what the Mac reports ------------------------------------------------------------------------------------

  /**
   * A result with `source: 'mac'`: the owner pressed an option on the Mac popup. Only what the card says changes, and only
   * once a fresh workers.json shows the dialog gone (`finishByMac`). Label and index must be one of the card's own buttons.
   */
  private takeMacResult(id: string, rec: Rec): void {
    const got = this.readResult(rec.thread, id, rec.main)
    if (!got || got.r.source !== 'mac') return
    const r = got.r
    this.removeOwn(rec.thread, got.name)
    const row = this.ctx.ledger.get(rec.card_id)
    const d = row ? dialogOf(row.binding) : null
    if (!d || !dialogFileFresh(r.at, this.ctx.clock.now())) return
    const mac =
      r.outcome === 'opened' && d.dialog_kind === 'login'
        ? { choice: null, label: null }
        : r.outcome === 'pressed' && r.choice !== undefined && d.options[r.choice] === r.label
          ? { choice: r.choice, label: r.label ?? null }
          : undefined
    if (mac) this.save(id, { ...rec, mac: { ...mac, at: r.at } })
  }

  /** The owner answered on the Mac popup and the dialog is gone: the card reads "Answered on this Mac" (display only). */
  private finishByMac(id: string, rec: Rec): void {
    const { ctx } = this
    const row = ctx.ledger.get(rec.card_id)
    const d = row ? dialogOf(row.binding) : null
    if (!row || !d || !rec.mac) return
    // Dated at the press: the agent may have gone on since, and the relay tells a newer `needs_you` from an older one by this time
    const pressedAt = rec.mac.at ?? new Date(ctx.clock.now()).toISOString()
    const out = ctx.ledger.resolve(
      { card_id: row.id, action: 'primary', payload_hash: row.payload_hash, ts: pressedAt },
      ctx.clock.now(),
      { by: PRESSED_BY(), ageAtMs: Date.parse(pressedAt) }, // it waited for nobody: only the card's own expiry counts
    )
    if (!out.ok || !ctx.ledger.finish(row.id, true)) {
      this.close(id, rec)
      return
    }
    ctx.expiry?.cancel(row.id)
    const at = new Date(ctx.clock.now()).toISOString()
    const text = rec.mac.label === null ? DIALOG_OPENED_TEXT : dialogAnswerText(d.dialog_kind, d.subject, rec.mac.label)
    this.send(
      cardUpdateFrame(ctx.clock.now(), {
        card_id: row.id,
        state: 'done',
        resolution: out.resolution,
        result: { ok: true, text, at, ran: true },
      }),
    )
    this.save(id, { ...rec, phase: 'done' })
    this.writeCardFile(
      rec.thread,
      id,
      row.id,
      {
        status: 'answered',
        by: PRESSED_BY(),
        ...(rec.mac.label ? { label: rec.mac.label } : {}),
      },
      rec.main,
    )
  }

  private progressAnswering(id: string, rec: Rec, now: number): void {
    const got = this.readResult(rec.thread, id, rec.main)
    if (got) {
      const { r, name } = got
      if (r.source === 'mac') {
        // a popup press that beat this answer: remembered for the card, taken off the disk
        this.removeOwn(rec.thread, name)
      } else if (r.control_id === rec.control_id && this.resultIsFresh(r, rec, now)) {
        this.removeOwn(rec.thread, name)
        this.finish(id, rec, r)
        return
      }
    }
    // The report never came. Say what is known (never that the key was pressed) and take the answer back, so a Mac that is
    // late finds nothing to press.
    if (now - (rec.answered_at ?? rec.at) >= DIALOG_RESULT_WAIT_MS) {
      this.removeOwn(rec.thread, answerFile(rec.main))
      this.finish(id, rec, null)
    }
  }

  /** A report is only believed if the Mac wrote it after it could have had the answer, and not in the future. */
  private resultIsFresh(r: DialogResultT, rec: Rec, now: number): boolean {
    const at = Date.parse(r.at)
    return Number.isFinite(at) && at >= (rec.answered_at ?? 0) - 60_000 && at <= now + 60_000
  }

  /** The Mac's report on this answer, or null when it never came. */
  private finish(id: string, rec: Rec, result: DialogResultT | null): void {
    const { ctx } = this
    const row = ctx.ledger.get(rec.card_id)
    const d = row ? dialogOf(row.binding) : null
    if (!row || !d) return
    const at = new Date(ctx.clock.now()).toISOString()
    let ok = false
    let ran: boolean | 'unknown' = false
    let text: string
    if (!result) {
      text = DIALOG_UNCONFIRMED_TEXT
      ran = 'unknown'
    } else if (result.outcome === 'partial') {
      // Escape went and the answer stopped before it was done: said as it is, never as "nothing pressed"
      const why = (['closed', 'typed', 'cleared'] as const).find((k) => k === result.reason) ?? 'closed'
      text = result.reason === 'tabs' ? DIALOG_TABS_STOPPED_TEXT : DIALOG_WORDING.usageStopped[why]
      ran = 'unknown'
    } else if (result.outcome === 'nothing_pressed' && result.reason === 'unconfirmed') {
      text = DIALOG_SENT_UNCONFIRMED_TEXT
      ran = 'unknown'
    } else if (result.outcome === 'nothing_pressed') {
      text =
        result.reason === 'unverified'
          ? DIALOG_UNVERIFIED_TEXT
          : result.reason === 'already_answered'
            ? DIALOG_ALREADY_ANSWERED_TEXT
            : dialogNothingPressedText(threadRef(ctx, rec.thread).name)
    } else if (
      result.outcome === 'opened'
        ? rec.choice !== null
        : rec.choice === null || result.choice !== rec.choice || result.label !== rec.label
    ) {
      // it says it pressed something other than what was answered: nothing is claimed
      text = DIALOG_MISMATCH_TEXT
      ran = 'unknown'
    } else {
      ok = true
      ran = true
      text =
        result.outcome === 'opened'
          ? DIALOG_OPENED_TEXT
          : d.questions !== undefined
            ? DIALOG_TABS_ANSWERED_TEXT
            : dialogAnswerText(d.dialog_kind, d.subject, rec.label ?? '')
    }
    if (!ctx.ledger.finish(row.id, ok)) return
    this.send(
      cardUpdateFrame(ctx.clock.now(), {
        card_id: row.id,
        state: ok ? 'done' : 'failed',
        ...(row.resolution ? { resolution: row.resolution } : {}),
        result: { ok, text, at, ran },
      }),
    )
    // No report at all leaves the question with no card: one replacement is owed while it is still on the pane. A REPORTED "nothing pressed" does
    // not: the Mac that said so ends its own offer and makes a new id (a new card by the poll), and an older one keeps the card it had.
    this.save(id, { ...rec, phase: 'done', ...(result === null && !rec.again ? { redo: true as const } : {}) })
  }

  // ---- expiry --------------------------------------------------------------------------------------------------

  /**
   * A dialog card nobody answered in time (CardExpiry calls this after it sent `expired`). The thread line the Mac used to post
   * ("open this thread in Terminals on the Mac") is NOT posted at once: a Mac that offers a question again when its time is up
   * replaces the dialog's id within moments, and a fresh card follows, so the line would be false. It is posted REOFFER_GRACE_MS
   * later, and only if that very dialog id is still on the pane (an older Mac never offers again; the id stays). AT MOST ONE per
   * dialog (the record is marked before the post, and a post that fails is logged, not retried); the worker is never stopped.
   */
  async onCardExpired(row: LedgerRow): Promise<void> {
    if (this.signIn.onCardExpired(row)) return
    const { ctx } = this
    const found = this.byCard(row.id)
    if (!found) return
    const [id, rec] = found
    if (rec.phase !== 'waiting') return
    // gone before its time was up (a tap that waited too long for the Mac): the question may still be on the pane with no card
    const early = Date.parse(row.expires_at) - ctx.clock.now() > REOFFER_GRACE_MS
    this.save(id, { ...rec, phase: 'expired', ...(early && !rec.again ? { redo: true as const } : {}) })
    this.writeCardFile(rec.thread, id, rec.card_id, { status: 'expired' }, rec.main)
    // the line itself is the poll's to post, once REOFFER_GRACE_MS has passed (`tick`): it is in the record, so a bridge restart in between loses nothing
    this.watch(true)
  }

  private async expiryLine(id: string): Promise<void> {
    const { ctx } = this
    const rec = this.rec(id)
    if (this.stopped || !rec || rec.phase !== 'expired' || rec.line || rec.noLine) return
    // the same dialog id still on the pane: nothing offered it again, so the owner has to go to the Mac. Gone or replaced: no line, ever
    // (a replacement has its own card, and a gone dialog needs nobody)
    if (this.liveDialog(this.reader.read(), rec.thread, id) === undefined) {
      this.save(id, { ...rec, noLine: true as const })
      return
    }
    this.save(id, { ...rec, line: true as const })
    try {
      await postSystemNotice(ctx, dialogFallbackLine(rec.kind, dialogWhere(rec.thread)), {
        thread: threadRef(ctx, rec.thread),
      })
    } catch (e) {
      ctx.log.warn('dialog expiry line not posted', { error: (e as Error).message })
    }
  }
}
