// The SDK thread runner: one long-lived Agent SDK `query()` per thread whose runtime is `sdk`, inside the bridge, next to (never inside)
// the pane engine. The thread gets the same inputs and outputs as a pane thread: the hub queues its messages, the runner types the
// same pointer line into the session's input stream, and the agent reads its inbox and replies with the same talos-app tools. It
// follows the pane engine's rules where they apply (docs: specs/sdk-ab-thread.md, Decision 4): the live cap (one count with the panes),
// the idle park, the crash loop. The usage governor is the router's own decision, taken before a message is handed over. A turn that a
// crash or restart cut is run again once if text only, else the session goes on with it once or the owner is asked (rerun.ts). A thread that is not `sdk` is never started here; it changes owner only through `switchOut`.
import { homedir } from 'node:os'
import {
  CAP_HOLD_MS,
  DEFAULT_IDLE_PARK_MIN,
  WORKER_BACKOFF_S,
  WORKER_POINTER_TEXT,
  type WorkerEntryT,
  type WorkerThread,
} from '@talos-app/protocol'
import { firstRequestText, THREAD_FIRST_LINE } from '../main-wake.ts'
import { setMcpOff } from '../mcp-off.ts'
import { agentName, chooseAgent, inPaneLine } from '../other-agents/agents.ts'
import { turnCutSentence } from '../owner-words.ts'
import { onlyLooks } from '../permission/seen.ts'
import { SdkDebtGate } from '../reply-debt-turn.ts'
import { ownerZone } from '../router/owner-zone.ts'
import { hitForResult, noteLimit } from '../router/stop-reason-words.ts'
import { continuePrompt } from '../supervisor/main-continuation.ts'
import { isSessionId } from '../supervisor/session-id.ts'
import { crashLooping, type Handoff, SDK_HOLD_S, type WorkerAsked } from '../worker-lifecycle/index.ts'
import type { ToolAsks } from './ask-wire.ts'
import {
  armIdleTimer,
  holdsBackground,
  noteBackgroundTasks,
  reportDue,
  runningWork,
  workChanged,
} from './background-tasks.ts'
import { excessIdle, overLine, parkLine, roomFor, slotsHeld, waitingLine } from './cap-room.ts'
import { isNativeMaintenanceCommand } from './command-policy.ts'
import { fitContext, sdkContextPath } from './context-meter.ts'
import { notStartedLine, RESTART } from './control-notice.ts'
import { markSaved, tellGone, turnEnded } from './conversation-gone.ts'
import { settleFirstTurn, startWithMessage, tookMessage } from './first-turn.ts'
import { debtPaid, folderReplaced, owedStart } from './folder-debt.ts'
import { DEFAULT_BOUNDS, type GroupBounds } from './group.ts'
import { type CancelledStart, handedOver, hasConversation, noteAsk, parkHeldStart, waitsOf } from './held-start.ts'
import { userText } from './input.ts'
import { launchPastStall, type TryHost } from './launch-try.ts'
import { wakesForWork, withLostWork } from './lost-work.ts'
import { mcpDroppedLine, STALL_FAILED_DETAIL, safeMcpName } from './mcp-stall.ts'
import { type OwnerStopHow, ownerStop } from './owner-stop.ts'
import { applyThreadPermission } from './permission-change.ts'
import type { SdkMessage, SdkQuery, SdkThreadPort, StoredSdk } from './port.ts'
import {
  askedEntry,
  clearTimer,
  clearTimers,
  comesBack,
  deferPark,
  dropChild,
  enterState,
  forgetChild,
  forgetTurn,
  freshEntry,
  makeRec,
  openTurn,
  type Rec,
  recAsks,
  recordFailure,
  recordReportedMode,
  stampHold,
  staysUp,
  turnStamp,
} from './rec.ts'
import { RegistryWaits } from './registry-read.ts'
import { isRemoteOffLine, REMOTE_WORDS, RemoteControl } from './remote-control.ts'
import { clearRequestWatch, noteRequestFrame, requestFire, startRequestWatch } from './request-watch.ts'
import {
  asksOwner,
  CUT_LEFT_LINE,
  CUT_LEFT_WORDS,
  cutLook,
  cutTurn,
  forgetCut,
  GOES_ON_LINE,
  goesOn,
  goesOnPlanned,
  REPLY_WAS_ALL,
  REPLY_WORDS,
  recordToolUse,
} from './rerun.ts'
import { type RestoreHost, restoreFailed, restoreThread } from './restore.ts'
import { type RewindRequest, rewindStoredThread } from './resume-at.ts'
import {
  bounded,
  HOLD,
  isoOf,
  keptFor,
  type NotifyCause,
  type NotifyResult,
  setAside,
  storedOf,
  takeHandoffFor,
  turnNow,
  withSessionId,
} from './runner-util.ts'
import { detachChild, reapChild, sayStartFailed } from './session-child.ts'
import { folderProblem, launchChanged, launchChangeSettled, prepareSession, ranFolder } from './session-launch.ts'
import { answerSlash, initCommandNames, SLASH_WORDS, type SlashAnswer, slashSeat } from './slash.ts'
import { wakeForSlash } from './slash-wake.ts'
import { SleepCompact } from './sleep-compact.ts'
import * as retry from './start-retry.ts'
import { moveTo, type SdkState } from './states.ts'
import { holdAgain, jobResult, noteTaken, releaseSteer, steerEcho, steerResult } from './steer.ts'
import { noteSteerMoves, steerIn } from './steer-move.ts'
import { emptyTaskNotification, loopStoppedLine, notedStop, sdkStopLine, steerSilenceLine } from './stop-reason.ts'
import { judgeTurn, noteRoot, reportUnclaimed, startsTurn } from './unclaimed.ts'
import { forStop, markWarm, mayWarm, overLimit, useWarm, WARM_IDLE_MS } from './warm.ts'

const HOLD_RETRY_MS = 30_000
const SWITCH_RETRY_MS = 2_000 // a start that waits for the pane engine to end its session asks again this soon
export const DRAIN_MS = 15_000 // a planned stop of the supervisor waits this long for the turns that are running to end
export class SdkThreadRunner {
  private readonly debt = new SdkDebtGate<Rec>({
    p: () => this.p,
    clean: (rec, m) => sdkStopLine(m, this.nameOf(rec.id)) === null,
    asked: (rec) => {
      const posted = rec.textPosted
      rec.textPosted = false
      return rec.asks.takeRaised() || posted
    },
    superseded: (rec) => rec.owed || this.draining || !!rec.ending || this.p.runtime(rec.id) !== 'sdk',
    nudge: (rec, text) => !!rec.input && !rec.input.ended && !this.nap.active(rec) && this.intoTurn(rec, text, false),
  })
  private readonly recs = new Map<string, Rec>()
  private restoreDone: Promise<void> | null = null
  private readonly restoring = new Map<string, Promise<void>>()
  private detached = false
  private draining = false
  /** Threads that wait for a registry that cannot be read (registry-read.ts). */
  private readonly unread: RegistryWaits
  private readonly p: SdkThreadPort
  private readonly nap = new SleepCompact({ p: () => this.p, park: (r) => void this.endChild(r, 'idle', 'parked') })
  private readonly bounds: GroupBounds
  /** What launch-try.ts needs of this runner. */
  private readonly tryHost: TryHost
  /** What restore.ts needs of this runner. */
  private readonly restoreHost: RestoreHost

  /** Every audit line carries the runtime (its thread is in each call), so spend and analysis can split sdk from cli. */
  constructor(port: SdkThreadPort) {
    this.p = { ...port, audit: (e, f) => port.audit(e, { ...f, runtime: 'sdk' }) }
    this.unread = new RegistryWaits(this.p, (thread, text) => this.say(thread, text))
    this.bounds = { ...DEFAULT_BOUNDS, ...port.bounds }
    this.tryHost = {
      p: this.p,
      bounds: this.bounds,
      mine: (rec) =>
        !this.draining && !this.detached && this.recs.get(rec.id) === rec && this.p.runtime(rec.id) === 'sdk',
      detached: () => this.detached,
      draining: () => this.draining,
      stale: (rec, gen) => this.stale(rec, gen),
      fail: (rec, code, detail, cause) => this.fail(rec, code, detail, cause),
      failStart: (rec, detail, cause) => this.failStart(rec, detail, cause),
      say: (thread, text) => this.say(thread, text),
      pump: (rec, q, gen) => void this.pump(rec, q, gen),
    }
    this.restoreHost = {
      p: this.p,
      bounds: this.bounds,
      recs: this.recs,
      detached: () => this.detached,
      thread: this.thread,
      newRec: (id, entry, state, start) => this.newRec(id, entry, state, start),
      go: (rec, to) => this.go(rec, to),
      save: (rec) => this.save(rec),
      paid: (rec) => this.paid(rec),
      fail: (rec, code, detail, cause, keepOwed) => this.fail(rec, code, detail, cause, keepOwed),
      say: (thread, text) => this.say(thread, text),
      begin: (rec, thread) => this.begin(rec, thread),
      retryBegin: this.retryBegin,
    }
  }

  // ---- what the host sees ----
  /** The tool asks of one thread's session (the owner's card answers through `answer`, #172); null: never seen. */
  asksOf(threadId: string): ToolAsks | null {
    return this.recs.get(threadId)?.asks ?? null
  }

  /** Is Remote Control wanted for this thread? */
  remoteOn = (threadId: string): boolean => this.recs.get(threadId)?.remote?.wanted === true

  /** The state of one thread's session (`off` for one never seen). */
  stateOf = (threadId: string): SdkState => this.recs.get(threadId)?.state ?? 'off'

  /** The thread's entry as workers.json has it now (null: never seen). */
  entryOf = (threadId: string): WorkerEntryT | null => this.recs.get(threadId)?.entry ?? null

  /** For a control's line (held-start.ts): what the thread waits for (a thread that waits for the saved sessions file says so), and whether it has an old conversation. */
  readonly waitOf = (threadId: string) => waitsOf(this.recs.get(threadId), this.unread.ids.has(threadId))
  readonly hasConversation = (id: string) =>
    this.recs.has(id) ? hasConversation(this.recs.get(id), this.p) : this.unread.ids.has(id) // one in the file that cannot be read: its conversation is there

  /** Sessions that hold a slot under max_live. */
  liveCount = (): number => slotsHeld([...this.recs.values()].filter((r) => !r.warm)) // a warmed one never fills the panes' cap

  /** Every thread this runner holds: a session, an entry waiting to be handed over, or one that cannot be read yet. */
  recIds(): string[] {
    return [...new Set([...this.recs.keys(), ...this.unread.ids])]
  }

  /** Does the runner hold this thread (until a switch has handed it over)? The pane engine starts only when not. */
  owns(threadId: string): boolean {
    return this.restoring.has(threadId) || this.recs.has(threadId) || this.unread.ids.has(threadId)
  }

  /** The owner's restart (or a fresh start: a new conversation, the old id kept in previous_ids): a busy restart waits for the turn. `asked`: see `notify`. */
  async requestRestart(threadId: string, fresh: boolean, asked = false): Promise<NotifyResult> {
    if (!this.recs.has(threadId) || this.restoring.has(threadId)) await this.adopt(threadId)
    const rec = this.recs.get(threadId)
    if (rec?.state === 'running') {
      if (fresh) return keptFor(rec, HOLD.turn)
      if (asked) this.forgetCrashes(rec)
      this.waitToPark(rec, 'restart')
      return 'held'
    }
    return this.restart(threadId, fresh, asked)
  }

  async restart(threadId: string, fresh: boolean, asked = false): Promise<NotifyResult> {
    if (!this.recs.has(threadId) || this.restoring.has(threadId)) await this.adopt(threadId)
    const rec = this.recs.get(threadId)
    if (!rec && fresh && this.unread.ids.has(threadId)) return 'kept' // what would be set aside is not known (`waitOf` says why)
    if (rec && fresh && this.p.paneHolds?.(threadId)) return keptFor(rec, HOLD.pane) // its conversation is still to come from there
    if (rec && (rec.state === 'running' || rec.state === 'idle' || rec.state === 'starting'))
      await this.endChild(rec, 'restart', 'parked')
    else if (rec?.state === 'stopping') await rec.ending?.done
    if (rec && fresh && !setAside(rec, this.p.handoff, () => this.save(rec))) return keptFor(rec, HOLD.handoff)
    return this.notify(threadId, fresh ? 'fresh' : 'restart', asked)
  }

  // ---- the host's asks ----

  /** Claim every saved id before checking old process groups. Each thread waits for its own recovery.
   * Resume an owed pointer or replay an interrupted text-only turn once (cutTurn). */
  async restore(): Promise<void> {
    if (this.restoreDone) return this.restoreDone
    // Fence every saved id before cleanup can yield to the pane engine or an incoming wake.
    for (const [id, saved] of Object.entries(this.p.store.load())) void this.claim(id, saved)
    this.restoreDone = Promise.all(this.restoring.values()).then(() => undefined)
    return this.restoreDone
  }

  private claim(id: string, saved: StoredSdk): Promise<void> {
    const ready = Promise.resolve()
      .then(() => restoreThread(this.restoreHost, id, saved))
      .catch((error) => restoreFailed(this.restoreHost, id, saved, error))
      .finally(() => this.restoring.delete(id))
    this.restoring.set(id, ready)
    return ready
  }

  /** Waits for this thread's recovery; an entry `restore` could not read is restored now, if it reads again (registry-read.ts). */
  async adopt(id: string): Promise<void> {
    // A wake can reach the runner before the supervisor's explicit restore call.
    if (!this.restoreDone) void this.restore().catch((e) => this.p.audit('sdk_restore_failed', { error: String(e) }))
    while (this.restoring.has(id)) await this.restoring.get(id)
    const saved = this.detached || this.recs.has(id) ? null : this.unread.look(id)
    if (saved) await this.claim(id, saved)
  }

  /** The owner or Main asked for a start: the crashes before it no longer hold it back, and the crash loop is counted anew (#2169). */
  private forgetCrashes(rec: Rec): void {
    rec.mcpSkip = null // and the servers that hung a start are tried again
    if (rec.entry.restarts.length === 0) return
    rec.entry = { ...rec.entry, restarts: [] }
    this.save(rec)
  }

  /** The owner is typing into a sleeping thread: its session is resumed with nothing to deliver (warm.ts). */
  async warm(threadId: string): Promise<void> {
    await this.adopt(threadId)
    const [rec, thread] = [this.recs.get(threadId), this.thread(threadId)]
    if (!rec || !thread || this.detached || this.draining || this.p.runtime(threadId) !== 'sdk') return
    if (!mayWarm(rec, thread, this.recs.values(), this.p)) return
    markWarm(rec, this.p.clock.now())
    await this.begin(rec, thread)
  }

  /** Starts or wakes a session. Only an incoming message creates new inbox work. `asked`: the owner or Main asked for a control's start: only that clears a crash loop. */
  async notify(threadId: string, cause: NotifyCause = 'message', asked = false): Promise<NotifyResult> {
    await this.adopt(threadId)
    if (this.detached) return 'unavailable'
    const thread = this.thread(threadId)
    if (!thread || this.p.runtime(threadId) !== 'sdk') return 'not_sdk'
    const had = this.recs.get(threadId)
    // a thread with a record notes the ask even when it then waits for the file; one that waits without a record gets none
    if (had) noteAsk(had, cause)
    if (this.unread.holds(threadId, had)) return 'held'
    const rec = this.recOf(thread)
    if (!had) noteAsk(rec, cause)
    if (useWarm(rec, this.p)) this.save(rec)
    if (cause !== 'message') {
      if (rec.state !== 'off' && rec.state !== 'parked' && rec.state !== 'failed') return 'delivered'
      if (asked) this.forgetCrashes(rec)
      return this.begin(rec, thread)
    }
    if (rec.steer.pending !== null) rec.steer.after = true // every message owed while a steer is in flight is a later one
    if (
      this.draining ||
      (rec.state === 'running' && (rec.stoppedTurn === rec.entry.turn_started_at || rec.last?.ending))
    ) {
      // A stop, or an end at the last reply, is in progress. Keep the pointer for delivery after the interrupted turn.
      rec.owed = true
      this.save(rec)
      return 'delivered'
    }
    if (
      (rec.state === 'running' || rec.state === 'idle') &&
      (rec.parkAfterTurn === 'update' || launchChanged(rec, thread, this.p))
    ) {
      rec.owed = true
      this.save(rec)
      await this.parkForUpdate(rec)
      return 'delivered'
    }
    const left = this.leftCut(rec)
    if (rec.state === 'running' && steerIn(rec, this.messageLine(left), this.p)) {
      this.toldCut(rec, left)
      rec.last?.doubt() // one reply does not show that both messages were answered
      if (this.save(rec)) return 'delivered' // into the turn (steer.ts); not taken by its end, the next pointer
    }
    switch (rec.state) {
      case 'running':
      case 'starting':
      case 'stopping':
        // the pointer is owed: after the turn that runs, or to the next start when this session is on its way out
        if (!rec.owed) {
          rec.owed = true
          this.save(rec)
        }
        return 'delivered'
      case 'idle':
        await this.deliver(rec)
        return 'delivered'
      default:
        retry.oweMessage(rec, this.p.clock)
        this.save(rec) // now: a wait that is already on (a Resume's) saves nothing of its own
        return this.begin(rec, thread)
    }
  }

  /** The supervisor observes settled launch changes even when no message arrives. */
  async checkLaunch(threadId: string): Promise<void> {
    const [rec, thread] = [this.recs.get(threadId), this.thread(threadId)]
    if (!rec || !thread || rec.parkAfterTurn) return
    if (rec.warm && !launchChanged(rec, thread, this.p) && !overLimit(this.recs.values(), this.p)) return
    if (rec.warm) return this.endChild(rec, 'idle', 'parked') // ended, never restarted: nobody is waiting for it
    if (folderReplaced(rec, thread) && !this.paid(rec)) return void (await this.retryBegin(rec, thread))
    if (launchChangeSettled(rec, thread, this.p.clock.now(), this.p)) await this.parkForUpdate(rec)
  }

  /** A chat kept up for Remote Control that rests after a restart of Talos, or once the plan's limit has reset: started with nothing to deliver. */
  keepUp(threadId: string): void {
    const [rec, thread] = [this.recs.get(threadId), this.thread(threadId)]
    if (!rec || !thread || rec.state !== 'parked' || rec.warm) return
    if (rec.beginning || rec.ending || rec.holdTimer !== null || rec.resumeTimer !== null) return
    if (!this.detached && !this.draining && comesBack(rec, this.p.clock.now())) void this.begin(rec, thread)
  }

  private async parkForUpdate(rec: Rec): Promise<void> {
    if (rec.state === 'running' && !rec.parkAfterTurn) this.waitToPark(rec, 'update')
    else if (rec.state === 'idle') {
      this.sayLoopStopped(rec, 'update')
      await this.endChild(rec, 'update', 'parked')
    }
  }

  /** Starts (once) or ends the switch hold the router reads (`sdk_switching_until`), bounded by SDK_HOLD_S. */
  private switchHold(rec: Rec, on: boolean): void {
    const until = on ? (rec.switchingUntil ?? this.p.clock.now() + SDK_HOLD_S * 1000) : null
    if (until === rec.switchingUntil) return
    rec.switchingUntil = until
    this.save(rec)
  }

  rewind(threadId: string, request: RewindRequest) {
    const rec = this.recs.get(threadId)
    if (rec) return rewindStoredThread(rec, this.p, request, this, () => !this.detached && this.save(rec))
  }

  /** The owner's park (or the cap's, `until` the plan's limit resets): after the turn that is running, if one is. Answers with the waiting start it cancelled, if any. */
  async park(threadId: string, why: 'owner' | 'cap' | 'idle', until?: string): Promise<CancelledStart | undefined> {
    if (this.restoring.has(threadId)) await this.restoring.get(threadId)
    const rec = this.recs.get(threadId)
    if (!rec) return
    if (until) rec.limitUntil = Date.parse(until)
    const cancelled = parkHeldStart(rec, this.p.clock, () => this.save(rec), why === 'owner')
    if (cancelled) return cancelled
    if (rec.state === 'running') {
      if (why !== 'idle') this.waitToPark(rec, why)
      if (why === 'owner') this.save(rec) // its background work is not told of after a restart
      return
    }
    if (rec.state === 'idle') {
      this.sayLoopStopped(rec, why)
      await this.endChild(rec, why, 'parked')
    } else if (rec.state === 'stopping') await rec.ending?.done
  }

  private quiet(r: Rec): boolean {
    return (
      this.nap.rests(r) &&
      !r.warm &&
      !r.hasCrons &&
      !staysUp(r) &&
      !holdsBackground(r) &&
      !reportDue(r, this.p.clock.now())
    )
  }

  private readonly canRest = (r: Rec): boolean =>
    this.quiet(r) &&
    !r.permission?.chosen && // it would go with the session, and the next one may ask less
    !asksOwner(r) &&
    !r.asks.pending().length &&
    !this.p.holdsOpen?.(r.id) &&
    (!this.p.messageWaits || this.p.messageWaits(r.id) === false)

  async trimIdle(available: (id: string) => boolean): Promise<void> {
    if (this.draining || this.detached) return
    const excess = excessIdle(this.recs.values(), this.p, (r) => available(r.id) && this.canRest(r))
    await Promise.all(excess.map((r) => this.endChild(r, 'idle', 'parked')))
  }

  /** Before an update the bridge has already checked open cards, jobs and wakes (memory-rest.ts). */
  async rest(threadId: string): Promise<void> {
    const rec = this.recs.get(threadId)
    if (rec && this.quiet(rec) && !this.p.messageWaits?.(threadId)) await this.park(threadId, 'idle')
  }

  /** The owner's Stop on the turn that is running: interrupted, or the session ended when that is not answered in time (owner-stop.ts). */
  interrupt(threadId: string, turn: string, how?: OwnerStopHow) {
    const agent = this.recs.get(threadId)?.agent ?? null
    return ownerStop(
      forStop(this.recs.get(threadId), this.p),
      turn,
      {
        bound: (p) => bounded(this.p.clock, p, this.bounds.interruptMs),
        say: (t) => this.say(threadId, t),
        who: agent === null ? undefined : agentName(agent),
        settle: (r) => {
          clearRequestWatch(r, this.p.clock)
          if (!how?.words) this.stoppedByOwner(r, turn) // not when Talos ends a silent turn: its message was never answered
        },
        save: (r) => this.save(r),
        cancelSteer: (r) => releaseSteer(r, this.p.clock),
        waits: (since) => this.p.messageWaits?.(threadId, since),
        end: (r, interrupted) => this.endChild(r, 'owner', 'parked', interrupted),
      },
      how,
    )
  }

  /** The stopped turn's messages are done before the interrupt goes out: neither its child's death nor a restart gives them again. */
  private stoppedByOwner(rec: Rec, turn: string): void {
    settleFirstTurn(rec, this.p.first, true)
    try {
      this.p.endStoppedTurn?.(rec.id, Date.parse(turn), rec.pointerTurn)
    } catch {
      this.p.audit('sdk_stop_not_settled', { thread: rec.id })
    }
  }

  /** The request watch ran out (request-watch.ts): the turn is ended as the owner's Stop ends it. */
  private readonly requestSilent = requestFire({
    audit: (e, f) => this.p.audit(e, f),
    name: (id) => this.nameOf(id),
    who: (rec) => agentName(rec.agent),
    stop: (rec, turn, how) => this.interrupt(rec.id, turn, how),
  })

  /** The owner's stop: interrupt, end the stream, entry off. */
  async stop(threadId: string): Promise<void> {
    if (this.restoring.has(threadId)) await this.restoring.get(threadId)
    const rec = this.recs.get(threadId)
    if (!rec) return
    clearTimers(rec, this.p.clock)
    rec.holdSince = null // the owed pointer is kept: the next start delivers it
    this.switchHold(rec, false) // the owner ended it: the router's message is not kept from Main for a hold that no longer runs
    if (rec.state === 'running' || rec.state === 'idle' || rec.state === 'starting') {
      await this.endChild(rec, 'stop', 'off')
    } else if (rec.state === 'stopping') {
      if (rec.ending) rec.ending.endAs = 'off'
      await rec.ending?.done
    } else {
      // A start can be waiting for another session to release a slot before it owns a query.
      rec.gen++
      if (rec.child && (await reapChild(rec, this.p, this.bounds))) forgetChild(rec)
      rec.entry = { ...rec.entry, error: null, stopped_why: null }
      this.go(rec, 'off')
    }
  }

  /** The bridge is going away: every child is let go and nothing is written, so the next bridge finds the entries as they were. */
  detach(): void {
    this.detached = true
    for (const rec of this.recs.values()) detachChild(rec, this.p, this.bounds)
  }

  /**
   * The thread is not an sdk thread any more (config.json says `cli` or it is gone): hand it over to the pane engine. Only at idle, or
   * on the owner's stop: a turn that is running is let finish first. In order: the session ends (the child's group is proved gone, by
   * pid and start time), the session id is left for the pane engine, the entry is deleted, and only then does the thread stop being
   * this runner's (`owns`), which is what lets a pane start. Asked again each tick until it is done.
   */
  async switchOut(threadId: string): Promise<void> {
    if (this.restoring.has(threadId)) await this.restoring.get(threadId)
    if (this.unread.ids.has(threadId)) await this.adopt(threadId) // its session id is in the file: handed over once that reads
    const rec = this.recs.get(threadId)
    if (!rec) return void (this.detached || this.unread.leaving(threadId))
    if (this.p.runtime(threadId) === 'sdk') return void (rec.holdSince === null && this.switchHold(rec, false)) // the SDK's again, no pane awaited: no stamp
    this.switchHold(rec, true) // the router is told (in the file): its messages wait for the hold, not for Main's deadline
    for (const k of ['holdTimer', 'resumeTimer', 'retryTimer'] as const) clearTimer(rec, this.p.clock, k)
    if (rec.state === 'running') return
    if (rec.state === 'idle') await this.endChild(rec, 'owner', 'parked')
    else if (rec.state === 'stopping') await rec.ending?.done
    if (rec.state !== 'parked' && rec.state !== 'off' && rec.state !== 'failed') return
    if (rec.child) {
      if (!(await reapChild(rec, this.p, this.bounds)))
        return this.p.audit('sdk_switch_waits', { thread: threadId, why: 'group alive' })
      forgetChild(rec)
    }
    // another agent's conversation is nothing for a pane, and the entry is what says whose thread this is: kept, unless it is Claude's again
    const saved = this.p.threads()?.find((t) => t.id === threadId)?.agent
    if (rec.agent !== null && this.p.agentOf?.(threadId, saved) !== 'claude') return this.switchHold(rec, false)
    // the session id and a message still owed go to the pane engine, which starts for it (a message is never left for Main)
    // The id is left BEFORE the entry goes: a crash between the two leaves both (the pane engine skips an owned thread); the reverse could lose the id.
    if (this.p.runtime(threadId) === 'sdk') return
    this.p.handoff?.give(
      threadId,
      rec.agent === null ? rec.entry.session_id : null,
      rec.owed && !this.paid(rec),
      ranFolder(rec),
    )
    if (!this.p.store.delete(threadId)) return this.p.audit('sdk_switch_waits', { thread: threadId, why: 'file' })
    this.recs.delete(threadId)
    this.p.audit('sdk_switched_out', { thread: threadId })
  }

  /** The pane engine handed this thread over (a switch to sdk): a message it left owed is delivered by a start, with no wake needed. */
  async acceptHandoff(threadId: string): Promise<void> {
    await this.adopt(threadId)
    const thread = this.thread(threadId)
    if (!thread || this.p.runtime(threadId) !== 'sdk' || this.detached || this.draining) return
    if (this.unread.ids.has(threadId)) return
    const rec = this.recOf(thread)
    const h = this.takeHandoff(rec)
    if (h === null || h === 'unwritable') return
    if (handedOver(rec, this.p)) this.go(rec, 'parked')
    if (h.owed) await this.notify(threadId)
    else if (staysUp(rec)) void this.begin(rec, thread)
  }

  /** The threads this runner restored with a message still owed and no session up: started once, when the thread list is known. */
  owedIds(): string[] {
    return [...this.recs.values()].filter((r) => owedStart(r) && !this.paid(r)).map((r) => r.id)
  }

  /** Takes what the pane engine left for this thread: the conversation to go on with, and a message left owed (runner-util.ts). */
  private readonly takeHandoff = (rec: Rec): Handoff | null | 'unwritable' =>
    takeHandoffFor(rec, this.p.handoff, () => this.save(markSaved(rec, this.p)))

  /** The turns that run now are ended by Talos, not by a crash: the next bridge goes on with them (rerun.ts). */
  private planCut(): void {
    for (const rec of this.recs.values())
      if (rec.state === 'running' && rec.turn && !rec.turn.planned) {
        rec.turn = { ...rec.turn, planned: true }
        this.save(rec)
      }
  }

  /** A planned stop: wait (at most `ms`) for the turns that work to end, so none of them is cut. Nothing new is started meanwhile. */
  async drain(ms: number = DRAIN_MS): Promise<void> {
    this.draining = true
    this.planCut() // first: what comes after this can be ended at any moment
    const until = this.p.clock.now() + ms
    // a turn that waits for the owner does not end by waiting: it is cut as it is, and the thread says so (rerun.ts `waits`)
    const busy = () =>
      [...this.recs.values()].some(
        (r) => (r.state === 'running' && r.asks.ownPending() === 0) || (r.state === 'starting' && !r.warm),
      )
    while (busy() && this.p.clock.now() < until) await new Promise<void>((r) => this.p.clock.setTimeout(r, 200))
    this.planCut() // a message put into a turn has begun one of its own
  }

  // ---- one start ----
  private readonly paid = (rec: Rec): boolean => debtPaid(rec, this.p, this.save.bind(this))
  private readonly begin = (rec: Rec, thread: WorkerThread): Promise<NotifyResult> =>
    retry.guardedBegin(rec, () => this.beginOnce(rec, thread), this.failThrown)

  /** A start that threw (the plan, or a step after it) is a failed start, never a thread left `starting`. */
  private readonly failThrown = async (rec: Rec, e: unknown): Promise<NotifyResult> => {
    if (this.restoring.has(rec.id)) throw e // a restore's own start: restoreFailed records it (and keeps the message owed)
    if (rec.state !== 'starting') this.go(rec, 'starting') // a failure is a move from a start
    return this.failStart(rec, e instanceof Error ? e.message : String(e), 'plan_threw', true).then(
      () => 'failed' as const,
    )
  }

  private async beginOnce(rec: Rec, thread: WorkerThread): Promise<NotifyResult> {
    rec.diag = undefined // a start that fails before it spawns has no child's stderr or exit to report
    const p = this.p
    const generation = rec.gen
    const cancelled = (): NotifyResult | null => this.stale(rec, generation)
    const skipped = cancelled()
    if (skipped) return skipped
    this.paid(rec) // an asked or held start goes on, with no pointer for a message that is gone
    const now = p.clock.now()
    const paneHeld = p.paneHolds?.(rec.id) === true
    if (stampHold(rec, now, paneHeld)) this.save(rec)
    const hold = (why: string, retryMs = HOLD_RETRY_MS, limitMs = CAP_HOLD_MS): NotifyResult => {
      rec.holdWhy = why
      if (now - retry.heldFrom(rec, limitMs) > limitMs) {
        // the hub's own deadline has handed the message to main by now (for a start that waits for the pane engine: the switch hold ended)
        p.audit('sdk_hold_expired', { thread: rec.id, why })
        rec.owed = false
        rec.rerunNext = false
        rec.holdSince = null
        this.switchHold(rec, false)
        this.save(rec)
        if ((!wakesForWork(rec) && !goesOn(rec)) || paneHeld) return 'held' // no hub deadline runs for these: tried on
      }
      if (limitMs !== CAP_HOLD_MS) this.switchHold(rec, true) // waiting for the pane engine: the router keeps the message from Main too
      p.audit('sdk_start_held', { thread: rec.id, why })
      clearTimer(rec, this.p.clock, 'holdTimer')
      rec.holdTimer = p.clock.setTimeout(() => {
        rec.holdTimer = null
        const t = this.thread(rec.id)
        if (t && (rec.state === 'parked' || rec.state === 'off' || rec.state === 'failed')) void this.begin(rec, t)
      }, retryMs)
      return 'held'
    }
    // one owner at a time: while the pane engine still has this thread (its turn may run minutes), the message waits, owed, for SDK_HOLD_S
    if (paneHeld) return hold(HOLD.pane, SWITCH_RETRY_MS, SDK_HOLD_S * 1000)
    const wait = p.sealOk() ? p.startGate?.(thread) : { why: p.sealWhy?.() ?? 'the host seal is not intact' }
    if (wait) return hold(wait.why, wait.retryMs)
    const env = p.loginEnv()
    if (!env) return hold(HOLD.login)
    if (crashLooping(rec.entry.restarts, now)) {
      this.go(rec, 'starting') // a failure is a move from a start (the table has no parked -> failed); a restored entry can meet this
      this.fail(rec, 'crash_loop', `${rec.entry.restarts.length} exits in a short time`)
      return 'failed'
    }
    // a session id the pane engine left for this thread (a switch to sdk) is the conversation to go on with, in the folder it ran in
    if (this.takeHandoff(rec) === 'unwritable') return hold(HOLD.handoff)
    const unknown = folderProblem(rec, thread)
    if (unknown) {
      this.go(rec, 'starting') // as above
      this.fail(rec, 'start_failed', unknown)
      return 'failed'
    }
    // who answers, before anything is built for the start; a choice that cannot be followed starts nothing, never Claude instead
    const who = p.agentOf ? p.agentOf(rec.id, thread.agent) : (thread.agent ?? null)
    const chosen = typeof who === 'object' && who !== null ? who : chooseAgent(who, rec.agent)
    const driver = chosen && 'id' in chosen && thread.inPane ? { refused: inPaneLine(chosen.name) } : chosen
    if (driver && 'refused' in driver) {
      this.go(rec, 'starting') // as above
      this.say(rec.id, driver.refused)
      this.fail(rec, 'start_failed', driver.refused)
      return 'failed'
    }
    // the live cap: a quiet SDK session of ours makes room; none that can, over the limit or hold (cap-room.ts)
    const [max, elsewhere] = [p.maxLive?.() ?? null, p.liveElsewhere?.() ?? 0]
    const room = roomFor(this.recs.values(), now, max, elsewhere, p.keepLive?.() ?? null, this.canRest)
    if (room === 'hold') {
      const held = hold(HOLD.cap)
      this.say(rec.id, waitingLine(rec, this.recs.values(), max, elsewhere, this.nameOf))
      return held
    }
    if (typeof room === 'object') {
      this.say(room.id, parkLine(rec, room, this.nameOf(room.id))) // a loop lives only in the child
      await this.endChild(room, 'cap', 'parked')
      return cancelled() ?? this.begin(rec, thread)
    }
    clearTimer(rec, this.p.clock, 'holdTimer')
    clearTimer(rec, this.p.clock, 'resumeTimer')
    // a group of an earlier child that could not be ended is ended now: never two children for one thread
    if (rec.child) {
      const gone = await reapChild(rec, this.p, this.bounds)
      const skipped = cancelled()
      if (skipped) return skipped
      if (!gone) return hold(HOLD.child)
      forgetChild(rec)
    }
    p.first?.recover(rec.id, rec.entry.cwd, rec.entry.session_id) // what a session that could not be ended until now had been given
    rec.holdSince = null
    this.switchHold(rec, false) // only now: a hold just above still waits, so the router must too
    const session = { ...prepareSession(rec, thread, p, env, now, driver?.id ?? null), env, driver }
    this.go(rec, 'starting')
    p.trace?.begin?.(rec.id)
    const { out, dropped } = await launchPastStall(this.tryHost, rec, thread, session)
    if ('result' in out) return out.result
    if ('stalled' in out) {
      await this.failStart(rec, STALL_FAILED_DETAIL, 'init_timeout')
      return 'failed'
    }
    if (rec.gen === out.up && rec.state === 'starting') {
      this.say(rec.id, overLine(rec, room === 'over', p))
      tellGone(rec, session.gone, p)
      if (!session.resume) {
        forgetCut(rec) // a new conversation knows nothing of it: the router tells the owner
        rec.replyNote = null
      }
      if (out.mode === 'c') {
        // the session is up without the servers: the owner is told once, by name (a name is cleaned and cut, a definition never read)
        p.audit('sdk_mcp_dropped', { thread: rec.id, servers: dropped.slice(0, 20).map(safeMcpName).join(',') })
        this.say(rec.id, mcpDroppedLine(this.nameOf(rec.id), dropped))
      }
      // the message that started this goes in now (the pointer); with none owed the session waits
      const current = this.thread(rec.id)
      if (current && launchChanged(rec, current, this.p))
        await this.endChild(rec, rec.warm ? 'idle' : 'update', 'parked')
      else if (goesOn(rec)) this.goOn(rec)
      else if (rec.owed) await this.deliver(rec)
      else if (wakesForWork(rec)) {
        rec.turn = { tools: true, rerun: false, open: {} } // no message to give again: cut, it goes on, or the owner is asked
        this.intoTurn(rec, withLostWork(rec, null, p.clock.now()), false)
      } else {
        this.go(rec, 'idle')
        this.armIdle(rec, rec.warm ? WARM_IDLE_MS : undefined)
      }
    }
    return rec.state === 'failed' ? 'failed' : 'started'
  }

  /** Is the start that began at generation `gen` no longer this runner's to go on with? The result to give then, else null. */
  private stale(rec: Rec, gen: number): NotifyResult | null {
    if (this.detached) return 'unavailable'
    if (this.recs.get(rec.id) !== rec || this.p.runtime(rec.id) !== 'sdk') return 'not_sdk'
    if (this.draining || rec.gen !== gen) return 'delivered'
    return null
  }

  /** A message for a resting session: its turn starts with the message itself when it can, else with the pointer (first-turn.ts). */
  private deliver(rec: Rec): Promise<void> {
    const rests = () => !!rec.input && !rec.input.ended && !rec.ending && !this.detached && !this.nap.active(rec)
    if (this.p.first && !rec.owed) {
      rec.owed = true // until it is in: a stop or a crash leaves it for the next start
      this.save(rec)
    }
    clearTimer(rec, this.p.clock, 'idleTimer')
    // with a cut turn that nobody said goes on, the line goes in: it carries the word about that
    return startWithMessage(rec, this.leftCut(rec) ? undefined : this.p.first, {
      rests,
      line: () => this.pointer(rec),
      put: (text, turn) => {
        rec.owed = false
        this.toldCut(rec, false)
        rec.turn = { tools: false, rerun: false }
        this.intoTurn(rec, firstRequestText(text, THREAD_FIRST_LINE), false, turn)
      },
      more: () => void (this.p.messageWaits?.(rec.id) !== false && this.notify(rec.id)),
    })
  }

  /** Types the pointer line into the session's stream; the session is in a turn from here. */
  private pointer(rec: Rec): void {
    if (!rec.input || rec.input.ended || this.nap.wake(rec)) return
    rec.owed = false
    const began = rec.rerunNext ? rec.rerunOf : undefined
    rec.turn = { tools: false, rerun: rec.rerunNext, ...(began ? { began } : {}) }
    rec.rerunNext = false
    const left = this.leftCut(rec)
    const tapped = asksOwner(rec) && !left // before the question is over
    this.toldCut(rec, left)
    this.intoTurn(rec, withLostWork(rec, this.messageLine(left), undefined, tapped), true)
  }

  /** Does a message come while the owner is asked about a cut turn, and it is not their Go on? */
  private leftCut(rec: Rec): boolean {
    return asksOwner(rec) && !this.p.goneOn?.(rec.id, rec.entry.cut_turn?.at ?? '')
  }

  private messageLine(left: boolean): string {
    const line = WORKER_POINTER_TEXT
    return left ? `${line} ${CUT_LEFT_WORDS}` : line
  }

  /** That message is in: the question is over, and the thread hears that the old work was left. */
  private toldCut(rec: Rec, left: boolean): void {
    if (asksOwner(rec)) rec.entry = { ...rec.entry, cut_turn: null, cut_left: isoOf(this.p.clock.now()) }
    if (left) this.say(rec.id, CUT_LEFT_LINE)
  }

  /** The turn a crash or a restart cut goes on, once; a message that waits is read first (rerun.ts). */
  private goOn(rec: Rec): void {
    const unread = rec.owed
    rec.owed = false
    rec.rerunNext = false
    rec.turn = { tools: false, rerun: true }
    this.say(rec.id, GOES_ON_LINE)
    const all = rec.replyNote === 'sent' ? ` ${REPLY_WAS_ALL}` : ''
    const goOn = withLostWork(rec, continuePrompt(unread), undefined, goesOnPlanned(rec))
    this.intoTurn(rec, `${this.withReplyNote(rec, goOn)}${all}`, unread)
  }

  /** The line with the word on the reply a cut turn was sending, which is then told. */
  private withReplyNote(rec: Rec, line: string): string {
    const note = rec.replyNote
    rec.replyNote = null
    return note ? `${line} ${REPLY_WORDS[note]}` : line
  }

  /** One user message that starts a turn: the idle timer is cleared, the turn's tools start empty, the session is running. */
  private intoTurn(rec: Rec, text: string, pointerTurn: boolean, uuid?: string): true {
    clearTimer(rec, this.p.clock, 'idleTimer')
    rec.seen = { tools: [] }
    rec.pointerTurn = pointerTurn
    if (rec.state !== 'running') this.debt.turnStarts(rec) // a turn right after another goes on with what that one read
    const sent = userText(text.startsWith('/') ? text : this.withReplyNote(rec, text), uuid)
    rec.sentUuid = sent.uuid ?? null
    rec.input?.push(sent)
    const now = turnStamp(rec, this.p.clock.now())
    rec.entry = { ...rec.entry, turn_started_at: now, last_active_at: now }
    this.go(rec, 'running')
    startRequestWatch(rec, this.p.clock, this.requestSilent)
    return true
  }

  private async pump(rec: Rec, q: SdkQuery, gen: number): Promise<void> {
    const finishedResults = new Set<string>()
    let err: unknown = null
    try {
      for await (const m of q as AsyncIterable<SdkMessage>) {
        if (rec.gen !== gen) return
        if (typeof m?.type !== 'string' || emptyTaskNotification(m)) continue
        if (m.type === 'result' && typeof m.uuid === 'string' && m.uuid.length > 0) {
          if (finishedResults.has(m.uuid)) continue
          finishedResults.add(m.uuid)
        }
        rec.reply.offer(m)
        rec.asks.noteStep(m)
        rec.last?.message(m)
        this.onMessage(rec, rec.asks.result(m.type === 'result' && rec.last ? rec.last.result(m) : m))
      }
    } catch (e) {
      err = e
    }
    if (rec.gen !== gen) return
    // the stream's end is not the child's: its group is ended and proved gone first
    // parked at once: a message, a Stop or a Restart then meets a sleeping thread, not one on its way out
    if (rec.warm && rec.state === 'idle') return this.dropWarm(rec, 'ended')
    const warm = rec.warm !== null
    const gone = rec.child ? await reapChild(rec, this.p, this.bounds) : true
    if (rec.gen !== gen) return
    if (warm && gone && !rec.ending && rec.state === 'starting') return this.dropWarm(rec, 'ended')
    this.childEnded(rec, err, gone)
  }

  private onMessage(rec: Rec, m: SdkMessage): void {
    noteTaken(rec, m)
    rec.remote?.message(m)
    const echo = steerEcho(rec, m, this.p.clock, this.late)
    if (echo.started) openTurn(rec, turnStamp(rec, this.p.clock.now()))
    if (echo.changed) this.save(rec)
    if (echo.dropped) this.steerLate(rec, false)
    this.p.usage?.(rec.id, rec.entry.session_id ?? '', m, rec.q, rec.input?.nextMessage) // never throws (usage/sdk-usage-recorder.ts)
    try {
      if (!this.nap.active(rec)) this.p.trace?.append(rec.id, m) // nobody asked for a compaction: not shown
    } catch {
      // a trace that cannot be written never stops the session
    }
    this.debt.feed(rec, m)
    if (noteBackgroundTasks(rec, m, this.p.clock.now()) && this.nap.rests(rec)) this.armIdle(rec)
    if (workChanged(rec)) this.save(rec)
    noteRequestFrame(rec, m, this.p.clock, this.requestSilent) // a subagent's frames too: only the retry wait reads them
    noteSteerMoves(rec, m, this.p)
    if (m.parent_tool_use_id != null || this.nap.frame(rec, m)) return // frame: a compaction before sleep, no turn
    if (recordReportedMode(rec, m, (line) => this.say(rec.id, line))) this.save(rec)
    if (m.type === 'system' && m.subtype === 'init') {
      rec.initCommands = initCommandNames(m.slash_commands)
      if (typeof m.session_id === 'string' && isSessionId(m.session_id) && m.session_id !== rec.entry.session_id) {
        // the session id the child really runs: kept, and the one it replaced is not lost
        rec.entry = withSessionId(rec.entry, m.session_id)
        this.save(rec)
      }
      return
    }
    noteRoot(rec, m, this.p.clock.now())
    const looks = (command: string) =>
      onlyLooks(command, rec.entry.cwd, { home: this.p.homePaths.home, userHome: homedir() })
    if (recordToolUse(rec, m, looks, this.p.clock.now())) this.save(rec)
    if (m.type !== 'result') {
      // a turn Claude starts by itself while idle (a background task ended): it is a turn, so no idle park or switch cuts it
      if (rec.state === 'idle' && startsTurn(m)) {
        this.debt.turnStarts(rec)
        clearTimer(rec, this.p.clock, 'idleTimer')
        const now = turnStamp(rec, this.p.clock.now())
        rec.entry = { ...rec.entry, turn_started_at: now, last_active_at: now }
        rec.turn = { tools: true, rerun: false, open: {} } // no message to give again: cut, it only goes on
        recordToolUse(rec, m, looks, this.p.clock.now()) // its first frame can be a call
        this.go(rec, 'running')
      }
      return
    }
    const ownersEnd = !!rec.ending || rec.stoppedTurn === (rec.entry.turn_started_at ?? '') // an end or Stop the owner asked for
    // a turn that ended with its message unclaimed (a channel tool refused, or the inbox never read) is told at once, by names only; one the owner's own park or stop interrupted is not judged
    rec.asks.withdrawTurn(ownersEnd) // the turn is over: only a living helper's ask outlives it, and none after a Stop
    if (rec.state === 'running' && !ownersEnd && jobResult(rec, m)) return void this.jobEnded(rec, m)
    const steer = steerResult(rec, m, this.p.clock, this.late, ownersEnd)
    const told = this.p.signInTold?.(rec.id) === true // its sign-in line is the owner's one line for the turn
    const failed = 'agent_stop' in m // another agent's failed turn says itself why (stop-reason.ts)
    const back = settleFirstTurn(rec, this.p.first, ownersEnd || tookMessage(m)) // the owner's Stop never brings the message again
    const unclaimed = ownersEnd || told || failed ? null : judgeTurn(rec.seen, m, rec.pointerTurn || back)
    const nowMs = this.p.clock.now()
    const limit = noteLimit(rec, m as { api_error_status?: unknown }, ownersEnd, {
      hit: hitForResult(m as { result?: unknown; errors?: unknown }, rec.seen.limit, rec.lastLimit, nowMs),
      nowMs,
      zone: ownerZone(this.p.homePaths.home),
    })
    forgetTurn(rec, ownersEnd)
    rec.sentUuid = steer === 'hold' ? rec.steer.pending : null // held: the steer's own turn is the one that runs next
    rec.turn = null
    if (goesOn(rec)) forgetCut(rec)
    if (unclaimed) reportUnclaimed(this.p.audit, rec.id, unclaimed, (line) => this.say(rec.id, line))
    this.p.turnUsage?.(rec.id, m, rec.entry.turn_started_at)
    if (!ownersEnd && !told)
      this.say(rec.id, notedStop(this.p.audit, rec.id, m, this.nameOf(rec.id), limit, agentName(rec.agent)))
    const at = isoOf(this.p.clock.now())
    rec.entry = turnEnded(rec, at, this.p)
    if (rec.state !== 'running' || steer === 'hold') {
      this.save(rec)
      return
    }
    const current = this.thread(rec.id)
    if (rec.owed && current && launchChanged(rec, current, this.p)) rec.parkAfterTurn ??= 'update'
    if (rec.parkAfterTurn || steer === 'restart' || this.p.runtime(rec.id) !== 'sdk') {
      const why = rec.parkAfterTurn ?? (steer === 'restart' ? 'restart' : 'owner')
      this.finishPark(rec, why)
      return
    }
    if (this.debt.end(rec, m, ownersEnd, !!unclaimed)) return
    if (rec.owed && !this.draining && !this.paid(rec)) {
      this.pointer(rec)
      return
    }
    this.go(rec, 'idle')
    this.armIdle(rec)
  }

  /** A background job's own turn ended before ours began (steer.ts `jobResult`): ours stays open, clean of the other's record. A failure says no line: our turn comes next and tells its own. */
  private jobEnded(rec: Rec, m: SdkMessage): void {
    this.p.turnUsage?.(rec.id, m, null)
    rec.seen = { tools: [], limit: rec.seen.limit }
    if (rec.steer.held) holdAgain(rec, this.p.clock, this.late)
    else {
      if (rec.turn) rec.turn = { ...rec.turn, tools: false }
      startRequestWatch(rec, this.p.clock, this.requestSilent) // our message's request starts now
    }
    this.save(rec)
  }

  /** The held turn lost its steer. Dropped: the pointer goes in, through the same gate as a turn's end. Silent (the CLI may still run it): the child ends first, the message stays owed and a start delivers it once. */
  private steerLate(rec: Rec, silent: boolean): void {
    releaseSteer(rec, this.p.clock)
    if (rec.state !== 'running' || rec.ending) return
    if (silent) this.p.audit('sdk_steer_silence', { thread: rec.id }) // the owner did nothing: Talos ends a silent child to deliver
    if (silent) this.say(rec.id, steerSilenceLine(this.nameOf(rec.id)))
    if (silent || rec.parkAfterTurn || this.p.runtime(rec.id) !== 'sdk') {
      const why = rec.parkAfterTurn ?? (silent ? 'steer_silence' : 'owner')
      this.finishPark(rec, why)
    } else if (this.draining) {
      this.go(rec, 'idle')
      this.armIdle(rec)
    } else this.pointer(rec)
  }

  private waitToPark(rec: Rec, why: NonNullable<Rec['parkAfterTurn']>): void {
    deferPark(rec, why, this.p.clock, () => {
      if (rec.state === 'running' && rec.parkAfterTurn) this.finishPark(rec, rec.parkAfterTurn, true) // the wait ran out: the turn is cut
    })
  }

  private finishPark(rec: Rec, why: WorkerAsked, cut = false): void {
    if (cut) this.say(rec.id, turnCutSentence(why)) // the thread is told, as the pane engine does
    const turn = turnNow(rec)
    // the interrupt ends the turn before the child is gone. Its message is in the conversation, so it goes on also with no call made
    // (not after a park for room: nothing starts the session again)
    if (cut && turn && (why === 'update' || why === 'restart')) {
      // the interrupt's result clears the turn's start before the cut is judged: it is kept here, for a Stop to name
      const began = rec.entry.turn_started_at
      rec.cutPlanned = { ...turn, tools: true, open: turn.open ?? {}, planned: true, ...(began ? { began } : {}) }
    }
    if (rec.parkAfterTurn === 'restart' && !this.draining && this.p.runtime(rec.id) === 'sdk')
      // the thread was told that it restarts after this turn: a start that does not come up is told too
      void this.restart(rec.id, false).then((r) => {
        const late = notStartedLine(RESTART, r, rec.holdWhy, true, rec.state === 'failed')
        if (late) this.p.notice ? this.p.notice(rec.id, 'restart', late) : this.say(rec.id, late)
      })
    else {
      this.sayLoopStopped(rec, why)
      void this.endChild(rec, why, 'parked')
    }
  }

  /** Before an end the owner did not ask for: a /loop or scheduled job lives only in the child. A park for room says its own line (cap-room.ts). */
  private sayLoopStopped(rec: Rec, why: WorkerAsked): void {
    this.say(rec.id, loopStoppedLine(this.nameOf(rec.id), why, rec.hasCrons))
  }

  private readonly late = (rec: Rec): void => this.steerLate(rec, true)

  /** Only the live bridge can leave a permission request. It never goes into the thread's input. */
  checkPermission(): Promise<void> {
    return applyThreadPermission(this.p, this.recs, this.tryHost.mine, this.save.bind(this))
  }

  /** A slash command typed on the phone for this thread: run (a sleeping thread is woken for it), or answered in words (never dropped). */
  async slash(threadId: string, text: string, from: { owner?: boolean; at?: number } = {}): Promise<SlashAnswer> {
    const rec = this.recs.get(threadId)
    const inTime = await wakeForSlash(rec, text, {
      clock: this.p.clock,
      napping: () => !!rec && this.nap.active(rec),
      endNap: async () => rec && this.endChild(rec, 'idle', 'parked'),
      start: () => this.notify(threadId, 'resume'),
      cancel: () => rec && void parkHeldStart(rec, this.p.clock, () => this.save(rec)),
    })
    // the bridge saved an "off" as it arrived, whether or not the session can take the command now
    if (from.owner && (!inTime || !rec) && isRemoteOffLine(text)) return { ok: true, text: REMOTE_WORDS.offSaved }
    if (!inTime) return { ok: false, text: SLASH_WORDS.stale }
    if (this.p.runtime(threadId) !== 'sdk') return { ok: false, text: SLASH_WORDS.moved }
    if (/^\/compact(\s|$)/.test(text)) {
      await this.adopt(threadId)
      // never started: there is no conversation, and nothing a person could start. One the terminal still holds has its own there
      if (
        ['off', 'parked'].includes(this.stateOf(threadId)) &&
        !this.hasConversation(threadId) &&
        !this.p.paneHolds?.(threadId)
      )
        return { ok: false, text: SLASH_WORDS.compactTooShort }
    }
    const answer = await answerSlash(this.seat(rec, from.owner), text, from)
    if (rec && rec.idleTimer === null && rec.state === 'idle' && !this.nap.active(rec)) this.armIdle(rec) // Remote Control was turned off
    return answer
  }

  private seat(rec: Rec | undefined, owner?: boolean) {
    const type = (text: string) => {
      const typed = rec ? this.typeLine(rec, text) : false
      if (typed && owner && rec?.q && /^\/compact(\s|$)/.test(text)) this.p.compactAsked?.(rec.id, rec.q)
      return typed
    }
    return slashSeat(
      rec ?? null,
      (q, ms) => bounded(this.p.clock, q, ms ?? this.bounds.initMs),
      type,
      rec?.reply,
      undefined,
      {
        keepToggle: (n, on) => setMcpOff(this.p.homePaths.home, n, !on),
        home: this.p.homePaths.home,
        ...(rec
          ? {
              fit: (u) => fitContext(sdkContextPath(this.p.homePaths.home, rec.id), u),
              ...(rec.agent === null && rec.remote ? { remote: rec.remote } : {}),
            }
          : {}),
      }, // no signIn
    )
  }
  /** One user line that is not the pointer goes into an idle session as its own turn (no pointer, no re-run if cut). */
  private typeLine(rec: Rec, text: string): boolean {
    if (rec.state !== 'idle' || !rec.input || rec.input.ended || this.nap.active(rec)) return false
    rec.steer.maintenance = isNativeMaintenanceCommand(text.split(/\s/, 1)[0] ?? '')
    useWarm(rec, this.p)
    rec.last?.doubt(text)
    this.intoTurn(rec, text, false)
    return true
  }

  // ---- the end of a child ----

  /** An asked end: interrupt, end the stream, close; the entry settles when the child is gone. */
  private async endChild(rec: Rec, asked: WorkerAsked, endAs: 'parked' | 'off', interrupted = false): Promise<void> {
    if (rec.ending) return rec.ending.done
    if (!rec.q) {
      // A resume may still be reading history. Invalidate that start before releasing its slot.
      rec.gen++
      this.go(rec, 'stopping')
      this.go(rec, endAs)
      return
    }
    clearTimers(rec, this.p.clock)
    let finish: () => void = () => {}
    const done = new Promise<void>((r) => {
      finish = r
    })
    rec.ending = { asked, endAs, done, finish }
    rec.entry = askedEntry(rec.entry, asked)
    this.go(rec, 'stopping')
    const { q, input } = rec
    const gen = rec.gen
    try {
      if (!interrupted) await bounded(this.p.clock, Promise.race([q.interrupt(), done]), this.bounds.interruptMs) // an owner's stop has asked already
    } catch {
      // the child may be gone already, or it never answered: close it and end its group
    }
    if (rec.gen !== gen) return // detach closed this query and released the waiters
    input?.end()
    try {
      q.close()
    } catch {
      // already closed
    }
    const gone = await Promise.race([reapChild(rec, this.p, this.bounds, this.bounds.graceMs), done])
    if (gone === undefined) return // the pump settled the end, or detach took over cleanup
    // Even a query without a registered process may leave its iterator open after close.
    await bounded(this.p.clock, done, this.bounds.interruptMs).catch(() => undefined)
    if (rec.ending?.done === done && rec.gen === gen) {
      rec.gen++
      this.childEnded(rec, null, gone)
    }
    await done
  }

  /** A start that failed after its child may have been spawned: the stream is let go, the group ended, and the thread is `failed`. */
  private async failStart(rec: Rec, detail: string, cause?: retry.StartFailCause, keepOwed = false): Promise<void> {
    const warm = rec.warm !== null
    sayStartFailed(this.p, rec, detail) // before the child is ended: its exit is then ours
    if (await reapChild(rec, this.p, this.bounds)) forgetChild(rec)
    if (warm && rec.state !== 'starting') return // stopped meanwhile: nothing to report
    if (warm && !rec.warm && rec.owed) return this.dropWarm(rec, 'start_failed')
    this.fail(rec, 'start_failed', detail, cause, keepOwed) // a start that threw keeps its message owed, as a restore that threw does
  }

  private childEnded(rec: Rec, err: unknown, gone: boolean): void {
    const p = this.p
    this.debt.abandon(rec) // what the child read is the restart report's business now
    settleFirstTurn(rec, p.first, !!rec.ending && rec.sentUuid === null) // before the end is in the file: a cut turn's message waits again
    const now = p.clock.now()
    const at = isoOf(now)
    const asked = rec.ending?.asked ?? null
    const { cutPlanned } = rec
    rec.cutPlanned = null
    const wasState = rec.state
    if (!rec.ending) {
      // what the child ran in the background is gone with it: the cut turn is judged by it, and the next session hears of it
      rec.turn = turnNow(rec)
      const lost = runningWork(rec)
      if (lost.length > 0) rec.lostWork = lost
    }
    rec.parkAfterTurn = null
    clearTimers(rec, this.p.clock)
    if (rec.ending && rec.steer.started) rec.owed = rec.steer.after
    releaseSteer(rec, this.p.clock)
    rec.q = null
    rec.remote?.ended()
    rec.input = null
    p.release?.(rec.id)
    if (gone) forgetChild(rec)
    else rec.reaping = null // its group is still there: the entry keeps the pid, and the next start ends it first
    if (!rec.exitedTold && !rec.warm) {
      rec.exitedTold = true
      const text = err instanceof Error ? err.message : ''
      if (!rec.ending) this.p.trace?.error(rec.id, text) // no text (a clean end): only the streamed text is kept
    }
    if (!gone) {
      rec.ending?.finish()
      rec.ending = null
      this.fail(rec, 'start_failed', 'the session ended, but some of its processes did not')
      return
    }
    if (rec.ending) {
      const { endAs, finish } = rec.ending
      rec.ending = null
      if (rec.turn && goesOn(rec)) forgetCut(rec) // ended while it went on; a start that ends before that still owes it
      rec.turn = null // the owner's own park or stop is not a cut to run again
      if (cutPlanned && endAs === 'parked') {
        rec.turn = cutPlanned
        cutTurn(rec, p.audit, (line) => this.say(rec.id, line), now, cutLook(rec, p))
      }
      // the pointer owed stays owed: a park starts again for it once, as the pane engine does; the owner's stop leaves it for the next start
      rec.entry = { ...rec.entry, parked_at: endAs === 'parked' ? at : null, turn_started_at: null }
      this.go(rec, endAs)
      finish()
      if ((rec.owed || asked === 'update') && endAs === 'parked' && asked !== 'stop')
        this.startAgain(rec, 0, asked === 'update')
      return
    }
    if (wasState === 'starting') {
      this.fail(rec, 'start_failed', 'the session ended while it was starting', 'ended_starting')
      return
    }
    // an unasked end of a session that was up: a crash, counted toward the crash loop; a message still owed and untouched is delivered, once
    if (wasState === 'running') cutTurn(rec, p.audit, (line) => this.say(rec.id, line), now, cutLook(rec, p))
    else rec.turn = null
    const restarts = this.nap.active(rec) ? rec.entry.restarts : [...rec.entry.restarts, at].slice(-10)
    rec.entry = { ...rec.entry, restarts, stopped_why: 'crash', parked_at: at, turn_started_at: null }
    if (crashLooping(restarts, now)) {
      this.fail(rec, 'crash_loop', `${restarts.length} exits in a short time`)
      return
    }
    this.go(rec, 'parked')
    if (rec.owed || goesOn(rec) || comesBack(rec, now))
      this.startAgain(rec, (WORKER_BACKOFF_S[Math.min(restarts.length, WORKER_BACKOFF_S.length) - 1] ?? 60) * 1000)
  }

  /** A start for the pointer that is still owed, after `ms` (the crash backoff, or none after a cap or idle park). */
  private startAgain(rec: Rec, ms: number, updated = false): void {
    clearTimer(rec, this.p.clock, 'resumeTimer')
    rec.resumeTimer = this.p.clock.setTimeout(() => {
      rec.resumeTimer = null
      const t = this.thread(rec.id)
      if (
        t &&
        (rec.owed || updated || goesOn(rec) || comesBack(rec, this.p.clock.now())) &&
        !this.draining &&
        rec.state === 'parked' &&
        this.p.runtime(rec.id) === 'sdk'
      )
        void this.begin(rec, t)
    }, ms)
  }

  private fail(rec: Rec, code: string, detail: string, cause?: retry.StartFailCause, keepOwed = false): void {
    if (rec.warm) return void this.dropWarm(rec, code)
    recordFailure(rec, this.p.clock, code, detail, keepOwed)
    this.p.audit('sdk_failed', { thread: rec.id, code })
    rec.retryable = retry.startRetryable(cause)
    this.go(rec, 'failed')
    this.p.release?.(rec.id)
    if (rec.state === 'failed') retry.scheduleStartRetry(this.p, this.retryBegin, rec, cause)
  }

  private dropWarm(rec: Rec, code: string): void {
    this.p.audit('sdk_warm_failed', { thread: rec.id, code })
    const child = rec.child // what is left of its group is ended behind it
    void reapChild(rec, this.p, this.bounds).then((gone) => gone && rec.child === child && forgetChild(rec))
    dropChild(rec)
    clearTimers(rec, this.p.clock)
    this.go(rec, 'stopping')
    this.go(rec, 'parked')
    this.p.release?.(rec.id)
    if (rec.owed) this.startAgain(rec, 0) // a message came while it was being ended
  }

  /** A retry's start: only while this runner may start the thread (not shutting down, draining or switched away). */
  private readonly retryBegin = (rec: Rec, t = this.thread(rec.id)) =>
    t && !this.detached && !this.draining && this.p.runtime(rec.id) === 'sdk' ? this.begin(rec, t) : null

  /** The idle park comes `ms` from now (default: the thread's limit); a background task that still runs puts it off (background-tasks.ts). */
  private armIdle(rec: Rec, ms = (this.thread(rec.id)?.idleParkMin ?? DEFAULT_IDLE_PARK_MIN) * 60_000): void {
    armIdleTimer(rec, this.p.clock, ms, () => this.nap.sleep(rec, this.thread(rec.id), this.draining))
  }

  /** The one place a state is written (through moveTo), and the file's word with it. */
  private go(rec: Rec, to: SdkState): void {
    if (!moveTo(rec, to, (e, f) => this.p.audit(e, f))) return
    enterState(rec, to)
    retry.endStartRetryWait(rec, this.p.clock, to)
    this.save(rec)
  }

  private save(rec: Rec): boolean {
    if (this.p.store.save(rec.id, storedOf(rec))) return true
    this.p.audit('sdk_store_unwritable', { thread: rec.id })
    return false
  }

  private say(thread: string, text: string | null): void {
    if (text && !this.recs.get(thread)?.warm) void this.p.post(thread, text).catch(() => undefined)
  }

  private readonly nameOf = (id: string): string => this.thread(id)?.name || id
  private readonly thread = (id: string): WorkerThread | undefined => this.p.threads()?.find((t) => t.id === id)

  /** A session's record, made `off` the first time a thread is seen. */
  private recOf(thread: WorkerThread): Rec {
    return this.recs.get(thread.id) ?? this.newRec(thread.id, freshEntry(thread), 'off', null)
  }

  private newRec(id: string, entry: WorkerEntryT, state: SdkState, start: string | null): Rec {
    const cards = this.p.toolAsks
    // an ask that comes in a planned stop waits without a card, which would close a moment later: the next bridge's session asks again
    const sink = cards && {
      ...cards,
      ask: (a: Parameters<typeof cards.ask>[0]) => void (this.draining || cards.ask(a)),
    }
    const asks = recAsks(this.recs, id, sink, this.p.homePaths.home, (r) => this.save(r), this.thread)
    const rec = makeRec(id, entry, state, start, asks)
    const { clock, audit } = this.p
    const say = (text: string) => this.say(id, text)
    rec.remote = new RemoteControl({ home: () => this.p.homePaths.home, chat: id, clock, audit, say })
    this.recs.set(id, rec)
    return rec
  }
}
