// One push per turn end on a dedicated thread (specs/push-wording.md; protocol turn-push.ts). Only while the relay lists
// TURN_PUSH_FEATURE; with an older relay every reply pushes as it always did. So does every reply in a thread set to notify on
// everything (`everyReply`): it owes nothing here, and a turn that ends on a question or an error is told by its stop line or card.
//   - During the turn: main's hub (hub/server.ts onOut) sends each of the session's agent replies with `push: false` (stored and counted
//     unread as ever; only the relay's push is skipped), and the turn OWES a push, written BEFORE the send:
//     kept in kv `turn_push:<session thread>` (the last reply's thread, plain text and time), so a bridge restart mid-turn still pays it.
//   - At turn_ended (the supervisor's event, router/worker-events-feed.ts, or workers.json's last_turn_at moving past the last reply,
//     the same look that writes the event: a dropped event still ends the turn): ONE `turn.push` with how the turn ended, from
//     classifyStop (stop-reason.ts) on the transcript:
//       a pending card in the thread  -> NO turn push: its card.create already pushed "Needs you", and that is the turn's push;
//       question                      -> needs_you;   error, refused, stuck -> failed;   none -> done.
//   - Safety: a turn that produced replies is always told, exactly once.
//       exited (a crash, or a park or stop someone asked for) -> the push now, with no outcome (today's words);
//       the session gone from workers.json (or no longer live) without a turn_ended, for GONE_GRACE_MS -> the same;
//       workers.json unreadable (or its supervisor heartbeat stale) and nothing heard for UNKNOWN_MS since the last reply or event -> the same,
//       but never on one look: on a wake from sleep the bridge can look before the supervisor has written its heartbeat again (supervisorLost).
//     Never on a timer while workers.json says the session runs: a long turn with long gaps is still one push, at its end.
//   - Main and shared threads never pass through here (their replies are main's own): a push per reply, unchanged.
import {
  linkWords,
  type MessageT,
  markdownToPlain,
  newUlid,
  type ReplyOutcome,
  supervisorFresh,
  TURN_PUSH_FEATURE,
  WORKER_LIVE_STATES,
  type WorkersFileT,
} from '@talos-app/protocol'
import type { StopReason } from './stop-reason.ts'
import type { StoppedEvent } from './worker-events-feed.ts'

/** How long a session may be missing from workers.json (or not live) before its owed push goes without a turn_ended. */
export const GONE_GRACE_MS = 15_000
/** With workers.json unreadable: how long after the last reply or event the owed push goes anyway. */
export const UNKNOWN_MS = 10 * 60_000

const KEY = 'turn_push:'
/** When each session thread's last turn push was paid (ms): a stop line about a stop at or before it adds no push (quietsLine). */
const PAID = 'turn_paid:'
/** The words of the one push sent the old way when the relay stops listing turn-push/1 while a turn owes one (a plain notice in its thread). */
export const OLD_WAY_TEXT = 'New replies in this thread.'
/** `at`: the last marked reply reached the hub; `first`: when a card starts counting toward this turn's notification. */
/** `seen`: the worker's last_turn_at when the reply was taken (ms): the same value in workers.json later is not a new turn end. */
type Owed = { thread: string; text: string; at: number; first: number; heardAt: number; seen?: number }
/** The record in kv: the latest reply, plus the earlier replies still owed (oldest first), so two turns that end between polls each push. */
type Stored = Owed & { earlier: Owed[] }
/** At most this many earlier replies are kept per session; the oldest are dropped first. */
const MAX_EARLIER = 32

export type TurnPushDeps = {
  now: () => number
  kvGet: (key: string) => string | undefined
  kvSet: (key: string, value: string) => void
  kvDelete: (key: string) => void
  kvKeys: (prefix: string) => string[]
  dedicated: (thread: string) => boolean
  /** The owner has this thread's notifications on for everything: each reply pushes itself, with its own text. */
  everyReply: (thread: string) => boolean
  /** workers.json now (null: unreadable). */
  file: () => WorkersFileT | null
  /** How the session thread's turn ended, read from its transcript now (undefined: no transcript to read). */
  reason: (thread: string, evt?: StoppedEvent) => StopReason | undefined
  /** A card made at or after `since` (ms) is waiting on the owner in this thread (cardWaiting). */
  cardPending: (thread: string, since: number) => boolean
  /** Returns true once the push and its settlement were committed together. */
  send: (thread: string, text: string, outcome: ReplyOutcome | undefined, settle: () => void) => boolean
  /** The old way, for a relay that stopped listing turn-push/1: a plain notice in the thread, which every relay pushes. Never throws. */
  sendOldWay: (thread: string, text: string) => Promise<void>
  warn: (msg: string, f?: Record<string, unknown>) => void
}

export function outcomeOf(r: StopReason | undefined): ReplyOutcome | undefined {
  if (!r) return undefined
  if (r.kind === 'question') return 'needs_you'
  if (r.kind === 'none') return 'done'
  return 'failed' // error, refused, stuck
}

/** The slice of the card sources cardWaiting reads. */
export type CardSources = {
  ledger: { list(state: 'pending'): Array<{ thread_id: string; created_at: string; expires_at: string }> }
  permission: { pendingFor(thread: string): boolean }
  questions?: { pendingFor(thread: string): boolean } | undefined
}

/**
 * A card waits on the owner in this thread and belongs to this turn: a ledger card still pending, not past its expiry and made at or after
 * `since` (an older one is an earlier turn's, and its push was that turn's), or a permission or question card (they hold the session now).
 */
export function cardWaiting(c: CardSources, thread: string, since: number, now: number): boolean {
  if (c.permission.pendingFor(thread) || c.questions?.pendingFor(thread) === true) return true
  return c.ledger
    .list('pending')
    .some((r) => r.thread_id === thread && Date.parse(r.expires_at) > now && Date.parse(r.created_at) >= since)
}

export class TurnPush {
  // Only unsettled hub sends can roll back. Splice a rejected predecessor out of any later rollback.
  private readonly pending = new Set<{ session: string; before: string | undefined }>()
  // A turn end that arrived while one of the session's replies was still being sent: decided once that send settles.
  private readonly deferred = new Map<string, StoppedEvent[]>()
  // If both durable writes fail, keep the turn's outcome and protect its owed record from the next reply.
  private readonly unfinished = new Map<
    string,
    { outcome: ReplyOutcome | undefined; payee: Owed; rest: Owed[]; endedAt: number | undefined }
  >()
  private on = false
  private goneSince = new Map<string, number>()
  /** The stale supervisor heartbeat the last look saw, and when a look first saw that same one stale. */
  private staleBeat: { at: string; since: number } | undefined
  /** The last look could not read workers.json. */
  private unreadBefore = false

  constructor(private readonly d: TurnPushDeps) {}

  /** From `ready.features`. */
  setRelayFeatures(features: readonly string[]): void {
    this.on = features.includes(TURN_PUSH_FEATURE)
    if (this.on) return
    // a relay without it (an older one redeployed, or a bridge restart that finds one): every turn still owed is paid now, the old way
    for (const key of this.d.kvKeys(KEY)) {
      const session = key.slice(KEY.length)
      const owed = this.read(session)
      if (!owed) continue
      this.clear(session)
      this.unfinished.delete(session)
      void this.d.sendOldWay(owed.thread, OLD_WAY_TEXT)
    }
  }

  /** Does the relay take turn pushes (so a session's replies go silent)? */
  enabled(): boolean {
    return this.on
  }

  /** Does this session thread's turn owe a push now? */
  owes(thread: string): boolean {
    return this.read(thread) !== undefined
  }

  /**
   * The hub, BEFORE it sends a session's reply (so a slow ack never puts the reply after its turn's end): `mark` when the reply goes out
   * with `push: false` because its turn now owes the push. Only while the relay takes turn pushes, for a dedicated session, and for a reply
   * the agent did not send silent. If what is owed cannot be written, the reply goes with its own push (no mark): it never fails over this.
   * `undo` (a send that failed outright) puts back what was owed before if this reply still owns the record.
   */
  take(
    session: string,
    m: Pick<MessageT, 'thread_id' | 'text' | 'format'>,
    silent: boolean,
  ): { mark: boolean; undo(): void; accepted(): void } {
    const none = { mark: false, undo: () => {}, accepted: () => {} }
    if (!this.on || silent || !this.d.dedicated(session) || this.d.everyReply(m.thread_id)) return none
    const raw = m.text ?? ''
    const text = m.format === 'markdown' ? markdownToPlain(linkWords(raw)) : raw
    const now = this.d.now()
    let before: string | undefined
    let written: string
    try {
      this.retryCompletion(session)
      if (this.unfinished.has(session)) return none // the new reply keeps its own push
      before = this.d.kvGet(KEY + session)
      const prior = before === undefined ? undefined : this.read(session)
      const first = prior === undefined ? this.cardWindowStart(session, now) : prior.first
      const seen = this.lastTurnSeen(session)
      const earlier = prior ? [...prior.earlier, stripped(prior)].slice(-MAX_EARLIER) : []
      written = this.write(session, {
        thread: m.thread_id,
        text,
        at: now,
        first,
        heardAt: now,
        earlier,
        ...(seen !== undefined ? { seen } : {}),
      })
    } catch (err) {
      this.d.warn('turn push not owed: the reply pushes itself', { thread: session, error: (err as Error).message })
      return none
    }
    this.goneSince.delete(session)
    const attempt = { session, before }
    this.pending.add(attempt)
    return {
      mark: true,
      accepted: () => {
        this.pending.delete(attempt)
        this.replayDeferred(session)
      },
      undo: () => {
        if (!this.pending.delete(attempt)) return
        this.rollback(session, attempt, written)
        this.replayDeferred(session)
      },
    }
  }

  private rollback(session: string, attempt: { before: string | undefined }, written: string): void {
    for (const later of this.pending) {
      if (later.before === written) later.before = attempt.before
    }
    try {
      if (this.d.kvGet(KEY + session) !== written) return
      if (attempt.before === undefined) this.d.kvDelete(KEY + session)
      else this.d.kvSet(KEY + session, attempt.before)
    } catch {
      // left owed: at worst one push about a reply that did not land
    }
  }

  private sending(session: string): boolean {
    for (const a of this.pending) if (a.session === session) return true
    return false
  }

  private replayDeferred(session: string): void {
    if (this.sending(session)) return
    const events = this.deferred.get(session)
    if (!events) return
    this.deferred.delete(session)
    for (const evt of events) this.onEvent(evt)
  }

  /**
   * Is a stop line's push this turn push's? Then the line is posted silent: at a turn end (or not busy) while the turn owes its push, or
   * about a stop at or before the turn push that was already paid.
   */
  quietsLine(thread: string, at: { event?: string; busy: boolean; reasonAt?: number }): boolean {
    if (this.on && this.owes(thread) && (at.event !== undefined || !at.busy)) return true
    const paid = Number(this.d.kvGet(PAID + thread) ?? Number.NaN)
    return at.reasonAt !== undefined && Number.isFinite(paid) && at.reasonAt <= paid
  }

  /** A supervisor event (worker-events-feed.ts): a turn end pays the owed push with its outcome; an exit pays it with none. */
  onEvent(evt: StoppedEvent): void {
    if (this.unfinished.has(evt.thread)) return
    if (this.sending(evt.thread)) {
      // a reply of this turn is still being sent: whether the turn owes a push depends on how that send settles
      this.deferred.set(evt.thread, [...(this.deferred.get(evt.thread) ?? []), evt])
      return
    }
    const stored = this.read(evt.thread)
    if (!stored) return
    if (evt.kind === 'exited') {
      // an event from before the turn's last reply is about an earlier turn (or session): this turn's own end, an exit, or the backstop pays it
      const at = Date.parse(evt.at)
      if (Number.isFinite(at) && at < stored.at) return
      this.pay(evt.thread, stored, undefined, [])
      return
    }
    const split = splitAt(stored, Date.parse(evt.at))
    if (split) this.endTurn(evt.thread, split.payee, split.rest, evt, Date.parse(evt.at))
  }

  /** The router's tick: a turn end the event did not bring, a session gone without one, or nothing heard with workers.json unknown. */
  tick(): void {
    for (const session of this.unfinished.keys()) this.retryCompletion(session)
    const keys = this.d.kvKeys(KEY)
    if (keys.length === 0) {
      this.staleBeat = undefined
      this.unreadBefore = false
      return
    }
    const now = this.d.now()
    const file = this.d.file()
    const lost = this.supervisorLost(file, now)
    for (const key of keys) {
      const session = key.slice(KEY.length)
      if (this.unfinished.has(session) || this.sending(session)) continue
      const owed = this.read(session)
      if (!owed) continue
      if (!file) {
        if (lost && now - owed.heardAt >= UNKNOWN_MS) this.pay(session, owed, undefined, [])
        continue
      }
      const e = file.threads[session]
      if (e && !supervisorFresh(file, now)) {
        // A dead supervisor's last snapshot may still say busy: believe it only for a turn end it recorded, else treat it as unreadable.
        const endedAt = e.last_turn_at ? Date.parse(e.last_turn_at) : Number.NaN
        const split = Number.isFinite(endedAt) ? splitAt(owed, endedAt, true) : undefined
        if (split) this.endTurn(session, split.payee, split.rest, undefined, endedAt)
        else if (lost && now - owed.heardAt >= UNKNOWN_MS) this.pay(session, owed, undefined, [])
        continue
      }
      if (!e || !WORKER_LIVE_STATES.includes(e.state)) {
        const since = this.goneSince.get(session) ?? now
        this.goneSince.set(session, since)
        if (now - since >= GONE_GRACE_MS) this.pay(session, owed, undefined, [])
        continue
      }
      this.goneSince.delete(session)
      const ended = e.last_turn_at ? Date.parse(e.last_turn_at) : Number.NaN
      if (!Number.isFinite(ended)) continue
      const split = splitAt(owed, ended, true)
      if (split) this.endTurn(session, split.payee, split.rest, undefined, ended)
    }
  }

  /**
   * Is there no supervisor to wait for? One look never says so: after a sleep the heartbeat is hours old until the supervisor writes again.
   * A stale heartbeat counts once the SAME one was first seen stale GONE_GRACE_MS ago (a file change can bring two looks within a second);
   * an unreadable workers.json counts at the second such look in a row.
   */
  private supervisorLost(file: WorkersFileT | null, now: number): boolean {
    const unreadBefore = this.unreadBefore
    this.unreadBefore = !file
    if (!file || supervisorFresh(file, now)) {
      this.staleBeat = undefined
      return !file && unreadBefore
    }
    const at = file.supervisor.heartbeat_at
    // a clock set back since then starts the grace again
    const since = this.staleBeat?.at === at ? Math.min(this.staleBeat.since, now) : now
    this.staleBeat = { at, since }
    return now - since >= GONE_GRACE_MS
  }

  private endTurn(session: string, owed: Owed, rest: Owed[], evt?: StoppedEvent, endedAt?: number): void {
    if (
      this.d.cardPending(owed.thread, owed.first) ||
      (owed.thread !== session && this.d.cardPending(session, owed.first))
    ) {
      this.settle(session, rest, endedAt) // the card's own push was the turn's push
      return
    }
    let reason: StopReason | undefined
    try {
      reason = this.d.reason(session, evt)
    } catch (err) {
      this.d.warn('turn end not read', { thread: session, error: (err as Error).message })
    }
    this.pay(session, owed, outcomeOf(reason), rest, endedAt)
  }

  /** `endedAt`: when the paid turn ended (ms), if known; the paid mark is that time, not the moment the end was processed. */
  private pay(session: string, owed: Owed, outcome: ReplyOutcome | undefined, rest: Owed[], endedAt?: number): void {
    if (this.d.send(owed.thread, owed.text, outcome, () => this.settle(session, rest, endedAt)))
      this.unfinished.delete(session)
    else this.unfinished.set(session, { outcome, payee: owed, rest, endedAt })
  }

  /** The paid turn is done: what is left (replies of turns not yet ended) stays owed, else nothing is. */
  private settle(session: string, rest: Owed[], endedAt?: number): void {
    const last = rest[rest.length - 1]
    if (!last) {
      this.clear(session, endedAt)
      return
    }
    this.write(session, { ...last, earlier: rest.slice(0, -1) })
    try {
      this.d.kvSet(PAID + session, String(this.paidAt(endedAt)))
    } catch {
      // only the stop line's silence reads it
    }
  }

  private retryCompletion(session: string): void {
    const completion = this.unfinished.get(session)
    if (!completion) return
    const owed = this.read(session)
    if (owed) this.pay(session, completion.payee, completion.outcome, completion.rest, completion.endedAt)
    else this.unfinished.delete(session)
  }

  /** Nothing owed any more, and the turn's push counted as paid now (a card's, a turn push, or the old way). */
  private clear(session: string, endedAt?: number): void {
    this.d.kvDelete(KEY + session)
    this.goneSince.delete(session)
    try {
      this.d.kvSet(PAID + session, String(this.paidAt(endedAt)))
    } catch {
      // only the stop line's silence reads it
    }
  }

  /** The paid mark: the paid turn's end when known (never later than now), else now. */
  private paidAt(endedAt: number | undefined): number {
    const now = this.d.now()
    return endedAt !== undefined && Number.isFinite(endedAt) ? Math.min(endedAt, now) : now
  }

  /** The worker's last_turn_at now, if workers.json has one (what a reply taken now already sits after). */
  private lastTurnSeen(session: string): number | undefined {
    try {
      const t = Date.parse(this.d.file()?.threads[session]?.last_turn_at ?? '')
      return Number.isFinite(t) ? t : undefined
    } catch {
      return undefined
    }
  }

  private cardWindowStart(session: string, firstReply: number): number {
    const worker = this.d.file()?.threads[session]
    if (!worker || !WORKER_LIVE_STATES.includes(worker.state)) return firstReply
    const started = Date.parse(worker.turn_started_at ?? '')
    const lastEnd = Date.parse(worker.last_turn_at ?? '')
    if (!Number.isFinite(started) || started > firstReply || lastEnd >= started) return firstReply
    return started
  }

  private read(session: string): Stored | undefined {
    const raw = this.d.kvGet(KEY + session)
    if (raw === undefined) return undefined
    try {
      const o = JSON.parse(raw) as Partial<Stored>
      if (typeof o.thread === 'string' && typeof o.text === 'string' && typeof o.at === 'number')
        return {
          earlier: Array.isArray(o.earlier) ? o.earlier.filter(isOwed).map(stripped) : [],
          thread: o.thread,
          text: o.text,
          at: o.at,
          first: typeof o.first === 'number' ? o.first : o.at,
          heardAt: typeof o.heardAt === 'number' ? o.heardAt : o.at,
          ...(typeof o.seen === 'number' ? { seen: o.seen } : {}),
        }
    } catch {
      // unreadable: still owed, with no words
    }
    return { thread: session, text: '', at: 0, first: 0, heardAt: 0, earlier: [] }
  }

  private write(session: string, o: Stored): string {
    // Two replies can carry the same words and reach the hub in the same millisecond.
    const written = JSON.stringify({ ...o, revision: newUlid() })
    this.d.kvSet(KEY + session, written)
    return written
  }
}

function isOwed(o: unknown): o is Owed {
  const r = o as Partial<Owed> | null
  return !!r && typeof r.thread === 'string' && typeof r.text === 'string' && typeof r.at === 'number'
}

function stripped(o: Owed): Owed {
  return {
    thread: o.thread,
    text: o.text,
    at: o.at,
    first: typeof o.first === 'number' ? o.first : o.at,
    heardAt: typeof o.heardAt === 'number' ? o.heardAt : o.at,
    ...(typeof o.seen === 'number' ? { seen: o.seen } : {}),
  }
}

/**
 * A turn ended at `endedAt` (NaN: unknown, so everything owed is that turn's): the latest reply made at or before it is paid, and the
 * replies after it belong to later turns and stay owed. Undefined when the end is from before every owed reply (an earlier turn's).
 */
function splitAt(owed: Stored, endedAt: number, polled = false): { payee: Owed; rest: Owed[] } | undefined {
  const all = [...owed.earlier, stripped(owed)]
  let cut = all.length
  if (Number.isFinite(endedAt)) {
    if (polled) {
      // From a workers.json snapshot, a last_turn_at a reply already sat after when it was taken is no evidence that its turn ended:
      // only the leading run of replies it can be the end of counts.
      cut = 0
      while (cut < all.length && (all[cut] as Owed).at <= endedAt && (all[cut] as Owed).seen !== endedAt) cut++
    } else {
      // A supervisor event is the turn's own end: the cut falls after the LAST reply stamped at or before it, so a reply a clock step
      // stamped later but that came earlier is carried with the turn, and the turn's own last reply is the one paid.
      cut = all.reduce((last, r, i) => (r.at <= endedAt ? i + 1 : last), 0)
    }
  }
  if (cut === 0) return undefined
  // the payee is the last reply of the ended turn; any older replies of it go with it
  return { payee: all[cut - 1] as Owed, rest: all.slice(cut) }
}
