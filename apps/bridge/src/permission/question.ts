// An open AskUserQuestion, mirrored on the phone (item 6; docs/CLAUDE-CODE.md C3.7a). Claude Code runs the PermissionRequest hook for it
// (kit/hooks/permission-relay.py), and a hook that answers `allow` with `updatedInput.answers` completes the tool WITHOUT the pane, so
// the phone's answer and the unblock below are both just the hook's answer.
//   - AT ONCE one `dialog` card per question in the agent's thread (Main: the default thread): the question, its options as buttons and an
//     "Other" button that takes the owner's words. The owner's signed card.resolve answers it (first answer wins); a multi-select
//     question is offered here as a single choice.
//   - When every question has an answer the hook gets them. If some are still unanswered after `unblockMs` (ten minutes) the hook is answered
//     with exactly NO_ANSWER_YET for those, so the agent can go on with other work (and its queued channel messages); the cards expire and a
//     late tap finds a closed card.
//   - A question answered at the terminal ends the hook: the cards close, the timer is cancelled, nothing is sent.
// Permission prompts are NOT touched here and never fail closed.
import {
  ASK_FILES_DIALOG_PREFIX,
  type AttachmentRefT,
  askTakesFiles,
  type CardT,
  cleanDialogText,
  clipUnits,
  composeDialogCard,
  DIALOG_SUBJECT_MAX,
  dialogOf,
  dialogVisibleText,
  newId,
  newUlid,
  questionSentText,
  type WorkerDialogT,
} from '@talos-app/protocol'
import type { LedgerRow } from '../cards-ledger.ts'
import type { BridgeContext } from '../context.ts'
import { threadRef } from '../context.ts'
import { cardCreateFrame, cardUpdateFrame } from '../frames-out.ts'
import { assertFrameFits } from '../transport.ts'
import { distinctLabels } from './distinct-labels.ts'
import { type AnswerFiles, questionFiles } from './question-files.ts'
import {
  NO_ANSWER_YET,
  NOT_WAITING_TEXT,
  OTHER_LABEL,
  SDK_QUESTION_CARDS_MAX,
  SDK_QUESTION_CHOICES_MAX,
} from './question-words.ts'
import type { HookDecision, HookRequest } from './relay.ts'

/** How long a question may wait for the phone before the agent is unblocked. */
export const QUESTION_UNBLOCK_MS = 10 * 60_000

export type AskedQuestion = { question: string; options: string[]; allowCustomAnswer?: boolean }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The questions of an AskUserQuestion input, or undefined when it is not the shape Claude Code sends (1 to 4 questions, 2 to 4 labelled options each). */
export function parseQuestions(input: unknown): AskedQuestion[] | undefined {
  if (!isObj(input) || !Array.isArray(input.questions) || input.questions.length < 1 || input.questions.length > 4)
    return undefined
  const out: AskedQuestion[] = []
  for (const q of input.questions) {
    if (!isObj(q) || typeof q.question !== 'string' || q.question.trim() === '' || !Array.isArray(q.options))
      return undefined
    if (q.options.length < 2 || q.options.length > 4) return undefined
    const options: string[] = []
    for (const o of q.options) {
      if (!isObj(o) || typeof o.label !== 'string' || o.label.trim() === '') return undefined
      options.push(o.label)
    }
    out.push({ question: q.question, options })
  }
  return out
}

/**
 * The cards of an SDK thread's question (sdk-thread/ask-line.ts): up to SDK_QUESTION_CARDS_MAX cards, each with 1 to SDK_QUESTION_CHOICES_MAX labelled choices (the card adds its own
 * "Other" button). The SDK side has already made one card per option of a multi-select question.
 */
export function parseSdkQuestions(input: unknown): AskedQuestion[] | undefined {
  if (
    !isObj(input) ||
    !Array.isArray(input.questions) ||
    input.questions.length < 1 ||
    input.questions.length > SDK_QUESTION_CARDS_MAX
  )
    return undefined
  const out: AskedQuestion[] = []
  for (const q of input.questions) {
    if (!isObj(q) || typeof q.question !== 'string' || q.question.trim() === '' || !Array.isArray(q.options))
      return undefined
    if (q.options.length < 1 || q.options.length > SDK_QUESTION_CHOICES_MAX) return undefined
    const options: string[] = []
    for (const o of q.options) {
      if (!isObj(o) || typeof o.label !== 'string' || o.label.trim() === '') return undefined
      options.push(o.label)
    }
    out.push({ question: q.question, options, ...(q.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}) })
  }
  return out
}

type Ask = {
  thread: string
  /** The thread's own session asked (not Main): it reads files from its own folder only. */
  own: boolean
  questions: AskedQuestion[]
  /** card id -> the index of its question */
  cards: Map<string, number>
  answers: Map<number, string>
  /** the index of the tapped option, by question; none for the owner's own words */
  choices: Map<number, number>
  timer: unknown
  done: boolean
  finish(d: HookDecision): void
  /** An SDK thread's ask: its cards read "Sent" only once the runner says it took the answer (see HookRequest.ack). */
  ack?: () => Promise<boolean>
  /** With `ack`: the cards the owner tapped, which stay open until the answer is taken (or is not). */
  tapped: LedgerRow[]
  /** Tells the supervisor the cards are over (hook-card-file.ts). */
  ended?: (() => void) | undefined
  /** How many files went with each tapped card's answer. */
  files: Map<string, number>
  /** With `ack`: the answer went to the runner, so the tapped cards wait for its ack, not for a withdraw. */
  sent: boolean
}

export type QuestionPrecheck =
  | { handled: false }
  | { handled: true; ok: true; choice: number | null; text?: string | undefined }
  | { handled: true; ok: false; code: 'bad_frame' | 'card_not_pending'; reason: string }

/** Every card of ours; one whose answer may carry files starts ASK_FILES_DIALOG_PREFIX. */
const DIALOG_PREFIX = 'ask'
/** How long after an ask ends the pane reader still makes no card for the same question. */
const RECENT_MS = 8_000

export class QuestionAsks {
  private unblockMs = QUESTION_UNBLOCK_MS
  private readonly open = new Set<Ask>()
  private readonly byCard = new Map<string, Ask>()
  /** thread -> when its last ask ended */
  private readonly finished = new Map<string, number>()

  constructor(private readonly ctx: BridgeContext) {}

  setUnblockMs(ms: number) {
    this.unblockMs = ms
  }

  /**
   * Is a question of this thread waiting on the phone, or was one answered in the last few seconds? (The Mac's pane reader then makes no
   * second card for it: the screen still shows the question for a moment after the answer.)
   */
  pendingFor(thread: string): boolean {
    for (const a of this.byCard.values()) if (!a.done && a.thread === thread && a.cards.size > 0) return true
    const at = this.finished.get(thread)
    return at !== undefined && this.ctx.clock.now() - at < RECENT_MS
  }

  /** A card of ours? (By the dialog id we gave it, so a card left by an earlier run is ours too, and is refused as no longer waiting.) */
  private isOurs(row: LedgerRow): boolean {
    const p = row.binding.payload as { dialog_id?: unknown; dialog_kind?: unknown } | null | undefined
    return (
      row.binding.kind === 'dialog' &&
      p?.dialog_kind === 'agent_question' &&
      typeof p.dialog_id === 'string' &&
      p.dialog_id.startsWith(DIALOG_PREFIX)
    )
  }

  /** Makes the cards at once and waits for the answers. Never throws; `none` leaves the question at the terminal. */
  async ask(req: HookRequest, questions: AskedQuestion[], signal: AbortSignal): Promise<HookDecision> {
    const { ctx } = this
    const none = (reason: string): HookDecision => ({ decision: 'none', reason })
    const thread = req.thread ?? ctx.config.config.default_thread
    if (!ctx.config.thread(thread)) return none('no_thread')
    if (signal.aborted) return none('hook_gone')
    const now = ctx.clock.now()
    const cards: { card: CardT; index: number }[] = []
    for (const [index, q] of questions.entries()) {
      // the question is only SHOWN: hidden and control characters become visible markers, it is clipped, and it is never refused (the answer
      // goes back by position, so what the card says plays no part in it)
      const subject = clipUnits(dialogVisibleText(q.question).trim(), DIALOG_SUBJECT_MAX)
      const options = distinctLabels(q.options)
      if (q.allowCustomAnswer !== false) options.push(OTHER_LABEL)
      const dialog: WorkerDialogT = {
        id: `${req.sdk || req.answer_files ? ASK_FILES_DIALOG_PREFIX : DIALOG_PREFIX}${newUlid()}`,
        kind: 'agent_question',
        subject,
        options,
        cursor: null,
        ...(q.allowCustomAnswer === false ? {} : { free_text: options.length - 1 }),
        seen_at: new Date(now).toISOString(),
        expires_at: new Date(now + this.unblockMs + 120_000).toISOString(),
      }
      const card = composeDialogCard({
        card_id: newId('c'),
        dialog,
        thread_id: thread,
        thread_name: req.thread === undefined ? 'Main' : threadRef(ctx, thread).name,
        now,
        main: req.thread === undefined,
      })
      // a question no card can be made for is left to the terminal, but the agent is still released by the timer below
      if (card) cards.push({ card, index })
    }
    if (req.sdk && cards.length !== questions.length) return none('send_failed')
    let finish: (d: HookDecision) => void = () => {}
    const decided = new Promise<HookDecision>((resolve) => {
      finish = resolve
    })
    const ask: Ask = {
      thread,
      own: req.thread !== undefined,
      questions,
      cards: new Map(cards.map((c) => [c.card.id, c.index])),
      answers: new Map(),
      choices: new Map(),
      timer: undefined,
      done: false,
      finish,
      ...(req.ack ? { ack: req.ack } : {}),
      tapped: [],
      files: new Map(),
      sent: false,
    }
    this.open.add(ask)
    const sendFailed = () => {
      if (ask.done) return
      if (req.sdk) {
        this.close(ask, 'send_failed')
        finish(none('send_failed'))
      } else this.dropCards(ask, 'send_failed')
    }
    // the timer runs from the start, whatever happens to the cards: the agent is ALWAYS released after `unblockMs`
    ask.timer = ctx.clock.setTimeout(() => this.unblock(ask), this.unblockMs)
    const onAbort = () => {
      this.close(ask, signal.reason === 'prompt_over' ? 'prompt_over' : 'hook_gone')
      finish(none(signal.reason === 'prompt_over' ? 'prompt_over' : 'hook_gone'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      for (const c of cards) assertFrameFits(cardCreateFrame(now, c.card))
      for (const c of cards) {
        ctx.ledger.create(c.card, 'bridge')
        this.byCard.set(c.card.id, ask)
      }
      if (cards.length > 0) ask.ended = ctx.hookCards?.open(req, now + this.unblockMs + 120_000)
      ctx.dialogs?.publishTabsWanted() // before anything is sent: the Mac must not read the tabs of a question that is carded here
      // sent at once, all together; if a card cannot be sent the others are taken back and the question waits for the timer alone
      void Promise.all(cards.map((c) => ctx.transport.sendDurable(cardCreateFrame(now, c.card))))
        .then(() => {
          if (!ask.done) ctx.expiry?.sync()
        })
        .catch(sendFailed)
    } catch (e) {
      ctx.log.warn('question cards not made', { error: (e as Error).message })
      sendFailed()
    }
    const d = await decided
    signal.removeEventListener('abort', onAbort)
    return d
  }

  /** Ten minutes passed: the questions nobody answered get the fixed words, the agent goes on, the cards close. Once. */
  private unblock(ask: Ask) {
    if (ask.done) return
    const picked = this.collect(ask, NO_ANSWER_YET)
    ask.sent = true
    this.close(ask, 'unblocked')
    ask.finish({ decision: 'answer', reason: 'unblocked', ...picked })
    this.afterAnswer(ask)
  }

  /** An SDK ask's answer went out: the tapped cards read "Sent" if the runner took it, "no longer waiting" if not. */
  private afterAnswer(ask: Ask) {
    if (ask.tapped.length === 0) return
    if (!ask.ack) return this.settleTapped(ask, true)
    ask.ack().then(
      (taken) => this.settleTapped(ask, taken),
      () => this.settleTapped(ask, false),
    )
  }

  /** The tapped cards of an SDK ask are over: sent (the ask took the answer) or no longer waiting. */
  private settleTapped(ask: Ask, taken: boolean) {
    const { ctx } = this
    for (const row of ask.tapped.splice(0)) {
      ctx.ledger.finish(row.id, taken)
      const at = new Date(ctx.clock.now()).toISOString()
      ctx.transport
        .sendDurable(
          cardUpdateFrame(
            ctx.clock.now(),
            taken
              ? {
                  card_id: row.id,
                  state: 'done',
                  result: { ok: true, text: questionSentText(ask.files.get(row.id) ?? 0), at },
                }
              : {
                  card_id: row.id,
                  state: 'failed',
                  reason: 'not_waiting',
                  result: { ok: false, text: NOT_WAITING_TEXT, at },
                },
          ),
        )
        .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
    }
  }

  private collect(ask: Ask, fill: string | undefined): Required<Pick<HookDecision, 'answers' | 'choices'>> {
    const answers: Record<string, string> = {}
    const choices: Record<string, number> = {}
    for (let i = 0; i < ask.questions.length; i++) {
      const a = ask.answers.get(i) ?? fill
      if (a !== undefined) answers[String(i)] = a
      const c = ask.choices.get(i)
      if (c !== undefined) choices[String(i)] = c
    }
    return { answers, choices }
  }

  /** Ends the ask: its timer, its still-open cards (expired with `reason`), its place in the table. */
  private close(ask: Ask, reason: string) {
    if (ask.done) return
    ask.done = true
    this.open.delete(ask)
    this.ctx.clock.clearTimeout(ask.timer)
    this.dropCards(ask, reason)
    if (!ask.sent) this.settleTapped(ask, false) // withdrawn before the answer went: every tapped card reads "no longer waiting" too
    this.finished.set(ask.thread, this.ctx.clock.now())
  }

  /** Takes the ask's cards back (still-open ones expire with `reason`); the ask itself goes on. */
  private dropCards(ask: Ask, reason: string) {
    const { ctx } = this
    for (const id of ask.cards.keys()) {
      this.byCard.delete(id)
      const row = ctx.ledger.get(id)
      if (!row || row.state !== 'pending') continue
      if (!ctx.ledger.expire(id)) continue
      ctx.expiry?.cancel(id)
      ctx.transport
        .sendDurable(
          cardUpdateFrame(ctx.clock.now(), {
            card_id: id,
            state: 'expired',
            reason: ctx.session.closedWhy(row.thread_id, row.created_at, reason),
          }),
        )
        .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
    }
    ask.cards.clear()
    ask.ended?.()
  }

  /** Question cards still `pending` from an earlier process (a power cut): no ask waits for them, so they read as expired at once. */
  sweepStale(): void {
    const { ctx } = this
    for (const row of ctx.ledger.list('pending')) {
      if (!this.isOurs(row) || this.byCard.has(row.id) || !ctx.ledger.expire(row.id)) continue
      ctx.expiry?.cancel(row.id)
      ctx.transport
        .sendDurable(
          cardUpdateFrame(ctx.clock.now(), {
            card_id: row.id,
            state: 'expired',
            reason: ctx.session.closedWhy(row.thread_id, row.created_at, 'session_ended'),
          }),
        )
        .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
    }
  }

  /** Closes every open question (the bridge is stopping): the hooks then end with no answer and the prompts stay. */
  closeAll() {
    for (const ask of this.open) {
      this.close(ask, 'bridge_stopped')
      ask.finish({ decision: 'none', reason: 'bridge_stopped' })
    }
  }

  /**
   * Before the ledger sees a card.resolve: for a card of ours, only a primary tap on one of its buttons counts, the words only on "Other"
   * and nothing else. A card of ours whose question is no longer waiting (an earlier run, an unblocked ask) is refused and closed.
   */
  precheck(f: {
    card_id: string
    action: 'primary' | 'kill' | 'revise'
    choice?: number | undefined
    text?: string | undefined
    attachments?: readonly unknown[] | undefined
    edited?: unknown
  }): QuestionPrecheck {
    const row = this.ctx.ledger.get(f.card_id)
    if (!row || !this.isOurs(row)) return { handled: false }
    // a card that is not pending any more is left to the ledger, which says so (first answer wins, or expired)
    if (row.state !== 'pending') return { handled: true, ok: true, choice: f.choice ?? null }
    const ask = this.byCard.get(f.card_id)
    if (!ask || ask.done) {
      if (this.ctx.ledger.expire(f.card_id)) this.ctx.expiry?.cancel(f.card_id)
      return {
        handled: true,
        ok: false,
        code: 'card_not_pending',
        reason: "The session isn't waiting on this anymore.",
      }
    }
    const bad = (reason: string): QuestionPrecheck => ({ handled: true, ok: false, code: 'bad_frame', reason })
    const p = row.binding.payload as { options?: string[]; free_text?: number }
    const n = p.options?.length ?? 0
    if (f.action !== 'primary' || f.edited !== undefined) return bad('This card is answered with a button.')
    if (f.choice === undefined || f.choice >= n) return bad('That is not one of the buttons on this card.')
    const d = dialogOf(row.binding)
    if (f.attachments !== undefined && !(d && askTakesFiles(d))) return bad('This question takes no files.')
    if (f.choice === p.free_text) {
      // a photo or file is an answer without words
      if (f.text === undefined ? !f.attachments?.length : cleanDialogText(f.text) !== f.text)
        return bad('Type your answer in the box.')
    } else if (f.text !== undefined) return bad('That button takes no text.')
    else if (f.attachments !== undefined) return bad('That button takes no files.')
    return { handled: true, ok: true, choice: f.choice, text: f.text }
  }

  /** The files of a tap `precheck` let through, on this Mac. Fetched before the ledger moves, so a question that ends meanwhile closes as usual. */
  async fetchFiles(cardId: string, refs: AttachmentRefT[]): Promise<AnswerFiles | undefined> {
    const ask = this.byCard.get(cardId)
    return ask && !ask.done ? questionFiles(this.ctx, refs, ask) : undefined
  }

  /** The owner's signed answer was accepted by the ledger: it becomes the question's answer; the last one releases the hook. */
  onResolved(row: LedgerRow, choice: number | null, text: string | undefined, files?: AnswerFiles) {
    const { ctx } = this
    const ask = this.byCard.get(row.id)
    this.byCard.delete(row.id)
    if (!ask || ask.done) return
    const index = ask.cards.get(row.id)
    const p = row.binding.payload as { options?: string[]; free_text?: number }
    if (index === undefined || choice === null) return
    const own = [text, files?.lines].filter(Boolean).join('\n\n') || undefined
    const label = choice === p.free_text ? own : ask.questions[index]?.options[choice]
    if (label === undefined) return
    if (files) ask.files.set(row.id, files.sent)
    ask.answers.set(index, label)
    if (choice !== p.free_text) ask.choices.set(index, choice)
    // the card stays as tapped until the answers are released (a SDK ask: until the runner takes them); a withdrawn ask settles it unsent
    ask.tapped.push(row)
    if (ask.answers.size < ask.questions.length) return
    const picked = this.collect(ask, undefined)
    ask.sent = true
    this.close(ask, 'answered')
    ask.finish({ decision: 'answer', reason: 'owner', ...picked })
    this.afterAnswer(ask)
  }
}
