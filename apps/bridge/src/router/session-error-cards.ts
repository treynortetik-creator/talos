// For a thread that stopped, offer Retry only for a repeatable request. Start fresh keeps the old conversation.
// A refusal offers Start fresh only, and an account problem gets a plain note. Modelled on
// update-resend.ts: a `config` card made by the bridge (never by an agent), told apart by its payload, answered only by the owner's own
// signed `card.resolve` in the app. Nothing on the card comes from the transcript's text: the words are session-error-words.ts, the
// message lines are the owner's own held message (never text from the file), and the payload hash binds the thread, the session, the
// failed record and what each button does. A turn that a crash or a restart cut has the same card with Go on and Dismiss (`offerGoOn`): it is
// bound to that cut, and Go on is a message to the thread, never the old one again. A stale card (the thread has another session now) does nothing.
import { createHash } from 'node:crypto'
import {
  bindingFrom,
  Card,
  type CardBinding,
  type CardT,
  clipUnits,
  newId,
  payloadHash,
  ThreadId,
  validateCard,
  type WorkerEntryT,
  type WorkersFileT,
} from '@talos-app/protocol'
import type { LedgerRow } from '../cards-ledger.ts'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { cardCreateFrame, cardUpdateFrame } from '../frames-out.ts'
import { redelivered } from '../main-resend.ts'
import { type Notification, textNotification } from '../notify.ts'
import { continuePrompt } from '../supervisor/main-continuation.ts'
import { assertFrameFits } from '../transport.ts'
import type { WorkersReader } from '../worker/files.ts'
import { goneOnKey } from '../worker/waiting.ts'
import { controlThreadSession } from './session-control.ts'
import type { Episode, Found } from './session-error-watch.ts'
import * as W from './session-error-words.ts'
import { STOP_CARD } from './stop-reason-words.ts'
import type { StopLine } from './stop-watch.ts'
import { fieldsFor, offerable, shownLine } from './update-resend.ts'

/** 130 bits of `text`'s hash in the shape of a ULID, which every card id has. */
const ulidOf = (text: string): string =>
  [...createHash('sha256').update(text).digest().subarray(0, 26)]
    .map((b) => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[b % 32])
    .join('')

/** How long the offer stays on the owner's screen. */
export const OFFER_EXPIRY_MS = 24 * 60 * 60 * 1000
type Act = 'retry' | 'clear' | 'dismiss' | 'go_on'

/** A card of this offer (the `config` kind, told apart by its payload, like the update-resend card). */
export function isSessionErrorCard(binding: Pick<CardBinding, 'kind' | 'payload'>): boolean {
  if (binding.kind !== 'config') return false
  const p = binding.payload as Record<string, unknown> | null | undefined
  return typeof p === 'object' && p !== null && typeof p.session_error === 'object' && p.session_error !== null
}

/** A stop of the agent that is not an error (stop-watch.ts): the same card, other words, and no Retry for a cut. */
export type StopFound = {
  kind: 'stuck' | 'cut'
  /** The stop's own key: a repeat's first call, else the record the stop is about. One card per stop. */
  uuid: string
  at: number | undefined
  prevAt?: number
  /** The transcript's last record at the stop: the card is stale once the session has gone past it (a repeat's key is older than that). */
  last?: string
  /** The turn was cut by a crash or a restart, and the owner is asked whether it goes on: why (a fixed word). `uuid` is that cut's time. */
  goOn?: { why: string | undefined; card: string }
}
const isStop = (f: Found | StopFound): f is StopFound => f.kind === 'stuck' || f.kind === 'cut'

type Payload = {
  thread: string
  session: string
  record: string
  /** The transcript's last record when the card was made, when that is not `record` (a stop). */
  last?: string
  primary: Act
  other: Act
  message?: string
}
function payloadOf(row: LedgerRow): Payload | undefined {
  const p = (row.binding.payload as { session_error?: Record<string, unknown> } | undefined)?.session_error
  if (!p) return undefined
  const act = (v: unknown): Act | undefined =>
    v === 'retry' || v === 'clear' || v === 'dismiss' || v === 'go_on' ? v : undefined
  const primary = act(p.primary)
  const other = act(p.other)
  if (
    !primary ||
    !other ||
    typeof p.thread !== 'string' ||
    typeof p.session !== 'string' ||
    typeof p.record !== 'string' ||
    typeof p.reason !== 'string'
  )
    return undefined
  return {
    thread: p.thread,
    session: p.session,
    record: p.record,
    primary,
    other,
    ...(typeof p.last === 'string' ? { last: p.last } : {}),
    ...(typeof p.message === 'string' ? { message: p.message } : {}),
  }
}

type Deps = {
  /** The owner's message as this bridge recorded it when it was handed to a thread, by id. */
  held(id: string): Notification | undefined
  /** What was last handed to a thread (newest first; 1 unless `n`): its row id, when it was routed (ms), and what it was. */
  latest(thread: string, n?: number): { id: string; at: number; n: Notification }[]
  /** Would the router hand this message to the thread's own session (not to main, not refused) right now? */
  wouldGoToWorker(n: Notification): boolean
  /** Who claimed a message: `main`, `worker:<thread>`, or nobody. */
  claimedBy(id: string): string | undefined
  /** Does the router hold a route row for this id (a copy queued)? */
  copyHeld(id: string): boolean
  /** The same path every owner message takes to a thread (the router's own): `queued` only when the thread's session now holds a NEW row for it. */
  route(n: Notification, supersedes?: string): Promise<'queued' | 'main' | 'refused' | 'answered'>
  workers: () => WorkersReader
  /** The uuid of the last conversation record of a session's transcript now (undefined: unreadable). */
  lastRecord(cwd: string, session: string): string | undefined
}

export class SessionErrorCards {
  constructor(
    private readonly ctx: BridgeContext,
    private readonly deps: Deps,
  ) {}

  /** The episode, offered: a card, or one plain line when the card cannot be shown (never silent), or the sign-in line for a signed-out session. */
  async raise(e: Episode): Promise<void> {
    const { ctx } = this
    const ref = threadRef(ctx, e.thread)
    // a line that cannot be posted throws: the caller then does not count the owner as told
    const plain = async (text: string) => {
      await postSystemNotice(ctx, text, { thread: ref })
      this.expireEarlier(e.thread)
    }
    if (e.found.kind === 'auth') return void (await plain(W.AUTH_LINE()))
    const kind = e.found.kind
    const ok = await this.offer({
      thread: e.thread,
      name: ref.name,
      session: e.session,
      found: e.found,
      ...(e.startedAt !== undefined ? { startedAt: e.startedAt } : {}),
    })
    if (!ok) await plain(W.plainLine(ref.name, kind, this.bodyOf(e.found)))
  }

  /**
   * A card for a stop that is no error (stop-watch.ts posts the line, with its Open terminal button, first). One card per stop: the
   * watch marks the stop before it posts, so a retried, cleared or told stop is never offered again. Nothing is said when the card
   * cannot be shown: the line already told the owner.
   */
  async raiseStop(a: { thread: string; session: string; line: StopLine; startedAt?: number }): Promise<void> {
    if (a.line.kind !== 'stuck') return // a question gets no card (stop-reason-words.ts)
    const ref = threadRef(this.ctx, a.thread)
    await this.offer({
      thread: a.thread,
      name: ref.name,
      session: a.session,
      found: {
        kind: a.line.how === 'cut' ? ('cut' as const) : ('stuck' as const),
        uuid: a.line.uuid,
        at: a.line.at,
        ...(a.line.prevAt !== undefined ? { prevAt: a.line.prevAt } : {}),
        ...(a.line.last !== undefined ? { last: a.line.last } : {}),
      },
      ...(a.startedAt !== undefined ? { startedAt: a.startedAt } : {}),
    })
  }

  /** Asks once for each turn a crash or a restart cut and its session does not go on with by itself (sdk-thread/rerun.ts). Never throws. */
  offerGoOn(file: WorkersFileT | null, dedicated: (thread: string) => boolean): void {
    const { ctx } = this
    for (const [thread, e] of Object.entries(file?.threads ?? {})) {
      const cut = e.cut_turn
      if (!cut || cut.goes_on || !e.session_id || !dedicated(thread)) continue
      const key = `cut_offered:${thread}:${cut.at}`
      if (ctx.store.kvGet(key) !== undefined) continue
      ctx.store.kvSet(key, String(ctx.clock.now()))
      const ref = threadRef(ctx, thread)
      const found: StopFound = {
        kind: 'cut',
        uuid: cut.at,
        at: Date.parse(cut.at),
        goOn: { why: cut.why, card: this.cutCard(thread, e.session_id, cut) },
      }
      void this.offer({ thread, name: ref.name, session: e.session_id, found })
        .then((ok) => (ok ? undefined : postSystemNotice(ctx, W.GO_ON.what(ref.name, cut.why), { thread: ref })))
        .catch((err) => {
          try {
            ctx.store.kvDelete(key) // nothing was told: the next look tries again
          } catch {}
          ctx.log.warn('go on offer not made', { thread, error: (err as Error).message })
        })
    }
  }

  /**
   * The card about a cut turn has the same id on every Mac that has this turn: after a move, and after the way back, each asks about it, and
   * the server and the apps then keep one card, the one of the Mac that is connected now. A card this Mac has used already is not made again.
   */
  private cutCard(thread: string, session: string, cut: NonNullable<WorkerEntryT['cut_turn']>): string {
    if (!cut.turn) return newId('c')
    const id = `c_${ulidOf(`cut\n${thread}\n${session}\n${cut.turn}`)}`
    return this.ctx.ledger.get(id) ? newId('c') : id
  }

  private bodyOf(f: Found): string {
    switch (f.kind) {
      case 'refusal':
        return W.BODY.refusal(f.refusal ?? 'other')
      case 'too_big':
        return W.BODY.too_big
      case 'servers':
        return W.BODY.servers
      case 'rate':
        return W.BODY.rate
      default:
        return W.BODY.other(f.what ?? 'unknown')
    }
  }

  /** The first words of the owner's newest message that the cut work can be about; undefined when the thread got none, or only a Go on. */
  private askedFor(thread: string, until: number | undefined): string | undefined {
    const own = this.deps
      .latest(thread, 20)
      .find(
        (r) =>
          r.at <= (until ?? Number.POSITIVE_INFINITY) &&
          offerable(r.n) &&
          r.n.meta.thread_id === thread &&
          !r.n.content.startsWith(W.GO_ON.tapped),
      )
    return own && (own.n.content.trim() ? shownLine(own.n) : undefined)
  }

  /** One offer for one failed record. False when none could be shown (the caller then says the plain words). */
  async offer(a: {
    thread: string
    name: string
    session: string
    found: Found | StopFound
    startedAt?: number
  }): Promise<boolean> {
    const { ctx } = this
    const found = a.found
    if (found.kind === 'auth' || !ThreadId.safeParse(a.thread).success) return false
    // Resending the same request or clearing history cannot fix these. Use the plain notice.
    if (found.kind === 'other' && found.what && found.what !== 'unknown') return false
    const stop = isStop(found) ? found : undefined
    const now = ctx.clock.now()
    // Retry only for the message that started the turn that failed: the NEWEST thing handed to the thread, an owner message of the
    // thread's own, sent after the last good answer and no later than the failure. A message sent again is named by its original.
    const last = this.deps.latest(a.thread)[0]
    const orig = last ? (last.id.includes('~retry') ? last.id.slice(0, last.id.indexOf('~retry')) : last.id) : undefined
    const held = last && orig ? (orig === last.id ? last.n : this.deps.held(orig)) : undefined
    // with no good answer in the part of the file that was read, only a message of this session, sent within the hour, can be the failed one
    // (a stop can come hours after its message: a step may run that long, so only this session's start bounds it)
    const floor = stop ? (a.startedAt ?? 0) : Math.max(a.startedAt ?? 0, now - 3600_000)
    const fits =
      last !== undefined && last.at <= (found.at ?? Number.POSITIVE_INFINITY) && last.at > (found.prevAt ?? floor)
    // A cut needs "go on". A refused request needs other words, one that's too big a shorter conversation or a smaller file.
    const canRetry = found.kind !== 'cut' && found.kind !== 'too_big' && found.kind !== 'refusal'
    const msgId = fits && canRetry && offerable(held) && held.meta.thread_id === a.thread ? orig : undefined
    if (!stop && canRetry && !msgId) return false
    let primary: Act
    let other: Act
    const goOn = stop?.goOn
    if (goOn) [primary, other] = ['go_on', 'dismiss']
    else if (msgId) [primary, other] = ['retry', 'clear']
    else [primary, other] = ['clear', 'dismiss']
    const label = (x: Act) =>
      ({ retry: W.BUTTONS.retry, clear: W.BUTTONS.clear, dismiss: W.DISMISS_BUTTON, go_on: W.GO_ON.button })[x]
    const parsed = Card.safeParse({
      id: goOn?.card ?? newId('c'),
      thread_id: a.thread,
      kind: 'config' as const,
      title: clipUnits(
        goOn ? W.GO_ON.title(a.name) : stop ? STOP_CARD.title(a.name, stop.kind) : W.title(a.name, found.kind as never),
        120,
      ),
      summary: goOn
        ? W.GO_ON.summary(this.askedFor(a.thread, found.at))
        : stop
          ? STOP_CARD.summary[stop.kind]
          : W.SUMMARY,
      destination: [{ label: 'Thread', value: clipUnits(a.name, 80) }],
      body: goOn
        ? `${W.GO_ON.what(a.name, goOn.why)} ${W.GO_ON.looksFirst}`
        : stop
          ? stop.kind === 'cut'
            ? STOP_CARD.body.cut
            : msgId
              ? STOP_CARD.body.stuck
              : STOP_CARD.body.stuckNoMessage
          : this.bodyOf(found as Found),
      body_format: 'plain' as const,
      fields: msgId ? fieldsFor(this.deps.held, [msgId]) : [],
      attachments: [],
      ...(msgId ? { warning: W.RETRY_WARNING } : {}),
      primary_label: label(primary),
      kill_label: label(other),
      allow_edit: false,
      allow_revise: false,
      risk: 'low' as const,
      origin: 'background' as const,
      payload: {
        v: 1,
        session_error: {
          thread: a.thread,
          session: a.session,
          record: found.uuid,
          ...(stop?.last !== undefined && stop.last !== found.uuid ? { last: stop.last } : {}),
          reason: found.kind,
          primary,
          other,
          ...(msgId ? { message: msgId } : {}),
        },
      },
      payload_hash: `sha256:${'0'.repeat(64)}`,
      state: 'pending' as const,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + OFFER_EXPIRY_MS).toISOString(),
    })
    if (!parsed.success) return false
    const card: CardT = parsed.data
    if (validateCard(card).length) return false
    card.payload_hash = payloadHash(bindingFrom(card))
    try {
      assertFrameFits(cardCreateFrame(now, card))
    } catch {
      return false
    }
    ctx.ledger.create(card, 'bridge')
    try {
      await ctx.transport.sendDurable(cardCreateFrame(now, card))
    } catch (e) {
      ctx.ledger.expire(card.id)
      ctx.expiry?.cancel(card.id)
      ctx.log.warn('session error offer not sent', { error: (e as Error).message })
      return false
    }
    ctx.expiry?.sync()
    this.expireEarlier(a.thread, card.id)
    return true
  }

  /** A new notice replaces the previous failure even when it has no buttons. */
  private expireEarlier(thread: string, keep?: string): void {
    const { ctx } = this
    for (const r of ctx.ledger.list('pending')) {
      if (r.id === keep || r.thread_id !== thread || !isSessionErrorCard(r.binding) || !ctx.ledger.expire(r.id))
        continue
      ctx.expiry?.cancel(r.id)
      ctx.transport
        .sendDurable(cardUpdateFrame(ctx.clock.now(), { card_id: r.id, state: 'expired', reason: 'superseded' }))
        .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
    }
  }

  /** The owner answered (inbound has checked the tap and moved the ledger). Only a signed tap in the app does anything. */
  async onResolved(row: LedgerRow, action: 'primary' | 'kill' | 'revise', via: string): Promise<void> {
    const p = payloadOf(row)
    if (!p || action === 'revise') return this.end(row, false, W.RESULT.failed('that card is not readable'), true)
    const act = action === 'primary' ? p.primary : p.other
    if (act === 'dismiss') return this.end(row, true, W.RESULT.dismissed)
    if (via !== 'card.resolve') return this.end(row, false, W.RESULT.notFromHere, true)
    const { ctx } = this
    const file = this.deps.workers().read()
    const entry = file?.threads[p.thread]
    if (!entry || entry.session_id !== p.session) return this.end(row, false, W.RESULT.stale, true)
    if (act === 'go_on') return this.goOn(row, p, entry.cut_turn)
    // the thread must still be where the failure left it: a later turn (or an unreadable transcript) means nothing is done
    if (this.deps.lastRecord(entry.cwd, p.session) !== (p.last ?? p.record))
      return this.end(row, false, W.RESULT.movedOn, true)
    if (act === 'clear') {
      const r = controlThreadSession(ctx, { thread_id: p.thread, action: 'fresh', by: 'owner' }, this.deps.workers())
      ctx.log.info('session error: clear tapped', { card: row.id, ok: r.ok })
      return this.end(row, r.ok, r.ok ? W.RESULT.cleared : r.text)
    }
    return this.retry(row, p, entry.state === 'busy')
  }

  /** The owner's Go on: a message of its own to the thread, which looks first at what is done. Only for the cut the card is about. */
  private async goOn(row: LedgerRow, p: Payload, cut: WorkerEntryT['cut_turn']): Promise<void> {
    const { ctx } = this
    if (!cut || cut.goes_on || cut.at !== p.record) return this.end(row, false, W.RESULT.movedOn, true)
    const key = goneOnKey(p.thread, p.record)
    if (ctx.store.kvGet(key) !== undefined) return this.end(row, false, W.GO_ON.already, true)
    const n = textNotification({
      thread: threadRef(ctx, p.thread),
      messageId: newId('m'),
      ts: new Date(ctx.clock.now()).toISOString(),
      text: `${W.GO_ON.tapped} ${continuePrompt(false)})`,
    })
    if (!this.deps.wouldGoToWorker(n)) return this.end(row, false, W.RESULT.failed(W.RESULT.notRunning), true)
    ctx.store.kvSet(key, String(ctx.clock.now())) // before the send: a crash never sends it twice
    try {
      const outcome = await this.deps.route(n)
      if (outcome === 'queued') return this.end(row, true, W.GO_ON.done)
      if (outcome === 'main') return this.end(row, true, W.RESULT.sentToMain)
    } catch (e) {
      ctx.log.error('go on not sent', { error: (e as Error).message })
    }
    return this.end(row, false, W.RESULT.failed('the message could not be sent'))
  }

  private async retry(row: LedgerRow, p: Payload, busy: boolean): Promise<void> {
    const { ctx } = this
    if (busy) return this.end(row, false, W.RESULT.busy, true)
    const id = p.message
    const n = id ? this.deps.held(id) : undefined
    // what the owner was shown must still be what would go: the card's own line against the held message now
    const shown = row.binding.fields.map((f) => f.value)
    if (!id || !offerable(n) || n.meta.thread_id !== p.thread || shownLine(n) !== shown[0])
      return this.end(row, false, W.RESULT.gone, true)
    const c = redelivered(n, 'retry')
    // one copy per failed record: the same message can fail again and be offered again
    const copy = { content: c.content, meta: { ...c.meta, message_id: `${id}~retry~${p.record}` } }
    const key = `session_error_retried:${p.record}`
    const claim = `session_error_retrying:${p.record}`
    // the main session already took the original (its time to wait passed): it answered, so nothing is sent again
    if (this.deps.claimedBy(id) === 'main') return this.end(row, false, W.RESULT.mainAnswered, true)
    // once per failed record, whoever taps and however often. A claim left by a crash holds only if its copy really was queued; with no copy
    // (the crash came first, and the original was never retired) it is dropped and the retry goes on
    const copyId = copy.meta.message_id as string
    if (ctx.store.kvGet(claim) !== undefined && !this.deps.copyHeld(copyId) && this.deps.claimedBy(copyId) !== 'main')
      ctx.store.kvDelete(claim) // (a copy that went to MAIN holds no route row, but it was sent: the key stands)
    if (ctx.store.kvGet(key) !== undefined || ctx.store.kvGet(claim) !== undefined)
      return this.end(row, false, W.RESULT.already, true)
    // the router must be going to hand it to the thread's own session: a stopping or failed one, a start the usage limits block, or a
    // thread that is no longer its own would send it to MAIN, and the owner would then send it again by hand
    if (!this.deps.wouldGoToWorker(copy)) return this.end(row, false, W.RESULT.failed(W.RESULT.notRunning), true)
    ctx.store.kvSet(claim, String(ctx.clock.now())) // before the send: a second tap or a crash never sends it twice
    try {
      // the router queues the copy and, in the same transaction, retires the original if the session has not read it (an error before its
      // read_inbound), so read_inbound returns the copy ALONE and the agent answers once; a message it already read is left as it is
      const outcome = await this.deps.route(copy, id)
      if (outcome === 'answered') return this.end(row, false, W.RESULT.mainAnswered, true) // main took the original while this waited: no copy was queued
      if (outcome === 'refused') return this.end(row, false, W.RESULT.failed('the message could not be sent again'))
      ctx.store.kvSet(key, String(ctx.clock.now())) // sent: to the session, or (the router changed its mind) to main: never a second send
      if (outcome === 'main') return this.end(row, true, W.RESULT.sentToMain)
      ctx.log.info('session error: retry tapped', { card: row.id })
      return this.end(row, true, W.RESULT.retried)
    } catch (e) {
      ctx.log.error('session error retry failed', { error: (e as Error).message })
      return this.end(row, false, W.RESULT.failed('the message could not be sent'))
    } finally {
      ctx.store.kvDelete(claim)
    }
  }

  /** `nothingRan`: the card says nothing was done (`ran: false`), so the app shows these words as the headline, not "Couldn't change it · Ask Talos to retry". */
  private async end(row: LedgerRow, ok: boolean, text: string, nothingRan = false): Promise<void> {
    const { ctx } = this
    ctx.ledger.finish(row.id, ok)
    await ctx.transport
      .sendDurable(
        cardUpdateFrame(ctx.clock.now(), {
          card_id: row.id,
          state: ok ? 'done' : 'failed',
          result: {
            ok,
            text: clipUnits(text, 500),
            at: new Date(ctx.clock.now()).toISOString(),
            ...(nothingRan ? { ran: false as const } : {}),
          },
        }),
      )
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }
}
