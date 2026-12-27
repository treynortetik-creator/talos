// A message a thread's own session did not take is PARKED, not given to Main (owner, 12-15: "no more main picking up threads that don't
// get responded to ... give me the option, like a button, to have main pick it up"). The route row stays unclaimed (the session can still
// claim it: it keeps its wake file and `read_inbound` returns it), a `route_offers` row says it is parked, and ONE reconciler (tick + resume +
// every park) owns the cards: a thread's parked messages have exactly one pending card, for exactly the ids it lists. A change of that set
// is a NEW card and the old one is superseded. Nothing here reaches Main by itself: only a tap does (the owner's own signed `card.resolve`
// in the app, never a notification, never an agent; modelled on session-error-cards.ts).
//
// Crash safety, step by step:
//   park       one synchronous insert (store.park). Before it: still routed (the next start parks it). After it: parked.
//   card       made by the reconciler; a card whose send failed is retried on the next look; a card sent but not recorded is found by its ids.
//   tap        `taken_at` is stamped first (synchronous); then, per message in order, the claim (with its main_handover row, router.claimLate), then the
//              hand-over. A stop after the stamp: the next start finds a stamped, unclaimed row and finishes it. A stop after the claim: the
//              main_handover row repeats it (REDELIVER, as for any late hand-over). The offer row is deleted with the hand-over row, never earlier.
//   decision   a tap the ledger recorded but nothing acted on (stopped between) is acted on at the next look, from the card's own resolution.
import { createHash } from 'node:crypto'
import {
  bindingFrom,
  Card,
  type CardBinding,
  type CardT,
  clipUnits,
  type ErrorCodeT,
  newId,
  payloadHash,
  type StatusWaitingT,
  standsAlone,
  supervisorFresh,
  ThreadId,
  validateCard,
  WORKER_LIVE_STATES,
  type WorkersFileT,
} from '@talos-app/protocol'
import type { LedgerRow } from '../cards-ledger.ts'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { cardCreateFrame, cardUpdateFrame } from '../frames-out.ts'
import type { Notification } from '../notify.ts'
import { folderIsBack, goneFolder } from '../sdk-thread/folder-gone.ts'
import { BridgeStopping, isStopping } from '../stopping.ts'
import { assertFrameFits, RelayRejectedError } from '../transport.ts'
import { offerReason } from '../worker/busy-line.ts'
import { CARD_TAP_LIMIT_MS, type OfferRow, type RouteRow, type WorkerStore } from '../worker/store.ts'
import { deafStatus } from './deaf.ts'
import { sayOnce } from './handover-retry.ts'
import type { Decision } from './reach.ts'
import { failureReason } from './reasons.ts'
import { startWhy } from './start-why.ts'
import * as W from './thread-offer-words.ts'
import { shownLine } from './update-resend.ts'

/** How long a card stays on the owner's screen; then it ends and the messages stay parked, as after Keep waiting. */
export const OFFER_EXPIRY_MS = 24 * 60 * 60 * 1000
/** A hand-over row that cannot be written is tried at most this many times by the look: the first a few seconds after the failure, each later one waiting this much longer than the last. */
const TAKE_RETRIES = 5
const TAKE_RETRY_BACKOFF_MS = 30_000
const FIRST_RETRY_MS = 5_000
/** After the relay refuses an offer card its messages wait this long for the next one: twice as long after each refusal, up to the limit. */
const REFUSED_WAIT_MS = 30_000
const REFUSED_WAIT_MAX_MS = 60 * 60 * 1000
/** At most this many messages on one card (a card holds twelve fields). */
const CHUNK = 10

/** Owner notification kinds a worker can take. Hooks, digests, shares and backlog stay with main. */
export const WORKER_KINDS = new Set(['text', 'file'])

/**
 * What is parked for the owner instead of going to Main: the owner's own messages and the owner's taps on a worker's card. Every other kind
 * (a schedule run, a fleet job, a hand-off) keeps the automatic hand-over; a wake is dropped with a report (router.ts).
 */
export const parkable = (n: Notification): boolean =>
  (n.meta.trust === 'owner' && WORKER_KINDS.has(n.meta.kind ?? '')) ||
  // an owner's answer on a card; not the notice that a card expired (the owner answered nothing: it is handled as before)
  (n.meta.kind === 'card_action' && n.meta.card_action !== 'expired')

/** Why a session did not take a message, for its card: the folder its start did not find (while there is still none), why else it did not start, else the reason code (`code`, or the failure's own). */
export function failedWhy(
  r: { ctx: BridgeContext; workers: { read(): WorkersFileT | null } },
  thread: string,
  code?: ErrorCodeT,
): W.OfferReason {
  const e = r.workers.read()?.threads[thread]
  const folder = goneFolder(e)
  if (e && folder !== null && !folderIsBack(r.ctx, thread, e)) return W.folderReason(folder)
  if (folder === null && e?.state === 'failed' && e.error?.code === 'start_failed')
    return W.startReason(startWhy(e.error.detail))
  // a screen the supervisor flagged as one Talos does not type into names Restart, as it does for a message that waited out its claim time
  return offerReason(r.workers.read(), thread, W.codeReason(code ?? (e ? failureReason(e) : 'worker_unavailable')))
}

/** A card of this offer (the `config` kind, told apart by its payload, like the session-error card). */
export function isThreadOfferCard(binding: Pick<CardBinding, 'kind' | 'payload'>): boolean {
  if (binding.kind !== 'config') return false
  const p = binding.payload as Record<string, unknown> | null | undefined
  return typeof p === 'object' && p !== null && typeof p.thread_offer === 'object' && p.thread_offer !== null
}

type Act = 'take' | 'keep' | 'drop'
type Payload = { thread: string; lead: string; reason: string; ids: string[]; other: 'keep' | 'drop' }

function payloadOf(binding: Pick<CardBinding, 'payload'>): Payload | undefined {
  const p = (binding.payload as { thread_offer?: Record<string, unknown> } | undefined)?.thread_offer
  if (!p) return undefined
  if (
    typeof p.thread !== 'string' ||
    typeof p.lead !== 'string' ||
    typeof p.reason !== 'string' ||
    !Array.isArray(p.ids) ||
    !p.ids.every((i) => typeof i === 'string') ||
    (p.other !== 'keep' && p.other !== 'drop')
  )
    return undefined
  return { thread: p.thread, lead: p.lead, reason: p.reason, ids: p.ids as string[], other: p.other }
}

type Group = { thread: string; lead: string; ids: string[]; reason: string; cardTap: boolean }
/** One thread's parked messages as the line shows them, with the ids a take of that line acts on (in message order). */
export type WaitingList = StatusWaitingT & { ids: string[] }
/** `failed`: the taken ones whose hand-over to Main threw (a stop is not one); Talos tries those again by itself. */
export type TakeResult = { taken: string[]; answered: string[]; gone: string[]; failed: string[] }

export type OfferDeps = {
  store: WorkerStore
  /** Where the owner sent a message (a sub-thread answered by its parent's lead is shown in the sub-thread). */
  shownIn(n: Notification, lead: string): string
  /** The router's own claim of a parked message for Main (with its hand-over row, in the same synchronous step). False: someone has it. */
  claimForMain(id: string): boolean
  /** Hands a claimed message to Main (point, emit, hand-over row cleared, notice). `notice`: this one says "Main is taking it, as you asked". */
  handOver(row: RouteRow, reason: string, notice: boolean): Promise<void>
  /** Repeats a hand-over whose `main_handover` row is left (the router's own repeat, as a start makes it). False: none was started (one is still running, or the row is not for a repeat). */
  redeliver(row: RouteRow, seen: Set<number>): boolean
  /** A worker's card whose decision will never reach the worker: its card ends as "nothing ran" (inbound.cardNotDelivered). */
  cardUndelivered(cardId: string): void
  reach(thread: string): Decision
  switching(thread: string): boolean
  wake(thread: string): void
  /** The files of a message copied into the thread's inbox (throws when they cannot be). */
  place(n: Notification, thread: string): Notification
  /** A parked message has no deadline timer and no switch-hold memory (the router forgets them). */
  forget(id: string): void
  syncLines(): void
}

export class ThreadOffers {
  private running: Promise<void> | undefined
  private again = false
  private chain: Promise<unknown> = Promise.resolve()
  private readonly handling = new Set<string>()
  /** The takes (by their stamp) whose "Main is taking it, as you asked" is already said. */
  /** Shared with the router's start (resume), so a take is told "as you asked" once per start, whichever path repeats its messages. */
  readonly noticed = new Set<number>()
  /** Takes being handed to Main right now: their offer row is kept, as it may be the only record of the take (`sweep`). */
  private readonly handing = new Set<string>()
  /** The first look of this start has looked for takes whose hand-over row was never written. */
  private recovered = false
  /**
   * Failed hand-overs whose `main_handover` row was never written, by message id: how many times the row was tried and when the next may be.
   * In memory: the next start finds them again (finishLostTakes). `told`: the owner has heard that this one failed.
   */
  private readonly failedTakes = new Map<string, { tries: number; next: number; given?: boolean; told?: boolean }>()
  /** Messages whose last offer card the relay refused, by id: how many in a row, and when the next card may be made. In memory: a start tries at once. */
  private readonly refusals = new Map<string, { tries: number; next: number }>()

  constructor(
    private readonly ctx: BridgeContext,
    private readonly d: OfferDeps,
  ) {}

  /** Resolves when no look is running (tests; a stopping bridge). */
  async offersIdle(): Promise<void> {
    while (this.running) await this.running
  }

  /** One look at every parked message and every card, now or as soon as the running one ends. Never rejects. */
  reconcile(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    const run = (async () => {
      do {
        this.again = false
        try {
          await this.pass()
        } catch (e) {
          if (!isStopping(e)) this.ctx.log.warn('thread offers not reconciled', { error: (e as Error).message })
        }
      } while (this.again && !this.ctx.closing)
    })().finally(() => {
      this.running = undefined
    })
    this.running = run
    return run
  }

  /** Parks an unclaimed routed message. True when this call parked it. Nothing else happens to the route: no claim, no timer. */
  park(row: RouteRow, reason: string): boolean {
    const took = this.d.store.park(row.message_id, row.thread_id, reason, this.ctx.clock.now())
    this.d.forget(row.message_id)
    if (took) {
      this.ctx.log.info('message parked for the owner', { thread: row.thread_id, reason: W.logReason(reason) })
      this.d.syncLines()
      void this.reconcile()
    }
    return took
  }

  // ---- the look -------------------------------------------------------------------------------------------------------

  private async pass(): Promise<void> {
    await this.finishLostTakes()
    this.sweep()
    await this.settleDecided()
    await this.completeTakes()
    this.retryTakes()
    await this.cards()
  }

  /**
   * The first look after a start (1760): a take whose claim for Main stands but whose `main_handover` row was never written (its insert threw,
   * then the hand-over failed and the bridge stopped before the retry list, which is in memory, was used). Its offer row is still there, so
   * Main has not got it. Each one is put in `failedTakes`, due now: that keeps `sweep` from dropping it, and `retryTakes` (this same look)
   * writes the row and starts the router's own repeat, as for a failure in this run. Only once per
   * start, and after any take already in flight. Never a worker's claim, never a message whose offer is gone (Main has it), never one with a
   * row (resume repeats those). A double fault (the row insert failed AND a crash, or a failed `endMainHandover` after Main's emit) can
   * repeat a message Main already has: a duplicate rather than a loss, as for any late hand-over (router.claimLate).
   */
  private async finishLostTakes(): Promise<void> {
    if (this.recovered) return
    this.recovered = true
    await this.chain
    if (this.ctx.closing) return
    const { store } = this.d
    const now = this.ctx.clock.now()
    for (const o of store.allOffers()) {
      const id = o.message_id
      if (o.taken_at === null || store.claimedBy(id) !== 'main' || store.hasMainHandover(id) || !store.route(id))
        continue
      if (!this.failedTakes.has(id)) this.failedTakes.set(id, { tries: 0, next: now })
    }
  }

  /** What changed in the store since the last look: answered by the session, gone, a card tap parked too long. */
  private sweep(): void {
    const { store } = this.d
    const now = this.ctx.clock.now()
    for (const o of store.allOffers()) {
      const route = store.route(o.message_id)
      const by = store.claimedBy(o.message_id)
      if (!route || by?.startsWith('worker:')) {
        store.dropOffer(o.message_id)
        continue
      }
      if (by === 'main') {
        // main has it and its hand-over is finished (a row still there is the next start's to repeat)
        // (one whose hand-over failed before its row was written is still the owner's to be repeated: retryTakes writes the row again)
        // (nor one whose hand-over is still running with no row: dropping the offer would lose the message if the bridge stopped now)
        if (
          !store.hasMainHandover(o.message_id) &&
          !this.failedTakes.has(o.message_id) &&
          !this.handing.has(o.message_id)
        )
          store.dropOffer(o.message_id)
        continue
      }
      if (
        route.notification.meta.kind === 'card_action' &&
        o.taken_at === null &&
        // from when it came in, not only from when it was parked: a Mac that was off parks a tap long after it was made
        now - Math.min(o.offered_at, route.woke_at) >= CARD_TAP_LIMIT_MS
      ) {
        // never to the session after a day: claimed as settled (it can no longer be read), its card ends as "nothing ran"
        if (store.supersede(o.message_id, o.thread_id, now, 'too_old')) {
          store.dropOffer(o.message_id)
          if (route.notification.meta.card_id) this.d.cardUndelivered(route.notification.meta.card_id)
          if (o.card_id) void this.endPending(o.card_id, false, W.RESULT.tooOld, true)
        }
      }
    }
  }

  /** A tap the ledger recorded and nothing acted on (stopped between): acted on now, from the card's own resolution. */
  private async settleDecided(): Promise<void> {
    for (const row of this.ctx.ledger.list('resolved')) {
      if (row.actor !== 'bridge' || !isThreadOfferCard(row.binding) || this.handling.has(row.id)) continue
      const action = row.resolution?.action
      if (action !== 'primary' && action !== 'kill') continue
      await this.apply(row, action, 'card.resolve')
    }
  }

  /** Messages the owner chose to hand to Main whose hand-over never began (a stop right after the tap): handed over now, once. */
  private async completeTakes(): Promise<void> {
    const ids = this.d.store
      .allOffers()
      .filter((o) => o.taken_at !== null && this.d.store.claimedBy(o.message_id) === undefined)
      .map((o) => o.message_id)
    if (ids.length) await this.take(ids)
  }

  // ---- taking -------------------------------------------------------------------------------------------------------------

  /**
   * Hands these parked messages to Main, in message order, each exactly once. The stamp is the first synchronous step; the claim is the guard
   * (a replayed tap finds it taken). One take at a time, so a replay waits for the one in flight and then finds nothing left to do.
   */
  take(ids: readonly string[]): Promise<TakeResult> {
    const run = this.chain.then(() => this.doTake(ids))
    this.chain = run.catch(() => {})
    return run
  }

  private async doTake(ids: readonly string[]): Promise<TakeResult> {
    const { store } = this.d
    const out: TakeResult = { taken: [], answered: [], gone: [], failed: [] }
    const want = new Set(ids)
    const stamped = store.stampTaken(ids, this.ctx.clock.now())
    for (const id of want) {
      if (stamped.includes(id)) continue
      const by = store.claimedBy(id)
      if (by?.startsWith('worker:')) out.answered.push(id)
      else if (by === 'main')
        out.taken.push(id) // an earlier tap, or a repeat of this one: Main has it (or its hand-over row repeats it)
      else if (!store.route(id)) out.gone.push(id)
    }
    const failed: string[] = []
    for (const id of stamped) {
      const row = store.route(id)
      const offer = store.offer(id)
      if (!row || !offer) {
        out.gone.push(id)
        continue
      }
      if (!this.d.claimForMain(id)) {
        const by = store.claimedBy(id)
        if (by?.startsWith('worker:')) {
          store.dropOffer(id)
          out.answered.push(id)
        } else if (by === undefined && this.ctx.closing) {
          // refused only because the bridge is stopping: nobody has it. Not "someone else has it": the stamp stays, the card stays as the
          // owner left it, and the next start hands it over and says so
          throw new BridgeStopping()
        }
        continue // main has it (a take in flight or finished): nothing more here
      }
      out.taken.push(id)
      const stamp = offer.taken_at ?? 0
      this.handing.add(id) // no look can run between the claim and this: both are in one synchronous step
      try {
        await this.d.handOver(row, offer.reason, !this.noticed.has(stamp))
        this.noticed.add(stamp)
      } catch (e) {
        if (isStopping(e)) throw e // a stop is finished by the next start, as ever (`handing` keeps the offer for it)
        const undelivered = this.noteFailedTake(id, e as Error)
        if (undelivered) out.failed.push(id)
        else this.noticed.add(stamp) // it got there, only what came after failed
        if (undelivered === 'new') failed.push(id)
      }
      this.handing.delete(id)
    }
    // one plain line for the whole take, once: the retries below say nothing more
    if (failed.length > 0) this.sayTakeFailed(stamped[0] as string, failed)
    return out
  }

  /**
   * A hand-over that threw for a reason of its own (not a stop). While its `main_handover` row stands, Main has not got the message: the
   * router tries it again by itself (handover-retry.ts); one whose row was never written is remembered here (`retryTakes`). Delivery decides, not the hand-over row (it may not have been written):
   * a delivered message has its offer row deleted with the row, so an offer still there means Main has not got it. 'new': tell the owner;
   * 'again': already in the list; false: it got there.
   */
  private noteFailedTake(id: string, e: Error): 'new' | 'again' | false {
    this.ctx.log.warn('hand-over to Main failed', { error: e.message })
    if (!this.d.store.offer(id)) return false
    if (this.d.store.hasMainHandover(id)) return 'new'
    if (this.failedTakes.has(id)) return 'again'
    this.failedTakes.set(id, { tries: 0, next: this.ctx.clock.now() + FIRST_RETRY_MS })
    return 'new'
  }

  private sayTakeFailed(firstId: string, ids: string[]): void {
    const lead = this.d.store.route(firstId)
    if (!lead) return
    const { ctx } = this
    const shown = this.d.shownIn(lead.notification, lead.thread_id)
    const told = (yes: boolean) => {
      for (const id of ids) {
        const f = this.failedTakes.get(id)
        if (f) f.told = yes
      }
    }
    // not told: the router says it at a later failure
    sayOnce(ctx, this.d.store, ids, W.handOverFailed(ids.length), shown, told).catch((e) =>
      ctx.log.warn('hand-over failure line not posted', { error: (e as Error).message }),
    )
  }

  /**
   * The failed hand-overs with no `main_handover` row: the row is written again and the repeat a start makes for a leftover row is started
   * (router.redeliver), so Main still gets each message once. From then on the message is the router's to try again (handover-retry.ts).
   * A message Main has, or that is gone, leaves the list.
   */
  private retryTakes(): void {
    if (this.failedTakes.size === 0 || this.ctx.closing) return
    const { store } = this.d
    const now = this.ctx.clock.now()
    for (const [id, f] of this.failedTakes) {
      const row = store.route(id)
      // Main has it (or it was given up) once the offer row is gone with the hand-over row
      if (!row || store.claimedBy(id) !== 'main' || !store.offer(id)) {
        this.failedTakes.delete(id)
        continue
      }
      // given up on the row insert: stays listed (so sweep keeps its offer row for the next start's finishLostTakes), never tried again here
      if (f.given) continue
      if (now < f.next) continue
      try {
        store.beginMainHandover(id, now) // the repeat needs the row (and counts its failures on it)
        if (f.told) store.markHandoverTold([id], now)
      } catch (e) {
        this.ctx.log.warn('main hand-over not recorded', { error: (e as Error).message })
        // a failed insert is a try too: without it the look repeats for ever and the owner never hears it was given up
        f.tries++
        f.next = now + TAKE_RETRY_BACKOFF_MS * f.tries
        if (f.tries >= TAKE_RETRIES) {
          f.given = true
          postSystemNotice(this.ctx, W.handOverGivenUp, {
            thread: threadRef(this.ctx, this.d.shownIn(row.notification, row.thread_id)),
          }).catch((err) => this.ctx.log.warn('hand-over notice not posted', { error: (err as Error).message }))
        }
        continue
      }
      this.failedTakes.delete(id)
      this.d.redeliver(row, this.noticed)
    }
  }

  /**
   * The notice for a hand-over a stop cut short, repeated by the next start. A message whose offer row is stamped (the owner asked) gets
   * "Main is taking it, as you asked" once for the whole take (`seen` holds the stamps already noticed); a leftover of an older build has no
   * offer row, the owner never asked, and it keeps the old wording (undefined). The answer is taken when the notice is about to be posted,
   * after Main has the message (the offer row is gone by then, so the stamp is read now): a repeat that fails leaves the line to the next.
   */
  redeliveryNotice(id: string, seen: Set<number>): (() => 'notice' | 'quiet') | undefined {
    const at = this.d.store.offer(id)?.taken_at
    if (at === null || at === undefined) return undefined
    return () => {
      if (seen.has(at)) return 'quiet'
      seen.add(at)
      return 'notice'
    }
  }

  // ---- the line in the thread ---------------------------------------------------------------------------------------------

  /**
   * Every thread's parked messages (kept ones too: Keep waiting only closes the card), by the thread that leads them: what the persistent
   * line "N messages waiting · Have Main take it" shows. A message the owner already sent to Main (its take began) or the session read is not in it.
   */
  waitingLists(): Map<string, WaitingList> {
    const { store } = this.d
    const out = new Map<string, WaitingList>()
    for (const o of store.allOffers()) {
      if (o.taken_at !== null || !store.route(o.message_id) || store.claimedBy(o.message_id) !== undefined) continue
      const w = out.get(o.thread_id)
      if (w) {
        w.ids.push(o.message_id)
        w.count = w.ids.length
        if (o.offered_at < Date.parse(w.oldest_at)) w.oldest_at = new Date(o.offered_at).toISOString()
      } else
        out.set(o.thread_id, {
          count: 1,
          ids: [o.message_id],
          ids_hash: '',
          oldest_at: new Date(o.offered_at).toISOString(),
        })
    }
    for (const w of out.values()) w.ids_hash = hashIds(w.ids)
    return out
  }

  /**
   * The owner's tap on the line: the SAME take as the card's primary button, for the thread's parked messages now, but only when they are
   * the ones the owner saw (`idsHash` is the line's). A list that changed since is refused, so a tap can never hand over a message the owner
   * has not seen. The pending card of the old list is then retired by the next look.
   */
  takeFromLine(lead: string, idsHash: string): { ok: boolean; text: string; done?: Promise<void> } {
    const now = this.notMains(lead) ? undefined : this.waitingLists().get(lead)
    if (!now || now.ids_hash !== idsHash) return { ok: false, text: W.RESULT.listChanged }
    // Accepted once the stamp is written (one synchronous step, crash-safe: the next start finishes a stamped take). The hand-overs wait for
    // Main in the background, so the app's wait for an answer never depends on how slow Main is. `done` never rejects.
    const stamped = this.d.store.stampTaken(now.ids, this.ctx.clock.now())
    if (stamped.length === 0) return { ok: false, text: W.RESULT.gone }
    const done = this.take(now.ids)
      .then(() => this.reconcile())
      .catch((e) => {
        if (!isStopping(e)) this.ctx.log.warn('waiting line take failed', { error: (e as Error).message })
      })
    return { ok: true, text: W.RESULT.taking(stamped.length), done }
  }

  // ---- the owner's answer ---------------------------------------------------------------------------------------------------

  /** The owner answered (inbound has checked the tap and moved the ledger). Only a signed tap in the app does anything. */
  async onResolved(row: LedgerRow, action: 'primary' | 'kill' | 'revise', via: string): Promise<void> {
    if (!payloadOf(row.binding) || action === 'revise')
      return this.end(row, false, W.RESULT.failed('that card is not readable'))
    if (via !== 'card.resolve') return this.end(row, false, W.RESULT.notFromHere, true)
    await this.apply(row, action, via)
  }

  private async apply(row: LedgerRow, action: 'primary' | 'kill', _via: string): Promise<void> {
    const p = payloadOf(row.binding)
    if (!p) return this.end(row, false, W.RESULT.failed('that card is not readable'))
    const act: Act = action === 'primary' ? 'take' : p.other
    const name = threadRef(this.ctx, p.lead).name
    const { store } = this.d
    this.handling.add(row.id)
    try {
      if (act !== 'take') {
        // a message whose take already began (from the thread's line) is Main's now: neither kept nor dropped, and the card says so
        const begun = p.ids.filter((id) => store.offer(id)?.taken_at != null || store.claimedBy(id) === 'main')
        const rest = p.ids.filter((id) => !begun.includes(id))
        const live = rest.filter((id) => this.stillParked(id))
        if (act === 'keep') store.markKept(rest, this.ctx.clock.now())
        else for (const id of rest) this.dropOne(id)
        if (begun.length) return await this.end(row, true, W.RESULT.alreadyTaking(begun.length))
        if (act === 'keep' && live.length) return await this.end(row, true, W.RESULT.keep(name))
        // a message that had left the card before the tap (sent again, moved to another thread, read) was neither kept nor dropped
        const parts = this.outcomes(p)
        const did = act === 'drop' && parts.some((o) => o.what === 'dropped')
        return await this.end(row, did, W.outcome(parts), !did)
      }
      const r = await this.take(p.ids)
      const sent = r.taken.length - r.failed.length
      if (r.failed.length && sent === 0) return await this.end(row, false, W.RESULT.notYet(r.failed.length))
      const parts = this.outcomes(p)
      const did = parts.some((o) => o.what === 'taken') || allHandled(parts)
      return await this.end(row, did, W.outcome(parts), !did)
    } finally {
      this.handling.delete(row.id)
    }
  }

  /** Drop it: the message is settled as the session's own, unread (nobody gets it), and its offer goes. A card tap's own card ends as "nothing ran". */
  private dropOne(id: string): void {
    const { store } = this.d
    const route = store.route(id)
    const offer = store.offer(id)
    if (!route || !offer || offer.taken_at !== null) return
    if (!store.supersede(id, route.thread_id, this.ctx.clock.now(), 'dropped')) return // the session read it first
    store.dropOffer(id)
    this.d.syncLines()
    if (route.notification.meta.kind === 'card_action' && route.notification.meta.card_id)
      this.d.cardUndelivered(route.notification.meta.card_id)
  }

  // ---- the cards --------------------------------------------------------------------------------------------------------------

  private groups(offers: OfferRow[]): Group[] {
    const { store } = this.d
    const out: Group[] = []
    const byShown = new Map<string, { lead: string; rows: OfferRow[] }>()
    for (const o of offers) {
      if (o.taken_at !== null) continue
      const r = store.route(o.message_id)
      if (!r || store.claimedBy(o.message_id) !== undefined) continue
      const shown = this.d.shownIn(r.notification, r.thread_id)
      if (r.notification.meta.kind === 'card_action') {
        out.push({ thread: shown, lead: r.thread_id, ids: [o.message_id], reason: o.reason, cardTap: true })
        continue
      }
      const g = byShown.get(shown) ?? { lead: r.thread_id, rows: [] }
      g.rows.push(o)
      byShown.set(shown, g)
    }
    for (const [thread, g] of byShown) {
      for (let i = 0; i < g.rows.length; i += CHUNK) {
        const rows = g.rows.slice(i, i + CHUNK)
        // a reason after which waiting can never work decides the card; else the newest one's
        const hard = rows.find((r) => W.waitingCannotWork(r.reason))
        out.push({
          thread,
          lead: g.lead,
          ids: rows.map((r) => r.message_id),
          reason: (hard ?? rows[rows.length - 1])?.reason ?? 'deadline',
          cardTap: false,
        })
      }
    }
    return out
  }

  private async cards(): Promise<void> {
    const { store } = this.d
    const { ctx } = this
    const now = ctx.clock.now()
    // A card that ran out is a Keep waiting: its messages stay parked and get no new card. Except a message that can never be waited for
    // (switched off, files): its own session can never read it, and an app without the waiting line has no other way to find it, so it is
    // offered again with a new card (below), every day, until the owner takes or drops it.
    for (const o of store.allOffers()) {
      if (!o.card_id || o.kept_at !== null || o.taken_at !== null || W.waitingCannotWork(o.reason)) continue
      if (ctx.ledger.get(o.card_id)?.state === 'expired') store.markKept([o.message_id], now)
    }
    for (const id of this.refusals.keys()) if (!store.offer(id)) this.refusals.delete(id)
    const pending = ctx.ledger.list('pending').filter((r) => r.actor === 'bridge' && isThreadOfferCard(r.binding))
    const used = new Set<string>()
    let missing = false // a card that could not be made now: the cards it replaces stay until it is
    const waiting = new Set<string>() // messages whose next card waits after a refusal: only an older card that lists one of them stays
    for (const g of this.groups(store.allOffers())) {
      // Main is Claude and never answers in another agent's thread, nor in a project: the messages wait, and a line in the thread says so
      if (this.notMains(g.lead)) {
        this.plainOnce(g, threadRef(ctx, g.lead).name)
        continue
      }
      // a card whose lines are not the messages as they are now (the owner edited one, waiting-messages.ts) is replaced: what is read is what goes
      const lines = g.cardTap ? undefined : this.fields(g).map((f) => f.value)
      const match = pending.find(
        (c) =>
          !used.has(c.id) &&
          sameGroup(payloadOf(c.binding), g) &&
          (!lines || lines.every((l, i) => c.binding.fields[i]?.value === l)),
      )
      if (match) {
        used.add(match.id)
        // a card sent whose record was lost in a stop: its ids are the group's, so it is the group's card (one refused since `pending` was
        // read is not: its messages are offered again later)
        if (ctx.ledger.get(match.id)?.state === 'pending' && g.ids.some((id) => store.offer(id)?.card_id !== match.id))
          store.setOfferCard(g.ids, match.id)
        continue
      }
      // every message of it was decided as Keep waiting: no card until another one parks. Not where waiting can never work: however the row came
      // to be kept (an older version left some so), the owner is offered Main or Drop it, and the new card forgets the old Keep waiting
      if (!W.waitingCannotWork(g.reason) && g.ids.every((id) => store.offer(id)?.kept_at != null)) continue
      // the relay refused the last card for every one of these: not asked again yet (a newly parked message makes a new card at once)
      if (g.ids.every((id) => (this.refusals.get(id)?.next ?? 0) > ctx.clock.now())) {
        for (const id of g.ids) waiting.add(id)
        continue
      }
      const made = await this.make(g)
      if (!made) {
        missing = true
        continue
      }
      used.add(made.id)
      store.setOfferCard(g.ids, made.id)
    }
    if (missing) return
    for (const c of pending) {
      if (used.has(c.id) || payloadOf(c.binding)?.ids.some((id) => waiting.has(id))) continue
      await this.retire(c)
    }
  }

  /**
   * The relay refused this card after it was queued (card-expiry.ts, `retire`): the owner never saw it, so it did not run out and nobody chose
   * Keep waiting. Its messages are free, and are offered again after a wait. A card the owner answered was seen: nothing changes.
   */
  cardRefused(id: string): void {
    const row = this.ctx.ledger.get(id)
    if (!row || (row.state !== 'pending' && row.state !== 'expired')) return
    const ids = payloadOf(row.binding)?.ids
    if (!ids) return
    // an older card, already replaced by a newer one, says nothing about the newer one
    if (row.state === 'pending' || ids.some((m) => this.d.store.offer(m)?.card_id === id)) this.noteRefused(ids)
    this.d.store.freeOfferCard(id)
  }

  /** One more refusal for these messages, counted together: a message that joined late waits as long as the rest. */
  private noteRefused(ids: readonly string[]): void {
    const tries = Math.max(0, ...ids.map((id) => this.refusals.get(id)?.tries ?? 0)) + 1
    const next = this.ctx.clock.now() + Math.min(REFUSED_WAIT_MS * 2 ** (tries - 1), REFUSED_WAIT_MAX_MS)
    for (const id of ids) this.refusals.set(id, { tries, next })
  }

  /** Another agent's thread, or a project: never Main's to answer. */
  private notMains(lead: string): boolean {
    return standsAlone(this.ctx.config.thread(lead))
  }

  /** Parked and nobody's yet: the card's tap can still act on it. */
  private stillParked(id: string): boolean {
    const { store } = this.d
    return store.offer(id) !== undefined && store.claimedBy(id) === undefined
  }

  /**
   * What became of each message of a card, counted, in the order the words name them. The claim alone does not say "answered": a message
   * retired for a copy (Retry), dropped or too old is claimed as its session's own too (store.supersede). And a message with no offer row
   * may still be waiting: it moved to its thread's new lead (store.rekey), which its route names.
   */
  private outcomes(p: Pick<Payload, 'ids'>): W.Outcome[] {
    const { store } = this.d
    const found = new Map<string, W.Outcome>()
    const add = (o: W.Outcome) => {
      const key = 'name' in o ? `${o.what}:${o.name}` : o.what
      const had = found.get(key)
      if (had) had.n++
      else found.set(key, o)
    }
    const nameOf = (thread: string) => threadRef(this.ctx, thread).name
    for (const id of p.ids) {
      const by = store.claimedBy(id)
      const route = store.route(id)
      if (by === 'main') add({ what: 'taken', n: 1 })
      else if (by !== undefined) {
        const retired = store.retiredAs(id)
        if (retired) add({ what: retired, n: 1 })
        else add({ what: 'answered', n: 1, name: nameOf(by.slice('worker:'.length)) })
      } else if (route) add({ what: 'waiting', n: 1, name: nameOf(route.thread_id) })
      else add({ what: 'gone', n: 1 })
    }
    const order: W.Outcome['what'][] = ['taken', 'answered', 'resent', 'waiting', 'dropped', 'too_old', 'gone']
    return [...found.values()].sort((a, b) => order.indexOf(a.what) - order.indexOf(b.what))
  }

  /** An older card of a changed set: its messages have all left it (answered, taken, sent again, moved, dropped) and it ends with the words; else a newer card replaces it. */
  private async retire(c: LedgerRow): Promise<void> {
    const p = payloadOf(c.binding)
    if (p?.ids.some((id) => this.stillParked(id))) return void (await this.supersedeCard(c.id))
    const parts = p ? this.outcomes(p) : []
    // the app shows a done card as "Changed" and hides the words: only for a card with nothing left to say about an unread message
    const done = allHandled(parts)
    await this.endPending(c.id, done, W.outcome(parts), !done)
  }

  private fields(g: Group): CardT['fields'] {
    return g.ids.map((id, i) => {
      const n = this.d.store.route(id)?.notification
      let value: string
      if (g.cardTap) {
        const title = n?.meta.card_id ? this.ctx.ledger.get(n.meta.card_id)?.binding.title : undefined
        value = clipUnits(title ? `Your answer on "${title}"` : 'Your answer on a card', 80)
      } else value = shownLine(n)
      return {
        key: `m${i + 1}`,
        label: g.cardTap ? 'Card' : `Message ${i + 1}`,
        value,
        editable: false,
        multiline: false,
      }
    })
  }

  /** One card for one group. Null when it could not be shown now (a failed send is tried again on the next look, a refused one after a wait; a card that can never be built says it in one plain line). */
  private async make(g: Group): Promise<CardT | null> {
    const { ctx } = this
    if (!ThreadId.safeParse(g.thread).success) return null
    const now = ctx.clock.now()
    const name = threadRef(ctx, g.lead).name
    const canWait = !g.cardTap && !W.waitingCannotWork(g.reason)
    const other = canWait ? 'keep' : 'drop'
    const parsed = Card.safeParse({
      id: newId('c'),
      thread_id: g.thread,
      kind: 'config' as const,
      title: W.title(name, g.reason, g.cardTap),
      summary: W.SUMMARY(g.ids.length, g.cardTap),
      destination: [{ label: 'Thread', value: clipUnits(name, 80) }],
      body: g.cardTap ? W.BODY.cardTap(name, g.reason) : W.BODY.message(name, g.ids.length, canWait, g.reason),
      body_format: 'plain' as const,
      fields: this.fields(g),
      attachments: [],
      primary_label: W.BUTTONS.take,
      kill_label: canWait ? W.BUTTONS.keep : W.BUTTONS.drop,
      allow_edit: false,
      allow_revise: false,
      risk: 'low' as const,
      origin: 'background' as const,
      payload: {
        v: 1,
        thread_offer: { thread: g.thread, lead: g.lead, reason: g.reason, ids: g.ids, primary: 'take', other },
      },
      payload_hash: `sha256:${'0'.repeat(64)}`,
      state: 'pending' as const,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + OFFER_EXPIRY_MS).toISOString(),
    })
    const never = (why: string) => {
      this.ctx.log.warn('thread offer card cannot be built', { why })
      return this.plainOnce(g, name)
    }
    if (!parsed.success) return never('shape')
    const card: CardT = parsed.data
    if (validateCard(card).length) return never('invalid')
    card.payload_hash = payloadHash(bindingFrom(card))
    try {
      assertFrameFits(cardCreateFrame(now, card))
    } catch {
      return never('size')
    }
    ctx.ledger.create(card, 'bridge')
    let acked: boolean
    try {
      acked = (await ctx.transport.sendDurable(cardCreateFrame(now, card))).state === 'acked'
    } catch (e) {
      if (e instanceof RelayRejectedError) this.noteRefused(g.ids)
      ctx.ledger.expire(card.id)
      ctx.expiry?.cancel(card.id)
      ctx.log.warn('thread offer card not sent', { error: (e as Error).message })
      return null
    }
    // refused by the relay while the send was still returning: the owner never saw it, so it is not these messages' card
    if (ctx.ledger.get(card.id)?.state === 'expired') return null
    if (acked) for (const id of g.ids) this.refusals.delete(id)
    ctx.expiry?.sync()
    return card
  }

  /**
   * The words for a group with no card: once, in the thread (never silent). Known by its oldest message, so another message that waits for the
   * same reason adds no second line. The line about a group named by all its messages is an earlier build's.
   */
  private plainOnce(g: Group, name: string): null {
    const key = `thread_offer_plain:${g.ids[0]}:${g.reason}`
    const { ctx } = this
    if (ctx.store.kvGet(key) !== undefined || ctx.store.kvGet(`thread_offer_plain:${g.ids.join(',')}:${g.reason}`))
      return null
    ctx.store.kvSet(key, String(ctx.clock.now()))
    postSystemNotice(ctx, W.plainLine(name, g.reason, g.cardTap), { thread: threadRef(ctx, g.thread) }).catch((e) =>
      ctx.log.warn('thread offer line not posted', { error: (e as Error).message }),
    )
    return null
  }

  /** Replaced by a newer card of a changed set: ends at once, so a tap on it can never act on a list the owner no longer sees. */
  private async supersedeCard(id: string): Promise<void> {
    const { ctx } = this
    if (!ctx.ledger.expire(id)) return
    ctx.expiry?.cancel(id)
    await ctx.transport
      .sendDurable(cardUpdateFrame(ctx.clock.now(), { card_id: id, state: 'expired', reason: 'superseded' }))
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }

  /** A pending card whose messages were answered or are gone: it ends with the words. */
  private async endPending(id: string, ok: boolean, text: string, nothingRan = false): Promise<void> {
    const { ctx } = this
    if (ctx.ledger.get(id)?.state !== 'pending' || !ctx.ledger.supersede(id)) return
    ctx.expiry?.cancel(id)
    await ctx.transport
      .sendDurable(
        cardUpdateFrame(ctx.clock.now(), {
          card_id: id,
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

  /** A tapped card ends (`nothingRan`: the card says nothing was done, so the app shows these words as the headline). */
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

  // ---- the session comes back ---------------------------------------------------------------------------------------------------

  /**
   * A thread with parked messages whose session is up and can take a pointer (no hold, not switching): its
   * wake file is written again ONCE for this recovery (store.rewakeEpisodeOnce, keyed by the thread and the session's id and start), so the
   * supervisor owes a fresh pointer: the old one was dropped at the claim deadline, which no longer hands anything to Main. A message
   * whose files could not be placed gets another try first.
   */
  rewake(file: WorkersFileT | null): void {
    const { ctx } = this
    const { store } = this.d
    const now = ctx.clock.now()
    if (!file || !supervisorFresh(file, now)) return
    // the newest parked message of each lead: a message parked later in the same session is a new reason for a fresh pointer
    const leads = new Map<string, string>()
    for (const o of store.allOffers()) if (o.taken_at === null) leads.set(o.thread_id, o.message_id)
    if (leads.size === 0) return
    const deaf = deafStatus(ctx.paths.home, now)
    for (const [lead, newest] of leads) {
      if (this.d.switching(lead) || this.d.reach(lead).to !== 'worker') continue
      const e = file.threads[lead]
      // only a session that is up can be pointed at again: a parked or stopped one is started by the owner's next message, never by this
      // A session in a turn cannot read it either: the recovery's one wake is kept for when the turn ends, so a message parked "because it was
      // busy" is pointed at again then (the same session id and start).
      if (!e || !WORKER_LIVE_STATES.includes(e.state) || e.state === 'busy') continue
      if (e.pointer_hold || e.needs_you || deaf?.get(lead)) continue
      const episode = `${e.session_id ?? ''}|${e.started_at ?? ''}|${newest}`
      if (!store.rewakeEpisodeOnce(lead, episode, now)) continue
      this.retryFiles(lead)
      this.d.wake(lead)
    }
  }

  private retryFiles(lead: string): void {
    const { store } = this.d
    for (const row of store.unclaimed(lead)) {
      if (!row.held_files || !store.offer(row.message_id)) continue
      try {
        store.releaseHeld(row.message_id, this.d.place(row.notification, lead))
      } catch (e) {
        this.ctx.log.warn('files still not placed in the thread inbox', { thread: lead, error: (e as Error).message })
      }
    }
  }
}

/** Every message of the card was read by a thread or is Main's: none was sent again, moved, dropped or lost. */
function allHandled(parts: readonly W.Outcome[]): boolean {
  return parts.length > 0 && parts.every((o) => o.what === 'taken' || o.what === 'answered')
}

/** A short digest of a list of message ids, in order: a changed list is a different hash. */
function hashIds(ids: readonly string[]): string {
  return createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 16)
}

function sameGroup(p: Payload | undefined, g: Group): boolean {
  return (
    !!p &&
    p.thread === g.thread &&
    p.reason === g.reason &&
    p.ids.length === g.ids.length &&
    p.ids.every((id, i) => id === g.ids[i])
  )
}
