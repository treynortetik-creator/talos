// The hub's routing table (docs/OPTION-C.md "Routing"). Every channel notification the live bridge would push into the main session
// passes through `route()`. For a thread that has its own session, an owner message (or a card action on a card that thread's worker
// raised) is held in history.sqlite instead, a wake file names it for the supervisor, and the worker fetches it with `read_inbound`. If
// nobody claims it in time, an OWNER message is parked and offered (thread-offers.ts: one card, "Have Main take it"), never given to main
// by itself; a schedule run or fleet job is claimed for main at the deadline. A message is never pushed to both: main is told after our claim.
import {
  AGENTS_MD_WORDING,
  CLAIM_DEADLINE_COLD_MS,
  CLAIM_DEADLINE_MS,
  type ErrorCodeT,
  HUB_FEATURE_SCHEDULES,
  leadThreadFor,
  projectOf,
  type SessionStateT,
  standsAlone,
  supervisorFresh,
  THREAD_SESSIONS_FEATURE,
  threadSessionMode,
  WORKER_LIVE_STATES,
  type WorkersFileT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { followStateFrame } from '../frames-out.ts'
import { keptForSession, type Notification } from '../notify.ts'
import { isShareAnswer } from '../page-share.ts'
import { handOver, workerFolder } from '../session-activity.ts'
import { BridgeStopping, isStopping, refuseWhenStopping } from '../stopping.ts'
import { dropWake, keepWake, recheckWake } from '../wake-me/drop.ts'
import { WakeMeStore } from '../wake-me/store.ts'
import { deadlineWhy, ownersMessage, WORKER_KINDS } from '../worker/busy-line.ts'
import { WorkersReader } from '../worker/files.ts'
import { FIRST_READ_LOOK_MS, inFirstRead } from '../worker/first-reads.ts'
import {
  cleanHandoffText,
  firstWords,
  HANDOFF_CLAIM_MS,
  HandoffLedger,
  handoffNotification,
  postHandoffRows,
  type StoredHandoff,
} from '../worker/handoff.ts'
import { placeFilesInInbox } from '../worker/inbox.ts'
import { type RouteRow, SupersededByMain, WorkerStore } from '../worker/store.ts'
import { settleWorkingRows, startRow } from '../worker/working-row.ts'
import { CLAIM_RETRY_MS, claimWithRow } from './claim-late.ts'
import { markRanInMain } from './deaf.ts'
import { logLateFallback, logThreadFallback } from './fallback-log.ts'
import { type Asked, fleetFallbackLine, postFallbackNotice } from './fallback-notice.ts'
import { FollowPublisher, tickFollow } from './follow-publisher.ts'
import { type GovernorReading, governorNow } from './governor.ts'
import { HandoverRetry } from './handover-retry.ts'
import { heldDeadline, tryHold } from './hold.ts'
import { type LinkedReturnDeps, leadGoneWhy, returnLinked } from './linked-return.ts'
import { syncWaiting } from './owner-waiting.ts'
import { ParkAll } from './park-all.ts'
import { wireQuiet } from './quiet-wiring.ts'
import { type Decision, fallbackFor, HubLiveNotes, reachThread } from './reach.ts'
import { failureReason, REASON_TEXT, wakeDropReason } from './reasons.ts'
import { debtReportFor } from './reply-debt-report.ts'
import { GoneWatch } from './rewake.ts'
import { keepSwitchStep, switchStep } from './switch-hold.ts'
import { errorCodeOf, type OfferReason } from './thread-offer-words.ts'
import { failedWhy, parkable, ThreadOffers } from './thread-offers.ts'
import { UnansweredReport } from './unanswered-report.ts'
import { UpdateResendCards } from './update-resend.ts'
import { writeThreadWake } from './wake-file.ts'
import { safeClaudeDir, WorkerContextFeed } from './worker-context.ts'
import { workersStatus } from './workers-status.ts'

export type Emit = (n: Notification) => Promise<void>

const forSession = (n: Notification) =>
  n.meta.kind === 'system' && n.meta.trust === 'system' && n.meta.for_session === 'thread'

export class ThreadRouter {
  private readonly gone = new GoneWatch(this.reach.bind(this), this.wake.bind(this), (thread) => this.switching(thread))
  readonly store: WorkerStore
  readonly workers: WorkersReader
  /** Messages the thread's session did not take, parked for the owner (thread-offers.ts). */
  readonly offers: ThreadOffers
  /** Messages whose deadline waited for a switch hold (router/switch-hold.ts). The route row keeps it too, for a restart (`keepSwitchStep`). */
  private readonly switchSeen = new Set<string>()
  readonly handoffs: HandoffLedger
  /** The agents' wake_me timers, read for `workers.status` (the Schedules service writes them). */
  private readonly wakes: WakeMeStore
  private timers = new Map<string, unknown>()
  /**
   * Messages main claimed for a fallback whose hand-over has not begun. `close()` (the first thing a stopping bridge does that
   * reaches the router) gives these claims back, so the next start routes or falls them back once; a claim that stayed would
   * make every later start skip a message nobody delivered. A claim leaves the set the moment its hand-over begins.
   */
  private readonly claiming = new Set<string>()
  /** Late hand-overs running now, a first one or a repeat: one at a time per message. */
  private readonly handing = new Set<string>()
  private readonly retries: HandoverRetry
  private delivering: Promise<void> = Promise.resolve()
  private lastStatusKey = ''
  private lastStatus: WorkersStatusT | undefined
  private readonly follow: FollowPublisher
  private readonly parkAll: ParkAll
  private relayListsFeature = false
  private readonly hubLive = new HubLiveNotes()
  private readonly contextFeed: WorkerContextFeed
  readonly sessionErrors: ReturnType<typeof wireQuiet>
  private readonly unanswered: UnansweredReport
  private readonly debts: ReturnType<typeof debtReportFor>
  /** Each thread's session as last seen (id, start time, pane), so a session that started since is noticed once. */
  private readonly sessionsSeen = new Map<string, string>()
  private readonly workerFeatures: (thread: string) => readonly string[] | undefined
  private readonly onCardUndelivered: (cardId: string, told?: false | 'unknown') => void
  /** When this router began (the bridge's clock): the Mac's update marker is accepted only if it was written before. Tests move it. */
  startedAt: number

  constructor(
    readonly ctx: BridgeContext,
    private readonly emit: Emit,
    opts: {
      store?: WorkerStore
      workers?: WorkersReader
      /** A card's decision was held for a worker and never acted on (main could not be told, or the worker stopped): the owner must hear it. */
      onCardUndelivered?: (cardId: string, told?: false | 'unknown') => void
      /** What the connected worker for a thread can do (undefined: none connected). The hub knows; tests may not have one. */
      workerFeatures?: (thread: string) => readonly string[] | undefined
    } = {},
  ) {
    this.startedAt = ctx.clock.now()
    this.parkAll = new ParkAll(ctx)
    this.follow = new FollowPublisher((n, rows) =>
      ctx.transport.sendEphemeral(followStateFrame(ctx.clock.now(), n, rows)),
    )
    ctx.workerHello = () => this.workers.refresh()
    ctx.updateResend = new UpdateResendCards(ctx, {
      held: (id) => this.store.resendable(id),
      route: (n) => this.route(n),
    })
    this.sessionErrors = wireQuiet(ctx, () => this.store, {
      held: (id) => this.store.resendable(id),
      store: () => this.store,
      decide: (n) => this.decide(n),
      routeRaw: (n, supersedes) => this.route(n, supersedes),
      workers: () => this.workers,
    })
    this.workerFeatures = opts.workerFeatures ?? (() => undefined)
    this.onCardUndelivered = opts.onCardUndelivered ?? (() => {})
    this.store = opts.store ?? new WorkerStore(ctx.store.db)
    this.workers = opts.workers ?? new WorkersReader(ctx.paths.home)
    this.handoffs = new HandoffLedger(ctx.store.db)
    this.unanswered = new UnansweredReport(ctx, this.store, this.onCardUndelivered, () => this.startedAt)
    this.debts = debtReportFor(ctx, this.store)
    const again = (row: RouteRow) => void this.redeliver(row, this.offers.noticed)
    this.retries = new HandoverRetry(ctx, this.store, this.shownIn.bind(this), again)
    ctx.seen.undelivered = (id) => this.retries.undelivered(id)
    this.offers = ctx.threadOffers = new ThreadOffers(ctx, {
      store: this.store,
      shownIn: (n, lead) => this.shownIn(n, lead),
      claimForMain: (id) => this.claimLate(id),
      handOver: (row, reason, notice) =>
        this.fallbackLate(
          row.notification,
          row.thread_id,
          errorCodeOf(reason),
          row.message_id,
          false,
          notice ? 'notice' : 'quiet',
        ),
      redeliver: (row, seen) => this.redeliver(row, seen),
      cardUndelivered: (id) => this.onCardUndelivered(id),
      reach: (thread) => this.reach(thread),
      switching: (thread) => this.switching(thread),
      wake: (thread) => this.wake(thread, 'message'),
      place: (n, thread) => this.place(n, thread),
      forget: (id) => this.forget(id),
      syncLines: () => this.syncLines(),
    })
    this.wakes = new WakeMeStore(ctx.store.db)
    this.contextFeed = new WorkerContextFeed({
      talosHome: ctx.paths.home,
      claudeDir: () => safeClaudeDir(ctx.env.userHome, ctx.env.claudeConfigDir),
      turnThread: (thread, lastTurnEnd) => this.store.turnThread(thread, lastTurnEnd),
    })
  }

  /** Why a lead cannot take a hand-off right now (plain words), or undefined when it can. */
  leadUnreachable(thread: string): string | undefined {
    const d = this.reach(thread)
    if (d.to !== 'fallback') return undefined
    return `That lead can't take it right now: ${REASON_TEXT[d.reason] ?? d.reason}.`
  }

  /**
   * Shows and delivers every recorded hand-off exactly once, one run at a time. Three steps, each remembered, so a crash
   * or a failure between them resumes instead of repeating: the thread row (its message id comes from the hand-off id, so
   * it can never be posted twice), then the route to the receiver (a lead holds it like an owner message, so `read_inbound`
   * returns it with trust=agent and the wake file names it; main is told), then the delivered mark. No deadline and no
   * fallback while it waits: main sent or wrote it itself, but a TASK nobody picks up in 15 minutes comes back to main.
   */
  deliverHandoffs(): Promise<void> {
    const run = this.delivering.then(() => this.deliverAllHandoffs())
    this.delivering = run.catch(() => {})
    return run
  }

  private async deliverAllHandoffs(): Promise<void> {
    const { ctx } = this
    for (const row of this.handoffs.undelivered()) {
      if (ctx.closing) return // the rest stay undelivered; the next start delivers each once
      const now = ctx.clock.now()
      try {
        await this.deliverHandoff(row, now)
      } catch (e) {
        ctx.log.warn('hand-off not delivered, will retry', { id: row.id, error: (e as Error).message })
      }
    }
  }

  private async deliverHandoff(row: StoredHandoff, now: number) {
    const { ctx } = this
    const ref = threadRef(ctx, row.lead)
    const mainName = ctx.config.config.agent.name
    const source = row.source ? threadRef(ctx, row.source) : undefined
    const id = `m_${row.id.slice(2)}`
    const n = handoffNotification(row, {
      mainName,
      leadName: ref.name,
      ts: new Date(row.at).toISOString(),
      fromProject: row.dir !== 'to_lead' && projectOf(ctx.config.thread(row.source ?? row.lead)) !== undefined,
      ...(source ? { sourceName: source.name, messageId: id } : {}),
    })
    if (row.posted_at === null) {
      await postHandoffRows(ctx, row, { id, ref, source })
      this.handoffs.markPosted(row.id, now)
    }
    const lead =
      row.dir === 'linked' ? leadThreadFor(ctx.config.config, row.lead) : row.dir === 'to_lead' ? row.lead : undefined
    const into = lead ? { worker: workerFolder(ctx, this.workers.read(), lead) } : 'main'
    handOver(ctx, into)
    ctx.handsfree?.turns.passedOn(row)
    if (lead) {
      const decision = this.reach(lead)
      const cold = decision.to === 'worker' ? decision.cold : true
      const fresh = this.store.addRoute({
        message_id: row.id,
        thread_id: lead,
        notification: n,
        woke_at: now,
        deadline_at: now,
        cold,
      })
      this.wake(lead, 'message')
      if (cold && fresh) startRow(ctx, lead, now)
    } else await this.mainEmit(n)
    this.handoffs.markDelivered(row.id, now)
  }

  /**
   * A TASK its lead has not taken in 15 minutes (the session would not start, a wake is held, it needs the Mac, it is
   * crash-looping) comes back to main as a plain note, and its slot is freed.
   */
  private expireUnclaimedHandoffs(now: number) {
    const { ctx } = this
    for (const row of this.store.allUnclaimed()) {
      if (row.notification.meta.kind !== 'handoff' || now - row.woke_at < HANDOFF_CLAIM_MS) continue
      if (!this.store.claim(row.message_id, 'main', now)) continue
      this.handoffs.close(row.message_id)
      const d = this.reach(row.thread_id)
      // a reason only when the router knows one; a warm lead gets no guess
      const why = d.to === 'fallback' ? (REASON_TEXT[d.reason] ?? d.reason) : 'not picked up within 15 minutes'
      // the work asked aloud comes back to whoever sent it
      ctx.handsfree?.turns.handed(
        row.message_id,
        this.handoffs.sourceOf(row.message_id) ?? ctx.config.config.default_thread,
      )
      const what = `"${firstWords(row.notification.content.split('\n\n').slice(1).join(' '), 12)}"`
      // a linked task: the thread that sent it is told, not Main (unless Main answers that thread)
      if (returnLinked(this.linkedDeps(), this.handoffs, row, why)) continue
      void this.tellMain(
        row.thread_id,
        `The ${threadRef(ctx, row.thread_id).name} lead didn't pick this up (TASK ${what}): ${why}.`,
      )
    }
  }

  private linkedDeps(): LinkedReturnDeps {
    return {
      ctx: this.ctx,
      store: this.store,
      reach: (t) => this.reach(t),
      wake: (t) => this.wake(t, 'message'),
      arm: (r) => this.arm(r),
    }
  }

  /** A plain BLOCK-style row in the lead's thread and a note to main, from the bridge itself. */
  private async tellMain(thread: string, text: string) {
    const { ctx } = this
    const ref = threadRef(ctx, thread)
    try {
      await postSystemNotice(ctx, text, {
        thread: ref,
        toAgent: true,
        handoff: {
          label: `${cleanHandoffText(ctx.config.config.agent.name)} (the bridge)`,
          type: 'BLOCK',
        },
      })
    } catch (e) {
      ctx.log.warn('hand-off notice not posted', { thread, error: (e as Error).message })
    }
  }

  /** From `ready.features`: an older relay answers `workers.status` with an error, so it gets none. */
  setRelayFeatures(features: readonly string[]): void {
    this.relayListsFeature = features.includes(THREAD_SESSIONS_FEATURE)
    this.sessionErrors.setRelayFeatures(features)
    this.follow.setRelayFeatures(features)
  }

  decide(n: Notification): Decision {
    const { ctx } = this
    if (ctx.mode !== 'live') return { to: 'main' }
    const kind = n.meta.kind ?? ''
    let thread = n.meta.thread_id ?? ''
    if (kind === 'card_action') {
      const id = n.meta.card_id
      // a job card is the bridge's own: the schedules keep which thread session asked for it
      const raiser = id ? (this.store.cardRaiser(id) ?? ctx.schedules?.cardProposer(id)) : undefined
      if (!raiser) return { to: 'main' }
      thread = raiser
    } else if (kind === 'schedule_run') {
      // A job in a thread with its own session runs there (docs/OPTION-C.md "Thread schedules"); a heartbeat wake, a held notice and non-owner trust stay main's.
      if (n.meta.trust !== 'owner' || n.meta.heartbeat !== undefined) return { to: 'main' }
      // only a plain session job: a headless or "both" job, a command and a job nobody can read are main's
      if (!ctx.schedules?.sessionOnly(n.meta.schedule_id ?? '')) return { to: 'main' }
      // a job is Claude's: it never runs in another agent's thread, and Main's result goes elsewhere (tools/common.ts postThreadArg)
      if (ctx.config.anotherAgents(thread)) return { to: 'main' }
    } else if (kind === 'wake' || forSession(n)) {
      // A timer or late approval goes only to the session that asked, starting it if parked.
      if (kind === 'wake' && (n.meta.trust !== 'agent' || n.meta.wake_for !== 'thread')) return { to: 'main' }
      const t = ctx.config.thread(thread)
      if (
        !t ||
        t.archived ||
        ctx.config.anotherAgents(thread) ||
        threadSessionMode(ctx.config.config, thread) !== 'dedicated'
      )
        return fallbackFor(thread, kind === 'wake' ? 'wake_no_session' : 'no_asking_session')
      return this.reach(thread)
    } else if (kind === 'fleet') {
      // to the fleet lead's own session (wakes it if parked); Main only when that thread has none
      const own = n.meta.trust === 'agent' && threadSessionMode(ctx.config.config, thread) === 'dedicated'
      if (own) return this.reach(thread)
      return n.meta.fleet_type === 'TASK' ? fallbackFor(thread, 'fleet_task_no_session') : { to: 'main' }
    } else if (isShareAnswer(n)) {
      // the link and its password go to the session that asked for them, and to main only when main did
      const asked = ctx.pageShare?.askedBy(n.meta.card_id ?? '')
      if (!asked || threadSessionMode(ctx.config.config, asked) !== 'dedicated') return { to: 'main' }
      return this.reach(asked)
    } else if (!WORKER_KINDS.has(kind) || n.meta.trust !== 'owner') return { to: 'main' }
    if (kind === 'schedule_run') {
      // a job runs in its own thread's session only; a sub-thread without a lead of its own leaves its jobs to main
      if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return { to: 'main' }
      // a running session that did not say it takes scheduled runs (an older worker) is not handed one: main runs it
      const f = this.workerFeatures(thread)
      if (f && !f.includes(HUB_FEATURE_SCHEDULES)) return fallbackFor(thread, 'no_schedules_feature')
      return this.reach(thread)
    }
    // a card's answer goes back to the session that raised it, or to main: never on to a parent's lead, which did not raise it
    if (kind === 'card_action')
      return threadSessionMode(ctx.config.config, thread) === 'dedicated' ? this.reach(thread) : { to: 'main' }
    // the thread's own lead, or, for a sub-thread without one, its parent's lead (docs/THREADS.md "Sub-threads")
    const lead = leadThreadFor(ctx.config.config, thread)
    // another agent's thread is never answered by Main, which is Claude, nor is a project: its message waits (an archived one's too)
    if (!lead) return standsAlone(ctx.config.thread(thread)) ? fallbackFor(thread, 'other_agent') : { to: 'main' }
    return this.reach(lead)
  }

  private switching(thread: string): boolean {
    return (this.workers.switchingUntil(thread) ?? 0) > this.ctx.clock.now()
  }

  /** Can the thread's session take something now? Not-reachable becomes a fallback to main; a cold one is started by the wake (reach.ts). */
  reach(thread: string, ownerWroteAt?: number): Decision {
    if (this.switching(thread)) return { to: 'worker', thread, cold: true }
    const hears = this.workerFeatures(thread) !== undefined
    return reachThread(
      { ctx: this.ctx, file: this.workers.read(), hears, governor: () => governorNow(this.ctx), notes: this.hubLive },
      thread,
      ownerWroteAt,
    )
  }

  /** The emit the bridge installs (after driving-mode meta). */
  async route(n: Notification, supersedes?: string): Promise<void> {
    refuseWhenStopping(this.ctx)
    const messageId = n.meta.message_id ?? ''
    if ((n.meta.kind === 'wake' || isShareAnswer(n) || forSession(n)) && messageId && this.store.route(messageId))
      return
    let d = this.decide(n)
    // the owner wrote again to a thread that did not start: a new message starts it once more (a replayed or a sent-again one does not)
    const fresh = messageId !== '' && supersedes === undefined && !this.store.route(messageId)
    if (d.to === 'fallback' && d.why === 'failed' && fresh && ownersMessage(n))
      d = this.reach(d.thread, this.ctx.clock.now())
    if (supersedes !== undefined && this.store.claimedBy(supersedes) === 'main') throw new SupersededByMain() // main answered the original while this waited
    if (d.to === 'main') {
      // a replay of a routed message (dedicated sessions were turned off since): an owner message stays where it is (the next look parks it
      // and offers it); anything else is decided by the route's claim, as for any late hand-over
      if (messageId && this.store.route(messageId) !== undefined)
        return parkable(n) ? this.replaySeen(n, messageId) : this.mainLate(n, messageId, n.meta.thread_id ?? '')
      handOver(this.ctx, 'main')
      this.ctx.handsfree?.turns.handed(messageId, this.ctx.config.config.default_thread)
      return this.mainEmit(n)
    }
    if (d.to === 'fallback' && tryHold(this, n, d, messageId, supersedes)) return // a minute's wait first (hold.ts)
    if (d.to === 'fallback') logThreadFallback(this.ctx, n, d, this.workers.read(), this.workerFeatures)
    if (d.to === 'fallback')
      return keepWake(this, n, d.thread, () =>
        this.routeFallback(n, d.thread, d.reason, messageId, undefined, supersedes),
      )
    // the thread's session reads files from its own inbox only: copy them there, or park the message (its card says why)
    let held = n
    try {
      held = this.place(n, d.thread)
    } catch (e) {
      this.ctx.log.warn('files not placed in the thread inbox', { thread: d.thread, error: (e as Error).message })
      return this.routeFallback(n, d.thread, 'worker_unavailable', messageId, 'files', supersedes)
    }
    handOver(this.ctx, { worker: workerFolder(this.ctx, this.workers.read(), d.thread) })
    this.ctx.seen.routerOwns(messageId)
    const now = this.ctx.clock.now()
    const row: RouteRow = {
      message_id: messageId,
      thread_id: d.thread,
      notification: held,
      woke_at: now,
      deadline_at: now + (d.cold ? CLAIM_DEADLINE_COLD_MS : CLAIM_DEADLINE_MS),
      cold: d.cold,
    }
    // A route still waiting on this thread means a worker start is already under way: only the first cold message starts it
    const startsWorker = d.cold && this.store.waiting(d.thread).length === 0
    // the same id routed before: never hold it twice. An owner message stays as it is (the replayed frame is done). Anything else goes to Main
    // now: its point is taken only when the one recorded is of another folder (main may already have run it, and a point of its folder now
    // could hold that turn's edits)
    if (!this.store.addRoute(row, supersedes)) {
      if (n.meta.kind === 'wake' || forSession(n)) return undefined // already held for its own session
      return parkable(n) ? this.replaySeen(n, messageId) : this.mainLate(held, messageId, d.thread)
    }
    if (parkable(n) && n.meta.kind !== 'card_action') this.ctx.config.noteFirstMessage(d.thread, n.meta.ts, now)
    this.wake(d.thread, n.meta.kind === 'card_action' ? 'card_action' : 'message')
    if (d.cold) {
      // shown where the owner is waiting: the message's own thread (a sub-thread answered by its parent's lead included)
      const shownIn = this.shownIn(n, d.thread)
      startRow(this.ctx, shownIn, now)
      // Only trust mode gets here in the "limits are close" band (allowsStart); say so, as the phone's resume button does
      // Said once, on the message that starts the worker; later messages to the same starting thread do not repeat it
      if (startsWorker && governorNow(this.ctx).state === 'paused')
        postSystemNotice(this.ctx, 'Plan limits are close, so this thread session may run out sooner.', {
          thread: threadRef(this.ctx, shownIn),
        }).catch((e) => this.ctx.log.warn('limits notice not posted', { error: (e as Error).message }))
    }
    this.arm(row)
    this.syncLines()
  }

  /** The files of a message copied into the thread's inbox (throws when they cannot be). */
  place(n: Notification, thread: string): Notification {
    return placeFilesInInbox(n, {
      root: this.ctx.paths.inbox,
      mediaDir: this.ctx.paths.media,
      thread,
      now: this.ctx.clock.now(),
      inUse: () => this.store.routedFiles(),
    })
  }

  /** A routed message's deadline timer and switch-hold memory go (it was parked, claimed or moved). */
  private forget(id: string): void {
    const t = this.timers.get(id)
    if (t !== undefined) this.ctx.clock.clearTimeout(t)
    this.timers.delete(id)
    this.switchSeen.delete(id)
  }

  /**
   * An owner message routed before is seen again (a replayed frame): the frame is done and nothing is handed to anyone. Its row stays as it is:
   * waiting for its deadline, parked for the owner, or claimed. Only a waiting row with no timer (a start that missed it) is armed again.
   */
  replaySeen(n: Notification, messageId: string) {
    const row = this.store.route(messageId)
    if (!row) return
    if (this.store.claimedBy(messageId) !== undefined) return this.notHandedOver(messageId, row.thread_id)
    if (!this.timers.has(messageId) && !this.store.offer(messageId)) this.arm(row)
    this.ctx.log.info('routed message seen again, left as it is', { thread: row.thread_id, kind: n.meta.kind })
  }

  /**
   * Hands a routed message to main: main takes the claim first (with its intent row), so only one of main and the worker runs it;
   * a stop, crash or failed emit leaves the claim and row, and `resume` hands it over at the next start.
   */
  private async mainLate(n: Notification, messageId: string, thread: string): Promise<void> {
    if (!this.claimLate(messageId)) return this.notHandedOver(messageId, thread)
    this.handOverLate(messageId)
    await this.mainEmit(n)
    this.retries.end(messageId)
  }

  /**
   * Where the owner is waiting on a routed item: a card action's card thread, else the message's own thread (a sub-thread
   * answered by its parent's lead included), else the session's thread.
   */
  private shownIn(n: Notification, lead: string): string {
    if (n.meta.kind === 'card_action') return (n.meta.card_id && this.ctx.ledger.get(n.meta.card_id)?.thread_id) || lead
    return n.meta.thread_id || lead
  }

  /** Writes the thread's wake file naming every message its worker has not claimed yet. */
  wake(thread: string, reason: 'message' | 'card_action') {
    writeThreadWake(this.ctx, this.store, thread, reason)
    // the session now reads everything that waits for it, a message kept for the owner's choice included
    for (const row of this.store.unclaimed(thread)) this.ctx.handsfree?.turns.handed(row.message_id, thread)
  }

  arm(row: RouteRow, afterMs?: number) {
    if (row.notification.meta.kind === 'handoff') return // main wrote it: no deadline, and main never answers it for the lead
    // held before a restart. Only a first arm asks the row: a later one (`afterMs`) goes by `switchSeen`, as a refused write leaves the row behind
    if (afterMs === undefined && row.switch_held) this.switchSeen.add(row.message_id)
    const wait = afterMs ?? Math.max(0, row.deadline_at - this.ctx.clock.now())
    const t = this.ctx.clock.setTimeout(() => {
      this.timers.delete(row.message_id)
      void this.onDeadline(row).catch((e) => {
        if (!isStopping(e)) this.ctx.log.error('route deadline failed', { error: (e as Error).message })
      })
    }, wait)
    this.timers.set(row.message_id, t)
  }

  supervisorGone(file: WorkersFileT | null): boolean {
    return this.gone.supervisorGone(file, this.ctx.clock.now())
  }

  private async onDeadline(row: RouteRow) {
    // handed to a turn that may still give it back (sdk-thread/first-turn.ts): looked at again until that is settled
    if (inFirstRead(this.ctx.store.db, row.message_id)) return this.arm(row, FIRST_READ_LOOK_MS)
    if (recheckWake(this, row) || heldDeadline(this, row)) return // a wake is kept for its session (wake-me/drop.ts); a held message (hold.ts)
    // a thread that is changing runtime keeps its message queued until the hold ends (switch-hold.ts)
    const now = this.ctx.clock.now()
    const step = switchStep(this.switchSeen, row.message_id, this.workers.switchingUntil(row.thread_id), now)
    if (step.kind !== 'fall') return this.arm(keepSwitchStep(this.store, this.ctx.log, row, step, now), step.ms)
    const entry = this.workers.read()?.threads[row.thread_id]
    // an owner message is parked and offered, never given to Main by itself (thread-offers.ts); a worker that claimed it meanwhile wins
    if (parkable(row.notification)) {
      this.offers.park(row, entry?.state === 'failed' ? failedWhy(this, row.thread_id) : deadlineWhy(entry))
      return
    }
    if (!this.claimLate(row.message_id)) return // the worker got it, or it is armed again
    const reason: ErrorCodeT = entry?.state === 'failed' ? failureReason(entry) : 'worker_unavailable'
    logLateFallback(this.ctx, row, reason, this.workers.read(), this.workerFeatures)
    await this.fallbackLate(row.notification, row.thread_id, reason, row.message_id)
  }

  /**
   * Claims the message for main; true when this call took the claim, which is then given back if the bridge stops first.
   * INVARIANT: a main claim on a routed message (one with a worker_routes row) that has neither a main_handover row nor a stamped
   * offer (`taken_at`) means main has the message. A claim for a routed message is therefore only taken through `claimLate`, which
   * writes the row in the same transaction (`withRow`); a crash after it leaves the row, and `resume` repeats the hand-over. A message
   * with no route row (`routeFallback`) is claimed after its emit and is at-least-once: a replay that finds the claim emits again.
   */
  private claimForMain(messageId: string, withRow = false): boolean {
    if (this.ctx.closing) return false // `close()` already gave the claims back; a new one would never be
    const now = this.ctx.clock.now()
    const took = withRow ? this.store.claimMainHandover(messageId, now) : this.store.claim(messageId, 'main', now)
    if (took) this.claiming.add(messageId)
    return took
  }

  /** `claimForMain` for a message that has a route row, with its hand-over row (claim-late.ts: what a refused write does). */
  private claimLate(messageId: string): boolean {
    const claim = (withRow: boolean) => this.claimForMain(messageId, withRow)
    const retry = (row: RouteRow) => {
      this.forget(messageId)
      this.arm(row, CLAIM_RETRY_MS)
    }
    if (!claimWithRow(this, messageId, claim, retry)) return false
    this.forget(messageId) // its deadline has nothing left to do
    this.syncLines() // nothing waits for that message now
    return true
  }

  /**
   * A claim for main that was refused. Stopping: nothing was decided, so the frame is not marked done (BridgeStopping, as every
   * other stop refusal) and the replay decides. Otherwise main or a worker holds it: main has it, or its intent row and
   * `resume` own it, or the worker does; the frame is done and nothing is handed over again. Claimed by nobody: the claim could
   * not be written, and the route row keeps the message for the next try (`claimLate`).
   */
  private notHandedOver(messageId: string, thread: string): void {
    if (this.ctx.closing) {
      this.ctx.log.info('routed message seen again, not handed over: stopping', { thread })
      throw new BridgeStopping()
    }
    const by = this.store.claimedBy(messageId)
    const reason = by ? `already claimed by ${by}` : 'the claim could not be written, tried again soon'
    this.ctx.log.info('routed message seen again, not handed over', { thread, reason })
  }

  /**
   * The hand-over to main of a message this call claimed with `claimLate`. The claim leaves `claiming` when the hand-over
   * begins; a refusal because the bridge is stopping leaves it for `close()` to give back.
   */
  private handOverLate(messageId: string) {
    handOver(this.ctx, 'main')
    this.ctx.handsfree?.turns.handed(messageId, this.ctx.config.config.default_thread)
    this.claiming.delete(messageId)
  }

  /**
   * route()'s own fallback to main. A message that was routed before has a route row (armed, or its worker's): it is claimed now,
   * with its intent row, like any late hand-over. One never routed has no row: nothing can claim it meanwhile (a worker reads
   * route rows only), so main's claim is taken AFTER the emit returns, and a stop or crash mid-emit leaves nothing: the relay
   * replays the frame and it is routed again (a duplicate only when main had it).
   */
  private async routeFallback(
    n: Notification,
    lead: string,
    reason: ErrorCodeT,
    messageId: string,
    why?: OfferReason,
    supersedes?: string,
  ) {
    if (forSession(n)) return this.fallback(n, lead, reason)
    // an owner message the thread cannot take now is stored as a route (unclaimed) and parked for the owner: Main is not told
    // (an older build's leftover, a main claim with no route row and no emit, is still emitted below: its frame was never done)
    if (messageId && parkable(n) && !(this.store.claimedBy(messageId) === 'main' && !this.store.route(messageId)))
      return this.parkNew(n, lead, reason, messageId, why, supersedes)
    if (messageId && this.store.route(messageId)) {
      if (!this.claimLate(messageId)) return this.notHandedOver(messageId, lead)
      this.handOverLate(messageId)
      // a failed emit (not a stop) leaves claim and row and the replay is refused; the next start's `resume` hands it over: a delay, not a loss
      return this.fallback(n, lead, reason, () => this.retries.end(messageId))
    }
    // Only a worker's claim refuses (it cannot stand without a route row; the guard stays). A MAIN claim here is emitted anyway:
    // every earlier build claimed before its emit, so a stop or crash there left a main claim on a frame that is not done, and
    // its replay must reach main. This build claims after the emit, and the frame is marked done at once after that, so a replay
    // that finds the claim can only come from a crash between the two: a duplicate inside the documented window, never a loss.
    if (messageId && this.store.claimedBy(messageId)?.startsWith('worker:')) return this.notHandedOver(messageId, lead)
    handOver(this.ctx, 'main')
    return this.fallback(n, lead, reason, () => {
      if (!messageId) return
      try {
        this.store.claim(messageId, 'main', this.ctx.clock.now())
      } catch (e) {
        this.ctx.log.warn('main claim not recorded', { error: (e as Error).message })
      }
    })
  }

  /**
   * A message that arrives for a thread that cannot take it now (`why`: not the reason code but a plain kind, e.g. its files): a route row is
   * added (unclaimed, no deadline to wait for) and the message is parked, in two synchronous steps. A stop between them leaves a due row, which
   * the next start parks. Its files go to the thread's inbox now when they can; when they cannot the row is held back from `read_inbound` until a
   * later try places them.
   */
  private parkNew(
    n: Notification,
    lead: string,
    reason: ErrorCodeT,
    messageId: string,
    why?: OfferReason,
    supersedes?: string,
  ) {
    if (this.store.route(messageId)) return this.replaySeen(n, messageId)
    this.ctx.seen.routerOwns(messageId)
    let held = n
    let files = false
    try {
      held = this.place(n, lead)
    } catch (e) {
      files = true
      this.ctx.log.warn('files not placed in the thread inbox', { thread: lead, error: (e as Error).message })
    }
    const now = this.ctx.clock.now()
    const row: RouteRow = {
      message_id: messageId,
      thread_id: lead,
      notification: held,
      woke_at: now,
      deadline_at: now,
      cold: false,
      ...(files ? { held_files: true } : {}),
    }
    if (!this.store.addRoute(row, supersedes)) return this.replaySeen(n, messageId) // (a Retry copy retires its original in the same step)
    this.offers.park(row, files && why === undefined ? 'files' : (why ?? failedWhy(this, lead, reason)))
  }

  /**
   * A fallback with nobody waiting on the write (a deadline or a switch-off, not the caller's own emit). The caller of
   * `route` hears a failed write and ends the card itself; here nobody does, so a card decision that main cannot be
   * told about ends the card and tells the owner. Anything else is logged by the caller.
   * `again`: a start repeating a hand-over a stop cut short.
   * While the hand-over runs a `main_handover` row stands (written with the claim by `claimLate`, deleted when `mainEmit`
   * returns); only a row left behind is repeated by `resume`.
   */
  private async fallbackLate(
    n: Notification,
    thread: string,
    reason: ErrorCodeT,
    claimed: string,
    again = false,
    asked?: Asked,
  ) {
    this.handing.add(claimed)
    const delivered = () => {
      this.retries.end(claimed)
      this.handing.delete(claimed) // main has it: what fails after this is not the hand-over
    }
    try {
      if (forSession(n)) this.claiming.delete(claimed)
      else this.handOverLate(claimed)
      await this.fallback(n, thread, reason, delivered, asked)
    } catch (e) {
      if (isStopping(e)) throw e // not delivered, and no failure to tell the owner of: `close()` gave the claim back
      this.claiming.delete(claimed) // a failure of its own: the claim is as it always was
      const cardId = n.meta.kind === 'card_action' ? n.meta.card_id : undefined
      if (!cardId) {
        if (this.handing.has(claimed))
          this.retries.failed({ message_id: claimed, thread_id: thread, notification: n }, e as Error, again)
        throw e
      }
      this.retries.end(claimed) // the card ends here: a start must not end it again
      this.ctx.log.warn('card decision not delivered to main', { card_id: cardId, error: (e as Error).message })
      this.onCardUndelivered(cardId)
    } finally {
      this.handing.delete(claimed)
    }
  }

  /** Gives main the message (handover-retry.ts `send`). */
  private mainEmit(n: Notification): Promise<void> {
    return this.retries.send(n, (m) => this.emit(m))
  }

  private async fallback(n: Notification, lead: string, reason: ErrorCodeT, delivered?: () => void, asked?: Asked) {
    const { ctx } = this
    // the message's own thread: a sub-thread's message held for its parent's lead is still that sub-thread's
    // a thread session's wake is only ever that session's: dropped with a report, never main's own words
    if (n.meta.kind === 'wake') {
      await dropWake(ctx, n, wakeDropReason(ctx, n.meta.thread_id ?? '', reason), (m) => this.mainEmit(m))
      return delivered?.()
    }
    if (forSession(n)) {
      ctx.log.warn('late notice dropped', { thread: lead, reason })
      return delivered?.()
    }
    // its session can't be reached: never main's to read. That session gets it with the owner's next message in the thread
    if (isShareAnswer(n)) {
      ctx.store.kvSet(`agent_later:${n.meta.message_id}`, n.content)
      return delivered?.()
    }
    const thread = this.shownIn(n, lead)
    ctx.log.info('thread session fallback', { thread, lead, reason })
    // main has it now: a main session that dies with it in flight must be reported (D39). A scheduled run is not an owner message:
    // the Schedules service reports a run nobody finished.
    if (n.meta.message_id && n.meta.kind !== 'schedule_run' && n.meta.kind !== 'wake' && n.meta.kind !== 'fleet')
      ctx.seen.heldForMain(thread, n.meta.message_id)
    const fleetWait = fleetFallbackLine(n)
    await this.mainEmit({
      content: fleetWait ? `${fleetWait}\n\n${n.content}` : n.content,
      meta: { ...n.meta, routed: 'fallback', reason },
    })
    delivered?.()
    if (n.meta.message_id) ctx.seen.reachedMain(n.meta.message_id)
    markRanInMain(ctx, n, thread)
    await postFallbackNotice(ctx, thread, reason, fleetWait, asked)
  }

  /** A session that died while a message waited (failed, stopping, supervisor gone): an owner message is parked and offered; anything else goes to Main now, as at the deadline. */
  private releaseGone() {
    for (const [row, reason] of this.gone.rows(this.ctx, this.store, this.workers.read())) {
      if (parkable(row.notification)) {
        this.offers.park(row, failedWhy(this, row.thread_id, reason))
        continue
      }
      if (!this.claimLate(row.message_id)) continue
      void this.fallbackLate(row.notification, row.thread_id, reason, row.message_id).catch((e) => {
        if (!isStopping(e)) this.ctx.log.error('dead-session fallback failed', { error: (e as Error).message })
      })
    }
  }

  syncLines() {
    syncWaiting(this.ctx, this.store, this.workers.read()?.threads, (n, lead) => this.shownIn(n, lead))
  }

  /**
   * A message waiting for a thread that has no session of its own now (switched off, or a sub-thread whose lead changed). Moved to the new lead
   * when it has one; else parked with the reason "switched off" (waiting can never work: the card offers Drop it). Nothing goes to Main by itself.
   */
  private switchedOff(row: RouteRow) {
    const { ctx } = this
    const kind = row.notification.meta.kind
    const msgThread = row.notification.meta.thread_id
    const lead = msgThread && kind !== 'card_action' ? leadThreadFor(ctx.config.config, msgThread) : undefined
    if (lead && lead !== row.thread_id) {
      const now = ctx.clock.now()
      const deadline = now + CLAIM_DEADLINE_COLD_MS
      this.forget(row.message_id)
      if (!this.store.rekey(row.message_id, lead, now, deadline, true)) return
      this.arm({ ...row, thread_id: lead, woke_at: now, deadline_at: deadline, cold: true, switch_held: false })
      this.wake(lead, 'message')
      return
    }
    if (!this.offers.park(row, 'switched_off')) this.store.setOfferReason(row.message_id, 'switched_off', true)
  }

  /** A thread switched off with messages still waiting: an owner message is parked and offered (or moved to its new lead); the rest go to Main at once. */
  private releaseSwitchedOff() {
    const { ctx } = this
    for (const row of this.store.allUnclaimed()) {
      // still that lead's: it has its session, and (for an owner message) it is still the lead that answers the message's
      // thread. A sub-thread that got its own lead, lost its parent or was archived meanwhile is main's at once.
      const msgThread = row.notification.meta.thread_id
      const answers =
        row.notification.meta.kind === 'card_action' ||
        (row.notification.meta.kind === 'handoff' && row.notification.meta.handoff_from !== 'thread') ||
        row.notification.meta.kind === 'schedule_run' ||
        keptForSession(row.notification) ||
        row.notification.meta.kind === 'fleet' ||
        !msgThread ||
        leadThreadFor(ctx.config.config, msgThread) === row.thread_id
      if (threadSessionMode(ctx.config.config, row.thread_id) === 'dedicated' && answers) {
        // switched back on (or its lead is back): a message parked as "switched off" can wait again, for what it was held for before
        const offer = this.store.offer(row.message_id)
        if (offer && offer.reason === 'switched_off' && offer.taken_at === null)
          this.store.setOfferReason(row.message_id, row.held_files ? 'files' : 'deadline')
        continue
      }
      if (row.notification.meta.kind === 'handoff') {
        const linked = row.notification.meta.handoff_from === 'thread'
        // a linked task follows its thread to the thread's new lead, as an owner message does
        const next = linked && msgThread ? leadThreadFor(ctx.config.config, msgThread) : undefined
        if (next && next !== row.thread_id) {
          this.switchedOff(row)
          continue
        }
        // the lead is gone: the TASK comes back to main, which is told (a linked task, to the thread that sent it)
        if (!this.store.claim(row.message_id, 'main', ctx.clock.now())) continue
        this.handoffs.close(row.message_id)
        if (returnLinked(this.linkedDeps(), this.handoffs, row, leadGoneWhy(ctx, row.thread_id))) continue
        const body = row.notification.content.split('\n\n').slice(1).join(' ').slice(0, 200)
        void this.tellMain(
          linked && msgThread ? msgThread : row.thread_id,
          linked && msgThread
            ? `The ${threadRef(ctx, msgThread).name} thread went back to the main session, so the task sent to it came back unanswered: ${body}`
            : `The ${threadRef(ctx, row.thread_id).name} thread went back to the main session, so your pending TASK came back unanswered: ${body}`,
        )
        continue
      }
      if (parkable(row.notification)) {
        this.switchedOff(row)
        continue
      }
      if (!this.claimLate(row.message_id)) continue
      void this.fallbackLate(row.notification, row.thread_id, 'worker_unavailable', row.message_id).catch((e) => {
        if (!isStopping(e)) ctx.log.error('switch-off fallback failed', { error: (e as Error).message })
      })
    }
  }

  /**
   * After a (re)start: re-arm every waiting route (ones past their deadline are parked now, or fall back for a schedule run or a fleet job), and finish every hand-over to main
   * that a stop cut short (a `main_handover` row, see `fallbackLate`; an old database has none). The original reason is not
   * stored: 'worker_unavailable'. An owner's message main may already have is not repeated: the owner is asked. A card decision is never repeated to main after a restart: its card ends once, as an unknown outcome. A repeat
   * that fails for a reason of its own is tried again by itself when it is an owner's message (handover-retry.ts).
   */
  resume(): void {
    this.store.dropStaleMainHandovers() // before re-arming: an unclaimed route is the deadline path's, not a repeat's
    // a parked message has no timer: it waits for the owner. A waiting one past its deadline is parked now (not sent to Main)
    for (const row of this.store.allWaiting()) if (!this.timers.has(row.message_id)) this.arm(row)
    void this.offers.reconcile() // the cards of what is parked, and a take the stop cut short
    if (this.ctx.closing) return
    const noticed = this.offers.noticed // one "as you asked" per take for the whole start, however many of its messages are repeated, by either path
    for (const row of this.store.pendingMainHandovers()) this.redeliver(row, noticed)
  }

  /**
   * Repeats the hand-over of one message whose `main_handover` row is left: at a start after a stop, and after a failure, when
   * its wait is over (handover-retry.ts) or the thread offers wrote a row that was missing. One repeat at a time per message.
   */
  redeliver(row: RouteRow, seen: Set<number>): boolean {
    const id = row.message_id
    const { kind, card_id: cardId } = row.notification.meta
    if (this.handing.has(id)) return false
    if (kind === 'card_action' || kind === 'handoff') {
      // the card first: a crash between the two repeats the end (a card already ended ignores it), never loses it
      if (kind === 'card_action' && cardId) this.onCardUndelivered(cardId, 'unknown')
      this.retries.end(id)
      return false
    }
    if (this.retries.keptBack(row)) return false // on its way, or main may have it (#722)
    // the notice is worked out only for a row that is repeated: a skipped one must not use up the take's "as you asked"
    const asked = this.offers.redeliveryNotice(id, seen)
    this.retries.begin(id)
    void this.fallbackLate(row.notification, row.thread_id, 'worker_unavailable', id, true, asked).catch(() => {}) // `retries` has it
    return true
  }

  /** Called from the bridge's poll: governor park-all, workers.status and each worker's context (`sendState`). */
  tick(send: (status: WorkersStatusT) => void, sendState?: (state: SessionStateT) => void, mainSession?: string): void {
    const { ctx } = this
    const now = ctx.clock.now()
    const file = this.workers.read()
    // every thread session's latest usage reading first, so the governor below sees the newest
    ctx.usage?.readThreads(ctx.paths.home, file, now, mainSession)
    const g = governorNow(this.ctx)
    this.noteSessionStarts(file)
    this.releaseSwitchedOff()
    this.releaseGone()
    this.offers.rewake(file)
    void this.offers.reconcile()
    this.syncLines()
    // a held wake waits for a session that is not running and says nothing about a turn (as in session-activity.ts)
    settleWorkingRows(ctx, file, now, (thread) =>
      this.store.waiting(thread).some((r) => !keptForSession(r.notification)),
    )
    for (const lead of this.handoffs.openLeads())
      if (threadSessionMode(ctx.config.config, lead) !== 'dedicated') this.handoffs.closeLead(lead)
    this.expireUnclaimedHandoffs(now)
    void this.deliverHandoffs().catch((e) => ctx.log.warn('hand-offs not delivered', { error: (e as Error).message }))
    if (file && supervisorFresh(file, now)) {
      ctx.peers?.blockInterruptedTasks(file)
      this.unanswered.reportUnanswered(file, now)
    }
    this.debts?.tick(file, now)
    void ctx.updateResend?.closeAnswered()
    this.parkAll.tick(file, g, now)
    const status = this.status(file, g, now)
    this.lastStatus = status
    this.sendIfChanged(status, send)
    // a thread session whose turn ended on an API error or a refusal (a card, or one plain line), or that read the owner's message and has been
    // quiet and idle for five minutes (one notice): told to the owner; transcript and workers.json only
    this.sessionErrors.tick(file, (t) => threadSessionMode(ctx.config.config, t) === 'dedicated')
    // A scoped session.state only goes to a relay that lists thread-sessions/1: an older app's strict SessionState refuses `scope`.
    if (this.relayListsFeature && sendState)
      this.contextFeed.tick(file, (t) => threadSessionMode(ctx.config.config, t) === 'dedicated', sendState)
  }
  /**
   * A thread session that started since the last look (a new session id, or the same one started again; after a bridge
   * restart, each live one once): when its AGENTS.md was changed outside Settings, one quiet line in its thread. Never waited on, never holds it.
   */
  private noteSessionStarts(file: WorkersFileT | null): void {
    const { ctx } = this
    const am = ctx.agentsMd
    if (!am || !file) return
    for (const [thread, e] of Object.entries(file.threads)) {
      // only a running session counts: a park or an exit (pane 0) is no start, and its key is not kept
      if (!e.session_id || !e.pane_pid || !WORKER_LIVE_STATES.includes(e.state)) continue
      // a start resumed under the same session id (an idle session woken with --resume) is a start too: its time and pane change
      const key = `${e.session_id}|${e.started_at ?? ''}|${e.pane_pid ?? ''}`
      if (this.sessionsSeen.get(thread) === key) continue
      this.sessionsSeen.set(thread, key)
      if (!ctx.config.thread(thread) || threadSessionMode(ctx.config.config, thread) !== 'dedicated') continue
      void am
        .tellChange(thread, () =>
          postSystemNotice(ctx, AGENTS_MD_WORDING.changedOutside, { thread: threadRef(ctx, thread) }),
        )
        .catch((err) => ctx.log.warn('AGENTS.md start line not posted', { thread, error: (err as Error).message }))
    }
  }
  /** The Lock Screen picture (follow-publisher.ts), from the status the tick just built. Never throws. */
  followTick(): void {
    if (this.lastStatus) tickFollow(this.follow, this.ctx, this.lastStatus)
  }
  /** The status alone, with none of the tick's other work (at `ready`, before the held frames go out). */
  sendStatus(send: (status: WorkersStatusT) => void, mainSession?: string): void {
    if (!this.relayListsFeature) return
    const { ctx } = this
    const now = ctx.clock.now()
    const file = this.workers.read()
    ctx.usage?.readThreads(ctx.paths.home, file, now, mainSession) // the governor in the status reads these
    this.sendIfChanged(this.status(file, governorNow(this.ctx), now), send)
  }
  private sendIfChanged(status: WorkersStatusT, send: (status: WorkersStatusT) => void): void {
    const key = JSON.stringify({ ...status, at: '' })
    if (!this.relayListsFeature || key === this.lastStatusKey) return
    this.lastStatusKey = key
    send(status)
  }
  /** Forget the last status so the next look sends it again (after `ready`). */
  resendStatus(): void {
    this.lastStatusKey = ''
    this.follow.reset()
    this.contextFeed.reset()
  }
  status(file: WorkersFileT | null, g: GovernorReading, now: number): WorkersStatusT {
    return workersStatus({ ctx: this.ctx, store: this.store, wakes: this.wakes, offers: this.offers }, file, g, now)
  }
  close(): void {
    this.retries.close()
    for (const t of this.timers.values()) this.ctx.clock.clearTimeout(t)
    this.timers.clear()
    // synchronous, before the store can close: a claim whose hand-over never began goes back (see `claiming`)
    for (const id of this.claiming) {
      try {
        this.store.release(id, 'main')
      } catch (e) {
        this.ctx.log.warn('claim not given back', { id, error: (e as Error).message })
      }
    }
    this.claiming.clear()
  }
}
