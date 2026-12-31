// Thread sessions ("workers", docs/OPTION-C.md; the Mac's WorkerManager), the cross-platform core (P3d2). One tmux session per
// dedicated thread, started on request or by the hub's wake file, live once the hub has written its ready file after a verified
// hello, parked when it ends (its session id kept, so the next start resumes it). Every move is one WORKER_TRANSITIONS allows.
// Serial like MainSupervisor: every entry point runs on one queue. What the pane says to the owner (a dialog, a prompt, a held
// pointer) is worker-notices.ts, a dialog offered as a card and answered by a tap is worker-dialogs.ts; this file is the wiring.
// A quiet session is parked after its thread's idle time (worker-idle.ts), at most max_live run at once (worker-cap.ts), and the
// governor's park waits for the turn to end; worker-slots.ts applies those rules here. Its types are worker-types.ts.

import type { PtyExit, WakeFileT } from '@talos-app/protocol'
import {
  projectKey,
  WORKER_LIVE_STATES,
  WORKER_TIMING,
  WORKERS_UNREADABLE_NOTICE,
  type WorkerEntryT,
  type WorkerFailureT,
  type WorkerStateT,
} from '@talos-app/protocol'
import { type BgFound, NO_BG } from '../supervisor/bg-work.ts'
import { detectPrompt } from '../supervisor/dialog-reader.ts'
import { auditPointerLook } from '../supervisor/enter-check.ts'
import { liveScreen, type Screen } from '../supervisor/screen.ts'
import { USAGE_LIMIT_KIND } from '../supervisor/usage-limit.ts'
import type { CeilingAxis } from '../supervisor/worker-policy.ts'
import { readWake, takeLook, workersJsonPath } from '../worker/files.ts'
import { CutTurns } from './cut-turn-wiring.ts'
import type { WorkerAsked } from './interface.ts'
import { checkLaunchChanges } from './launch-changes.ts'
import { owe, persisted, restored, typeOwedPointer, wakeTooOld } from './owed-pointer.ts'
import { handOverToSdk, holdForSdk, holdsThread, paneSlots, readyForSdk, takeFromSdk } from './switch.ts'
import { enterAt, legalMove, moveTo } from './transitions.ts'
import { UpdateRestarts } from './update-restart.ts'
import { takeWakeFile, WakeReader } from './wake-reader.ts'
import { blankWorker, newWorker } from './worker-blank.ts'
import { declinedTrustText, forgetDeclined, type OfferTarget, WorkerDialogs } from './worker-dialogs.ts'
import { askedOf, exitedEvent, lastWrite, turnEndedEvent } from './worker-events.ts'
import { folderHeldBy, freedClaims } from './worker-folder.ts'
import { activeNow, NEW_BUSY_WATCH, noteScreen } from './worker-idle.ts'
import {
  folderMoved,
  folderOf,
  kindMoved,
  lastFolder,
  launchedRecord,
  stuck,
  subThreadFolderProblem,
  unreadFolder,
} from './worker-launch.ts'
import { askLiveSession, keepLiveSession } from './worker-live-session.ts'
import { promptName, stateAfterSignin, WorkerNotices } from './worker-notices.ts'
import { offerTargetOf } from './worker-offer-target.ts'
import { MISSING, type RegistryAside, readRegistry, refuseSetAside } from './worker-registry.ts'
import { type LookWhy, lookAtPane, seedAttached } from './worker-repair.ts'
import { reviveOwed } from './worker-revive.ts'
import { WorkerSlots } from './worker-slots.ts'
import * as status from './worker-status.ts'
import type { WorkerDeps, WorkerHost, WorkerRuntime, WorkerThread } from './worker-types.ts'
import {
  adoptedEnd,
  buildWorkersFile,
  clearReady,
  crashLooping,
  newNonce,
  readNonce,
  readReady,
  releaseWorkerFiles,
  restartAfter,
  writeNonce,
  writeWorkersFile,
} from './workers-file.ts'

const PUBLISH_EVERY_S = 5
/** How long a park waits for the pane's live conversation id before it signals anyway (monotonic s). */
const LIVE_READ_S = 5

export class WorkerManager {
  private queue: Promise<void> = Promise.resolve()
  readonly workers = new Map<string, WorkerRuntime>() // read by update-restart.ts, as are known, d, slots and dirty
  known: WorkerThread[] = []
  dirty = true
  private lastPublish = Number.NEGATIVE_INFINITY
  private halted = false
  /** The last supervisor's workers.json, read once; the sessions it had running, until each is adopted or found gone. */
  adoptPending: Map<string, WorkerEntryT> | null = null
  /** The parked and failed entries the last supervisor left: each is looked at once, after adoption (worker-repair.ts). */
  private lookAtStart: string[] = []
  private needsPublished = '' // `needs_you` as last published (worker-status.ts needsYouSignature)
  /** This supervisor's own fields per thread, as the last supervisor's workers.json had them (read once, at adoption). */
  private rawPrev: Record<string, Record<string, unknown>> = {}
  /** A good thread list was read at least once: until then nothing is stopped for not being dedicated. */
  haveList = false
  /** The last workers.json was there but unreadable: nothing starts and nothing is written over it (the owner looks first). */
  frozen = false
  private emptyBeats = 0 // beats in a row workers.json read as zero bytes
  private frozenThread: string | null = null // the thread the owner was told in, while frozen (worker-notices.ts workersUnreadable)
  /** The `threads` entries of threads also listed as set aside: not adopted or touched, written back as read. */
  private kept: Record<string, unknown> = {}
  /** Threads the Mac set aside as unreadable in the file read at start (`unreadable_threads`): written back as read, never started. */
  private aside: RegistryAside = { entries: {} }

  readonly notices: WorkerNotices // lifecycle testing hooks read when its posts are answered (testing.ts)
  private readonly wakes: WakeReader
  readonly slots: WorkerSlots
  private readonly updates = new UpdateRestarts(this) // restart-on-update (update-restart.ts)
  private readonly cuts: CutTurns
  private readonly dialogs: WorkerDialogs

  constructor(readonly d: WorkerDeps) {
    this.cuts = new CutTurns(d, () => {
      this.dirty = true
    })
    this.slots = new WorkerSlots({
      workers: () => this.workers.values(),
      get: (id) => this.workers.get(id),
      thread: (id) => this.known.find((t) => t.id === id),
      pending: (id) => this.adoptPending?.has(id) === true,
      now: () => d.now(),
      wallMs: () => d.wallMs(),
      audit: (e, f) => d.audit(e, f),
      beginEnd: (id, endAs, why) => this.beginEnd(id, endAs, why),
      startNow: (id, opts) => this.startNow(id, opts),
      move: (w, to) => this.move(w, to),
      lookAt: (w) => this.lookAt(w),
      changed: () => {
        this.dirty = true
      },
      turnCut: (w, why) => this.notices.turnCut(w.id, w.notes, why),
      backgroundCut: (w, text) => this.notices.backgroundCut(w.id, w.notes, text),
      computerBusy: (w) => this.notices.computerBusy(w.id, w.notes),
      sdkLive: () => d.sdkLive?.() ?? 0,
      procs: d,
    })
    this.dialogs = new WorkerDialogs({
      home: d.home,
      now: () => d.now(),
      wallMs: () => d.wallMs(),
      audit: (e, f) => d.audit(e, f),
      pinnedKey: (id) => d.pinnedKey?.(id),
      ...(d.sleep ? { sleep: d.sleep } : {}),
    })
    this.wakes = new WakeReader({ home: d.home, audit: d.audit, wallMs: d.wallMs, post: (...a) => d.post?.(...a) })
    this.notices = new WorkerNotices({
      autoContinue: d.autoContinue,
      lineWaits: (id) => {
        const w = this.workers.get(id)
        return w ? this.dialogs.lineWaits(this.offerTarget(w)) : false
      },
      home: d.home,
      post: d.post ?? (async () => 'sent'),
      lastWrite: (w) => lastWrite(d, w),
      background: (w) => this.slots.background(w),
      restart: (w) => this.restartNow(w.id, {}),
      where: (id) =>
        d.where?.(id) ?? {
          attach: `talos-app supervise attach ${id}`,
          restart: `talos-app supervise restart-thread ${id}`,
          machine: 'this computer',
        },
      now: () => d.now(),
      wallS: () => d.wallMs() / 1000,
      audit: (e, f) => d.audit(e, f),
      signInCard: d.signInCard,
    })
  }

  serial(f: () => Promise<void>): Promise<void> {
    const run = this.queue.then(f, f)
    this.queue = run.catch((e) => this.d.audit('worker_error', { error: String((e as Error)?.message ?? e) }))
    return run
  }

  /** Does this engine hold the thread (before its first look, a session or pid, or the hand-over to the SDK not done)? The SDK starts only when not. */
  holds(threadId: string): boolean {
    return holdsThread(threadId, this.workers.get(threadId), this.adoptPending)
  }

  /** The panes holding a slot now, counted live (the SDK side reads this, not the last published file). */
  slotCount(): number {
    return paneSlots(this.workers.values())
  }

  /** The state of one thread's session ('off' when it has none). */
  state(threadId: string): WorkerStateT {
    return this.workers.get(threadId)?.entry.state ?? 'off'
  }

  /** Process groups that are ours (the takeover check must not count them as another session). */
  ownedPgids(): number[] {
    // only pids a host started or adopted after checking them, never a value read back from a file
    return [...this.workers.values()]
      .filter((w) => !this.adoptPending?.has(w.id))
      .map((w) => w.host?.childPid() ?? null)
      .filter((p): p is number => p !== null && p > 0)
  }

  async restartNow(threadId: string, opts: { fresh?: boolean }): Promise<void> {
    const w = this.workers.get(threadId)
    const s = w?.entry.state ?? 'off'
    if (s === 'live' || s === 'busy' || s === 'starting') {
      if (w) w.afterPark = { fresh: Boolean(opts.fresh) }
      this.beginEnd(threadId, 'parked', 'restart')
    } else if ((s === 'parking' || s === 'stopping') && w) this.slots.queueAfterPark(w, Boolean(opts.fresh))
    else await this.startNow(threadId, opts)
  }

  /** One pass of the lifecycle's heartbeat (lifecycle.ts): config, wakes, each worker's timers, workers.json. */
  pass(): Promise<void> {
    return this.serial(async () => {
      if (this.halted) return
      this.d.loginEnv.refreshIfDue()
      const threads = this.d.threads()
      if (threads) {
        this.known = threads
        this.slots.maxLive = this.d.maxLive?.() ?? this.slots.maxLive
        this.haveList = true
      }
      await this.adopt()
      if (this.frozen) return
      const pending = (id: string) => this.adoptPending?.has(id) === true
      const mine = { home: this.d.home, known: this.known, sdkOwns: this.d.sdkOwns, pending, wallMs: this.d.wallMs }
      takeFromSdk({
        ...mine,
        pending: (id) => pending(id) || Object.hasOwn(this.aside, id),
        get: (id) => this.workers.get(id),
        make: (t) => this.worker(t),
        publish: () => this.publish(),
      })
      this.freeClaims(this.workers.values(), pending) // before a pointer owed to a failed thread is dropped for it
      await reviveOwed(this, pending)
      for (const t of this.known) {
        if (pending(t.id)) continue // a wake waits until the session is adopted or found gone
        if (takeLook(this.d.home, t.id)) await this.look(this.workers.get(t.id), 'nudge') // the hub refused a hello: only a look
        const act = async (w: WakeFileT) => {
          if (w.action !== 'command' && w.action !== 'rewind')
            await this.onWake(t.id, w.action, Date.parse(w.at), w.reason) // SDK-only actions are dropped by the reader
        }
        await this.wakes.take(t.id, () => this.workers.get(t.id), act) // wake-reader.ts decides, has it done, says what was
      }
      // While a switch to the SDK waits, a new message is still the pane's: the runner leaves its wake here (paneTakesMessage). Looked at
      // first: any other request stays for the runner.
      for (const id of this.d.sdkThreadIds?.() ?? []) {
        if (!this.switchingPane(id) || readWake(this.d.home, id)?.action !== 'pointer') continue
        const got = takeWakeFile(this.d.home, id)
        if (got && 'wake' in got && got.wake.action === 'pointer')
          await this.onWake(id, 'pointer', Date.parse(got.wake.at), got.wake.reason)
      }
      // A switch to the SDK waits in advance(), outside the ordinary stop's deadline.
      if (this.haveList)
        for (const w of this.workers.values())
          if (
            !pending(w.id) &&
            !this.d.sdkThreadIds?.().has(w.id) &&
            !this.known.some((t) => t.id === w.id) &&
            (w.entry.state === 'live' || w.entry.state === 'busy' || w.turnWait)
          ) {
            if (w.turnWait) {
              w.endAs = 'off'
              this.dirty = true
            } else this.slots.requestPark(w, 'switched_off', true, 'off')
          }
      this.slots.noteClock(this.d.wallMs(), this.d.now()) // a wall clock that jumped never makes a session look idle
      if (this.d.mainNarrowed?.()) this.slots.parkRunning('main_narrowed') // Main narrowed beyond its sessions' reach
      for (const w of this.workers.values()) if (!pending(w.id)) await this.advance(w)
      if (handOverToSdk(this.d.home, this.workers, this.d.sdkThreadIds?.() ?? new Set(), pending, this.d.audit))
        this.dirty = true
      await this.slots.retryHeld()
      await this.slots.enforceCap()
      checkLaunchChanges(this, pending)
      await this.updates.tick(pending) // after the sessions advanced, before workers.json is written
      this.publishIfDue()
      this.notices.writeDeafFile(this.workers.values(), this.d.wallMs())
    })
  }

  /** Stops ticking and lets every session run on (the next supervisor adopts them). */
  detach(): Promise<void> {
    return this.serial(async () => {
      this.halted = true
      for (const w of this.workers.values()) w.host?.detach()
    })
  }

  // ---- adoption: the sessions a supervisor before this one left running -----------------------------------------------

  /**
   * On the first tick the last supervisor's workers.json is read back. A resting entry is kept as it was (its session id is
   * the next resume). A running one is probed: the same pid still running in its pane is adopted, a pane that is gone or dead
   * is parked, and a probe that could not tell stays pending and is asked again next tick (never acted on a guess).
   */
  private async adopt(): Promise<void> {
    if (this.adoptPending === null) {
      // only a file confirmed missing begins an empty list; one that cannot be read is not guessed at: frozen, read again next beat
      let reg = readRegistry(this.d.home)
      // zero bytes is no file, as in the shared contract; once frozen it must read empty on 2 beats in a row (an editor that
      // truncates and then writes is empty for a moment, and an empty list written then would replace the fix being saved)
      this.emptyBeats = !reg.ok && reg.empty ? this.emptyBeats + 1 : 0
      if (!reg.ok && reg.empty && (!this.frozen || this.emptyBeats >= 2)) reg = MISSING
      if (!reg.ok) return this.freeze()
      // every good read forgets the owner line's record, a freeze of an earlier process included, so the next one is told
      this.notices.workersReadable(
        this.frozenThread ?? this.d.defaultThread?.() ?? null,
        WORKERS_UNREADABLE_NOTICE.file.id,
      )
      this.frozenThread = null
      if (this.frozen) this.d.audit('workers_file_readable', { path: workersJsonPath(this.d.home) })
      this.frozen = false
      this.adoptPending = new Map()
      this.aside = reg.aside
      this.kept = {}
      const rawThreads = reg.rawThreads
      this.rawPrev = rawThreads
      for (const [id, e] of Object.entries(reg.prev?.threads ?? {})) {
        if (Object.hasOwn(this.aside.entries, id)) {
          this.kept[id] = rawThreads[id] ?? e // the hub reads it as unavailable: never probed, parked, re-checked or started
          continue
        }
        if (this.workers.has(id)) continue
        const resting = e.state === 'off' || e.state === 'parked' || e.state === 'failed'
        const w0 = blankWorker(id, enterAt(e.state, resting ? { ...e, pane_pid: 0 } : e))
        this.workers.set(id, w0)
        // this supervisor's own fields (the owed pointer) are not in the shared schema: read from the raw file
        w0.owed = restored(rawThreads[id] ?? {})
        this.cuts.restore(w0, rawThreads[id] ?? {}) // and the cut turn it kept (cut-turn-wiring.ts)
        if (!resting) this.adoptPending.set(id, e)
        else if (e.state !== 'off') this.lookAtStart.push(id)
      }
    }
    for (const [id, e] of [...this.adoptPending]) {
      const w = this.workers.get(id)
      if (!w) {
        this.adoptPending.delete(id)
        continue
      }
      const host = w.host ?? this.d.hostFor(id)
      w.host = host
      const p = await host.probe()
      if (p.kind === 'unknown') continue
      this.adoptPending.delete(id)
      if (p.kind === 'running' && p.pid === e.pane_pid && (await host.attachIfRunning(e.tmux)) === p.pid) {
        await seedAttached(this.d, w, host, e, this.followExit(w, p.pid))
        this.d.audit('worker_adopted', { thread: id, pid: String(p.pid), state: e.state })
        const s = w.entry.state
        if (s === 'stopping') {
          // a wait for the turn to end that the last supervisor left: carried on to its own deadline (from the file, never later
          // than turn_wait_cap_s from now), then the turn is cut. Never TERM at once, and never without a limit.
          const raw = this.rawPrev[id] ?? {}
          const until = typeof raw.turn_wait_until === 'string' ? Date.parse(raw.turn_wait_until) : Number.NaN
          if (Number.isFinite(until)) {
            const left = (until - this.d.wallMs()) / 1000
            const why = typeof raw.turn_wait_why === 'string' ? raw.turn_wait_why.slice(0, 40) : 'adopted'
            w.turnWait = { why, deadline: this.d.now() + Math.max(0, Math.min(left, WORKER_TIMING.turn_wait_cap_s)) }
            w.endAs = raw.turn_wait_end === 'parked' ? 'parked' : 'off'
            w.afterPark = restartAfter(raw) // a restart waiting on this turn still runs once it is parked
          } else {
            // a stop with no wait for a turn (the owner's own): as it was, TERM, then KILL after park_grace_s
            w.endAs = 'off'
            w.parkAt = this.d.now()
            if (!host.signal('SIGTERM')) w.killed = true
          }
        } else if (s === 'parking') {
          w.endAs = adoptedEnd(s, this.rawPrev[id] ?? {}) // the owner's stop during the park ends off, as here
          w.afterPark = restartAfter(this.rawPrev[id] ?? {}) // a restart waiting on this park runs once parked
          w.parkAt = this.d.now()
          if (!host.signal('SIGTERM')) w.killed = true
        }
        continue
      }
      // not there (or another process in its pane): what it was doing is over; its session id is kept for a resume
      const goneNonce = readNonce(this.d.home, id) // before its files go: what its children inherited
      releaseWorkerFiles(this.d.home, id)
      if (p.kind === 'running') await host.close() // a pane whose pid is not the one recorded is not ours to keep
      // by the state machine's own moves: starting/live/busy -> parking -> parked, stopping -> parked
      if (!legalMove(w.entry.state, 'parked')) this.move(w, 'parking')
      this.move(w, 'parked')
      // a session the owner was stopping ends off, not parked: parked, the next message would start it again
      const ownerStop =
        (e.state === 'stopping' || e.state === 'parking') && adoptedEnd(e.state, this.rawPrev[id] ?? {}) === 'off'
      w.entry = { ...w.entry, pane_pid: 0, parked_at: new Date(this.d.wallMs()).toISOString() }
      w.entry = status.adoptedGone(w.entry, e) // mid-turn or on its way out: interrupted (the Mac's WorkerAdopt)
      this.paneGone(w)
      this.dirty = true
      await this.cuts.gone(w, e, ownerStop, goneNonce) // a turn cut mid-way is recorded, a cut it kept is reaped
      if (ownerStop) this.move(w, 'off')
      this.d.audit('worker_adopt_parked', { thread: id, found: p.kind })
      // a restart the last supervisor was waiting to run once this session ended: the session has ended, so it is asked for now,
      // as a held start (retryHeld asks again each tick: a supervisor just started may not have its login environment yet)
      const raw = this.rawPrev[id] ?? {}
      const ending = e.state === 'stopping' || e.state === 'parking'
      const after = ending && raw.turn_wait_end !== 'off' ? restartAfter(raw) : null
      if (after) w.held = { since: this.d.now(), fresh: after.fresh, victim: null, forPointer: false }
    }
    for (const id of this.haveList ? this.lookAtStart.splice(0) : []) await this.look(this.workers.get(id), 'adopt')
  }

  private followExit(w: WorkerRuntime, pid: number): (exit: PtyExit) => void {
    return (exit) => void this.serial(async () => this.onExit(w, pid, exit))
  }

  /** Freeze and audit at once. Tell the owner once the file has stayed unreadable for two beats. */
  private freeze(): void {
    const alreadyFrozen = this.frozen
    if (!alreadyFrozen) this.d.audit('workers_file_unreadable', { path: workersJsonPath(this.d.home) })
    this.frozen = true
    this.frozenThread ??= this.d.defaultThread?.() ?? null
    if (alreadyFrozen && this.frozenThread)
      this.notices.workersUnreadable(
        this.frozenThread,
        WORKERS_UNREADABLE_NOTICE.file.id,
        WORKERS_UNREADABLE_NOTICE.file.text,
      )
  }

  /** One look at a thread's pane when the record says nothing runs there (worker-repair.ts); true when the record was made true. */
  private look(w: WorkerRuntime | undefined, why: LookWhy): Promise<boolean> {
    return lookAtPane(
      {
        d: this.d,
        usable: (id) => !this.frozen && this.adoptPending?.has(id) !== true,
        thread: (id) => this.known.find((t) => t.id === id),
        move: (x, to) => this.move(x, to),
        follow: (x, pid) => this.followExit(x, pid),
        folderHeldBy: (x) => {
          const t = this.known.find((k) => k.id === x.id)
          return t ? folderHeldBy(this, t, x) : undefined
        },
        changed: () => {
          this.dirty = true
          this.publish() // at once: the hub matches the hello's process group against pane_pid
        },
      },
      w,
      why,
    )
  }

  // ---- the moves -------------------------------------------------------------------------------------------------------

  private move(w: WorkerRuntime, to: WorkerStateT): boolean {
    if (w.entry.state === to) return true
    if (!moveTo(w, to, this.d.audit)) return false
    if (to === 'live') forgetDeclined(w.offer) // a session that runs was not ended by a "No"
    this.dirty = true
    return true
  }

  /** The pane of a thread that moves to the SDK, while it is still up. */
  private switchingPane(id: string): WorkerRuntime | undefined {
    const w = this.workers.get(id)
    if (!w || this.adoptPending?.has(id) || !this.d.sdkThreadIds?.().has(id)) return undefined
    return WORKER_LIVE_STATES.includes(w.entry.state) ? w : undefined
  }

  private worker(t: WorkerThread): WorkerRuntime {
    let w = this.workers.get(t.id)
    if (!w) {
      w = newWorker(t)
      this.workers.set(t.id, w)
    }
    return w
  }

  /** Threads refused folder_claimed whose folder is free now are parked again, error cleared (worker-folder.ts). */
  private freeClaims(among: Iterable<WorkerRuntime>, skip: (id: string) => boolean): void {
    for (const id of freedClaims(this, among, skip, (w, to) => this.move(w, to)))
      this.d.audit('worker_folder_free', { thread: id })
  }

  private fail(w: WorkerRuntime, code: WorkerFailureT, detail: string, axis?: CeilingAxis): void {
    // a start refused before anything ran is still a start that failed: off/parked -> starting -> failed, as the state machine
    // has it; a worker that is failed already only gets the new reason
    if (w.entry.state !== 'failed' && !legalMove(w.entry.state, 'failed') && legalMove(w.entry.state, 'starting'))
      this.move(w, 'starting')
    w.held = null
    if (w.entry.state !== 'failed' && !this.move(w, 'failed')) return
    w.entry = {
      ...w.entry,
      pane_pid: 0,
      error: {
        code,
        detail: detail.slice(0, 300),
        at: new Date(this.d.wallMs()).toISOString(),
        ...(code === 'mode_escalation_denied' && axis ? { axis } : {}),
      },
    }
    this.d.audit('worker_failed', { thread: w.id, code, ...(axis ? { axis } : {}) })
  }

  /** `forPointer`: asked for only to type an owed pointer (a hold for it goes with the pointer). */
  async startNow(threadId: string, opts: { fresh?: boolean; forPointer?: boolean }): Promise<void> {
    if (this.frozen)
      return this.d.audit('worker_start_refused', { thread: threadId, why: 'workers.json is unreadable' })
    if (this.adoptPending?.has(threadId)) return // its old session is still being looked for
    if (Object.hasOwn(this.aside.entries, threadId)) return refuseSetAside(this.d, threadId)
    const t = this.known.find((x) => x.id === threadId)
    if (!t) return this.d.audit('worker_start_refused', { thread: threadId, why: 'not a dedicated thread' })
    const w = this.worker(t)
    if (this.d.sdkOwns?.(threadId)) return holdForSdk(w, this.d, opts.forPointer === true, opts.fresh === true) // the SDK side still ends its session
    const s = w.entry.state
    if (s !== 'off' && s !== 'parked' && s !== 'failed') return // starting, live or on its way down: nothing to do
    // a pane that is this thread's own session is taken as it is, before a start could clear it (worker-repair.ts)
    if (await this.look(w, 'start')) return opts.fresh ? this.restartNow(threadId, opts) : undefined
    // a sub-thread that cannot start says so before it is asked about folders (it never shares its parent's, and the parent's
    // own folder is not a subfolder: never a wait for it), as the Mac's requestStart
    const noFolder = subThreadFolderProblem(t)
    if (noFolder) return this.fail(w, 'start_failed', noFolder)
    // never a launch on a bare PATH: with no login environment read yet, the start waits for the next ask
    const baseEnv = this.d.loginEnv.current()
    if (!baseEnv) return this.d.audit('worker_start_held', { thread: threadId, why: 'no login environment yet' })
    // a conversation is resumed only in the folder it was in: a folder changed since its launch starts a fresh one (worker-launch.ts)
    const last = lastFolder(w.entry)
    const moved =
      folderMoved(last, folderOf(t, this.d.realFolder)) ||
      (last !== null && kindMoved(w.entry.launched, t.project ? projectKey(t.project) : null))
    // a folder setting that cannot be read starts nothing, and the conversation is kept (worker-launch.ts)
    const unknown = unreadFolder(t, last, moved)
    if (unknown) return this.fail(w, 'start_failed', unknown)
    const other = folderHeldBy(this, t, w)
    if (other) return this.fail(w, 'folder_claimed', `the session of ${other} works in ${t.cwd}`)
    // a fresh start someone asked for and the cap held stays fresh, whoever asks for the start that finally runs (the pointer's)
    const asked = Boolean(opts.fresh) || w.held?.fresh === true
    const fresh = asked || moved
    // a start that is going to be refused whatever happens takes no slot (it would park another session for nothing)
    const pre = this.d.preflight?.(w.id, baseEnv) ?? null
    if (pre) {
      this.notices.startRefused(w.id, w.notes, pre)
      return this.fail(w, pre.code, pre.detail)
    }
    // the live cap: a free slot, or the quietest worker parked first (the start waits for it to go), or a hold. The hold keeps
    // only a fresh start someone asked for: a moved folder is looked at again at each try
    if (!(await this.slots.mayStart(w, asked, opts.forPointer === true))) return
    const retire = fresh ? w.entry.session_id : null
    const sessionId = (fresh ? null : w.entry.session_id) ?? this.d.newSessionId()
    // resume only a session that had a turn: one that never did has no transcript, and --resume of it fails
    let resume = !fresh && w.entry.session_id !== null
    if (resume && w.entry.turn_session !== sessionId && !this.d.sessionSaved(t.cwd, sessionId, baseEnv)) {
      resume = false
      this.d.audit('session_not_saved', { thread: w.id, session: sessionId })
    }
    // a model or effort the sub-thread set that is not valid was read as not set (its parent's is used): said once per start
    for (const [key, value] of Object.entries(t.sub?.unreadable ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)))
      this.d.audit('thread_session_sub', { thread: w.id, setting: key, unreadable: value, taken: 'not set' })
    const resumeTurn = this.cuts.resumeTurn(w, sessionId, resume) // the cut turn, run again: only by a resume of it, only soon
    const nonce = newNonce()
    const plan = this.d.plan({ thread: t, sessionId, resume, ...(resumeTurn ? { resumeTurn } : {}), nonce, baseEnv })
    if ('refused' in plan) {
      this.notices.startRefused(w.id, w.notes, plan.refused)
      return this.fail(w, plan.refused.code, plan.refused.detail, plan.refused.axis)
    }
    // the old conversation is retired only now: a start refused before anything ran keeps it for the next try
    if (retire) {
      w.entry = {
        ...w.entry,
        previous_ids: [retire, ...w.entry.previous_ids].slice(0, 5),
        session_id: null,
        turn_session: undefined,
        restarts: [],
      }
    }
    clearReady(this.d.home, w.id) // a ready left by an earlier start must not pass for this one
    this.notices.newStart(w.id, w.notes) // a new start has no dialog open
    writeNonce(this.d.home, w.id, nonce)
    if (!this.move(w, 'starting')) return
    const host = w.host ?? this.d.hostFor(w.id)
    w.host = host
    let pid: number
    try {
      pid = await host.start(plan.launch)
    } catch (e) {
      releaseWorkerFiles(this.d.home, w.id)
      return this.fail(w, 'start_failed', (e as Error).message)
    }
    host.onExit((exit) => void this.serial(async () => this.onExit(w, pid, exit)))
    w.startedAt = this.d.now()
    w.parkAt = null
    w.liveRead = null
    w.killed = false
    w.endAs = null
    w.asked = null
    w.baseEnv = baseEnv
    w.nonce = nonce
    // a new pane starts a new watch of the screen: the last pane's text is not what this one is compared with
    w.idle = { lastActiveMs: this.d.wallMs(), activeMono: this.d.now(), body: null }
    w.busyWatch = NEW_BUSY_WATCH
    // what this start was launched with, so a later change to the thread's settings is seen (worker-launch.ts)
    const { launched: was, ...rest } = w.entry
    const launched = launchedRecord(t, plan.cwd, plan, was?.update_tried_hash) // a spec tried stays tried
    w.entry = {
      ...status.withoutStatus(rest as WorkerEntryT),
      ...(launched ? { launched } : {}),
      session_id: sessionId,
      pane_pid: pid,
      cwd: plan.cwd,
      model: t.model,
      started_at: new Date(this.d.wallMs()).toISOString(),
      error: null,
    }
    this.cuts.started(w, resumeTurn, plan.launch.argv) // any start uses the cut turn up: asked for once, or never
    this.d.audit('worker_start', { thread: w.id, pid: String(pid), session: sessionId, resume: resume ? 'yes' : 'no' })
    this.slots.afterStart(w) // a start over the limit says so (one line, kept for retry)
    this.notices.launched(w.id, w.notes, plan) // servers left out, the lock's line, settings not loaded
    // told only of a new conversation in a folder other than the last launch's (a change back to the same folder is none)
    if (retire && last !== null && last !== plan.cwd) this.notices.folderChanged(w.id, w.notes, plan.cwd)
    this.dirty = true
    this.publish() // at once: the hub matches the hello's process group against pane_pid
  }

  /** Ends a session: park (kept for a resume) or stop (off). SIGTERM now, SIGKILL after park_grace_s (advance()). */
  beginEnd(threadId: string, endAs: 'parked' | 'off', why: string, asked?: WorkerAsked, checkedBg?: BgFound): void {
    const w = this.workers.get(threadId)
    if (!w) return
    const s = w.entry.state
    // the owner's stop always wins, whatever was asked before (Fable R1-2): Main is told to wake an off session
    if (endAs === 'off' && why === 'owner' && s !== 'off') {
      ;[w.entry, this.dirty] = [status.ownerStopped(w.entry), true]
      this.slots.ownerStopped(w) // a turn cut or a restart asked for earlier is never run (a later one is)
    }
    if (endAs === 'off' && why === 'owner' && this.slots.dropHeld(w)) this.dirty = true // a start waiting for a slot ends with the stop
    if (s === 'parked' || s === 'off' || s === 'failed') {
      if (endAs === 'off' && s !== 'off') this.move(w, 'off')
      return
    }
    // what asked for this end (the exit event says it): a stop is the last word, any other ask keeps the first
    const ask = asked ?? askedOf(endAs, why)
    if (ask === 'stop' || !w.asked) w.asked = ask
    if (w.turnWait) {
      // the owner (or the cap, or the wait's own end) does not wait for the turn: a stop stays stopping, a park moves on
      w.turnWait = null
      if (endAs === 'parked' && !this.move(w, 'parking')) return
    } else if (s === 'parking' || s === 'stopping') {
      if (endAs === 'off') w.endAs = 'off'
      return
    } else if (!this.move(w, endAs === 'off' ? 'stopping' : 'parking')) return
    this.cuts.atRestart(w, s, why, endAs) // a restart that ran out of waiting on a working turn: run again after it
    w.endAs = endAs
    w.parkAt = null // stamped when the SIGTERM really goes (terminate): the grace is never spent asking for the live id
    w.entry = status.withStopped(w.entry, why, w.afterPark !== null && endAs !== 'off')
    this.dirty = true
    this.slots.notePark(w, endAs, why, checkedBg) // its log line, the background work it cuts read before the signal
    // a park keeps the conversation the pane runs NOW (an owner's /clear or /resume moved it off the launch's id): asked before
    // the signal, since the pane's pid answers only while it lives; the next start resumes what was kept (BSUP-6). The read runs
    // off the serial queue, so one pane's slow answer holds up no one else, and it waits LIVE_READ_S at most (advance() sends
    // the signal when the wait is over)
    const env = w.baseEnv ?? this.d.loginEnv.current()
    if (endAs === 'parked' && this.d.liveSessionId && w.entry.pane_pid > 0 && env) {
      const pid = w.entry.pane_pid
      w.liveRead = { since: this.d.now(), pid, sent: false }
      void askLiveSession(this.d, pid, env).then((live) =>
        this.serial(async () => {
          this.dirty = keepLiveSession(w, pid, live, this.d.audit) || this.dirty
          this.signalAfterRead(w)
        }),
      )
    } else this.terminate(w)
  }

  /** The signal of a park that waited for the live id: once, when the answer is in or LIVE_READ_S has passed. */
  private signalAfterRead(w: WorkerRuntime): void {
    const r = w.liveRead
    if (!r || r.sent) return
    r.sent = true
    if (w.entry.pane_pid === r.pid && (w.entry.state === 'parking' || w.entry.state === 'stopping')) this.terminate(w)
  }

  private terminate(w: WorkerRuntime): void {
    w.parkAt = this.d.now()
    if (!w.host?.signal('SIGTERM')) w.killed = true // nothing to signal: the exit (or the probe) settles it
  }

  private async onExit(w: WorkerRuntime, pid: number, exit: PtyExit): Promise<void> {
    if (w.entry.pane_pid !== pid) return // an exit of an earlier start
    const exiting = this.cuts.exiting(w) // before its files go, and before withTurnLost forgets the turn
    releaseWorkerFiles(this.d.home, w.id)
    const wasEnding = w.entry.state === 'parking' || w.entry.state === 'stopping'
    const wall = new Date(this.d.wallMs()).toISOString()
    this.d.onEvent?.(exitedEvent(this.d, w, { at: wall, pid, exit, wasEnding }))
    this.d.audit('worker_exit', {
      thread: w.id,
      pid: String(pid),
      code: exit.code === null ? '-' : String(exit.code),
      signal: exit.signal === null ? '-' : String(exit.signal),
    })
    w.entry = status.withTurnLost({ ...w.entry, pane_pid: 0 })
    this.slots.clearLimitWait(w) // the process (and Claude Code's timer in it) is gone
    if (!wasEnding && w.entry.state !== 'starting')
      w.entry = status.withStopped(w.entry, 'crash', false, { overwrite: true })
    this.paneGone(w)
    // an exit nobody asked for, in the middle of a turn, is a cut turn; a start that failed and the owner's "No, exit" are not
    // (midTurn first: declinedTrustText reads and clears the owner's "No", which only the exit's own check below may do)
    if (!wasEnding && exiting.midTurn && w.entry.state !== 'starting' && !declinedTrustText(w.offer))
      this.cuts.crashed(w, exiting)
    // what the session left in its group (MCP servers) ends with it: kill-session alone is a SIGHUP some ignore
    w.host?.signal('SIGKILL')
    await w.host?.close()
    await this.cuts.reapCut(w) // its tools, which left the group: before anything runs the turn again
    if (wasEnding) {
      // a stop ends off; a park, or a stop asked for while it was parking, ends parked (parked -> off is the stop's last step)
      this.move(w, w.entry.state === 'stopping' && w.endAs !== 'parked' ? 'off' : 'parked')
      w.turnWait = null
      if (w.endAs === 'off' && w.entry.state === 'parked') this.move(w, 'off')
      w.entry = { ...w.entry, parked_at: wall }
      const after = w.afterPark
      w.afterPark = null
      w.endAs = null
      w.asked = null
      if (after && (w.entry.state === 'parked' || w.entry.state === 'off')) await this.startNow(w.id, after)
      return
    }
    // an exit during its start is a failed start, not a crash (only unasked exits of a live session count to crash_loop)
    const declined = declinedTrustText(w.offer) // the owner's own "No, exit": said as that, never a crash
    const code = exit.code ?? (exit.signal !== null ? `signal ${exit.signal}` : '?')
    if (w.entry.state === 'starting' || declined)
      return this.fail(w, 'start_failed', declined ?? `it exited during its start (${code})`)
    const restarts = [...w.entry.restarts, wall].slice(-10)
    w.entry = { ...w.entry, restarts }
    if (crashLooping(restarts, this.d.wallMs()))
      return this.fail(w, 'crash_loop', `${restarts.length} exits in a short time`)
    this.slots.notePark(w, 'parked', 'crash', null) // bg=unknown: the CLI's detached Bash shells can no longer be tied to it
    if (this.move(w, 'parked')) w.entry = { ...w.entry, parked_at: wall }
  }

  private async onWake(
    threadId: string,
    action: 'pointer' | 'park' | 'restart' | 'fresh' | 'resume',
    wakeAtMs = Number.NaN,
    reason: 'message' | 'card_action' | 'control' | 'governor' = 'control',
  ): Promise<void> {
    this.d.audit('worker_wake', { thread: threadId, action, reason })
    if (Object.hasOwn(this.aside.entries, threadId)) return refuseSetAside(this.d, threadId) // nothing is done for it, whatever was asked
    const w0 = this.workers.get(threadId)
    if (action !== 'park' && action !== 'pointer' && this.slots.staleWake(w0, wakeAtMs)) return
    if (action !== 'park') await this.look(w0, 'wake') // before a start, and before a failed entry drops a pointer
    const leaving = w0?.entry.state === 'parking' || w0?.entry.state === 'stopping'
    switch (action) {
      case 'park':
        return this.slots.parkWake(w0, reason) // the Mac's requestPark: after the current turn
      case 'resume':
        if (w0 && leaving) return this.slots.queueAfterPark(w0, false)
        return this.startNow(threadId, {})
      case 'restart':
      case 'fresh': {
        const w = w0
        const s = w?.entry.state ?? 'off'
        // stuck (a start not done, a dialog or prompt on screen, a start held for a slot): its turn never ends, so at once; that is
        // when restart-thread is used. Otherwise the turn is let end first, as a park does, up to turn_wait_cap_s.
        if (w && stuck(w) && (s === 'live' || s === 'busy' || s === 'starting')) {
          w.afterPark = { fresh: action === 'fresh' }
          return this.beginEnd(threadId, 'parked', action)
        }
        if (w && (s === 'live' || s === 'busy')) {
          this.slots.requestPark(w, action, true)
          w.afterPark = { fresh: action === 'fresh' }
          return
        }
        if (w && leaving) return this.slots.queueAfterPark(w, action === 'fresh')
        return this.startNow(threadId, { fresh: action === 'fresh' })
      }
      case 'pointer': {
        const t = this.known.find((x) => x.id === threadId)
        const w = t ? this.worker(t) : this.switchingPane(threadId)
        if (!w) return
        this.freeClaims([w], () => false) // a folder conflict that is over is no failure to answer nothing for
        const s = stateAfterSignin(w.entry, this.d.mainSignedIn, () => this.move(w, 'off'))
        const nowMs = this.d.wallMs()
        // a failed worker answers nothing (Main does); a wake older than the longest claim names messages Main already has
        if (s === 'failed') return
        const at = Number.isFinite(wakeAtMs) ? wakeAtMs : nowMs
        if (wakeTooOld(at, nowMs)) return this.d.audit('worker_wake_stale', { thread: threadId })
        const before = persisted(w.owed).pointer_owed_until
        w.owed = owe(w.owed, { cold: s !== 'live' && s !== 'busy', nowMs, wakeAtMs: at })
        // the wake file is already gone: the file that says a pointer is owed is written now, before the start
        if (persisted(w.owed).pointer_owed_until !== before) this.publish()
        if (s === 'off' || s === 'parked') await this.startNow(threadId, { forPointer: true })
        return
      }
    }
  }

  private async advance(w: WorkerRuntime): Promise<void> {
    const now = this.d.now()
    this.notices.retry(w.id, w.notes)
    switch (w.entry.state) {
      case 'starting': {
        // Workers have no dialog by design; one here (trust, MCP consent, login, a prompt) needs the owner. The pane stays up so
        // the owner can answer it, and the ready timer waits while it is on screen; nobody answering for start_dialog_s ends the
        // start as needs_mac, with its line.
        const seen = await this.lookAt(w)
        const p = w.notes.promptWatch.current
        const waiting = seen && seen.kind !== 'none' ? promptName(seen.kind) : p ? (p.title ?? 'prompt') : null
        if (seen && waiting) {
          // the usage-limit screen is never answered (the owner's Esc ends it): no needs_mac for it (the Mac's 911e7632)
          const answerless = waiting === USAGE_LIMIT_KIND
          if (!answerless && w.notes.dialogSince !== null && now - w.notes.dialogSince > WORKER_TIMING.start_dialog_s) {
            this.d.audit('worker_start_dialog_limit', { thread: w.id })
            await this.endStart(w)
            this.fail(w, 'needs_mac', waiting)
            this.notices.needsMac(w.id, w.notes, waiting)
            return
          }
          w.startedAt = now
          return
        }
        const ready = readReady(this.d.home, w.id)
        if (ready && ready.pid > 0) {
          this.move(w, 'live')
          w.idle = activeNow(w.idle, this.d.wallMs(), this.d.now())
          // seeded: a pane that just said hello is not busy for a window only because this is the first look at its output
          w.busyWatch = { seen: (await w.host?.lastOutputAt()) ?? null, changedAt: null }
          this.d.audit('worker_live', { thread: w.id, pid: String(w.entry.pane_pid) })
          return
        }
        if (w.startedAt !== null && now - w.startedAt >= WORKER_TIMING.ready_s) {
          this.d.audit('worker_not_ready', { thread: w.id })
          await this.endStart(w)
          this.fail(w, 'start_failed', `no verified hello from the hub within ${WORKER_TIMING.ready_s} s`)
        }
        return
      }
      case 'live':
      case 'busy': {
        const seen = await this.lookAt(w)
        const rows = w.rows
        if (rows) {
          w.idle = noteScreen(w.idle, rows, this.d.wallMs(), this.d.now())
          await this.slots.noteFooter(w)
        }
        if (rows) this.slots.noteLimitWait(w, rows) // Claude Code's own wait at a usage limit: the park skip
        const busy = await this.slots.isBusy(w)
        this.move(w, busy ? 'busy' : 'live')
        this.cuts.lookedAt(w, busy) // where the turn began, a new turn, the re-run guard
        const switching = this.d.sdkThreadIds?.().has(w.id)
        if (!switching && (await this.notices.deaf.tick(w, () => this.ownerTyping(w.host as WorkerHost)))) return
        const lookedAt = new Date(this.d.wallMs()).toISOString()
        if (status.turnLook(w, busy, lookedAt)) {
          this.dirty = true // the look that ended the turn (last_turn_at is now): told once, not on the quiet looks after it
          this.d.onEvent?.(turnEndedEvent(this.d, w, lookedAt))
        }
        // a transcript seen once means the session had a turn: the next start resumes it (session_not_saved never misfires)
        if (
          w.entry.session_id &&
          w.entry.turn_session !== w.entry.session_id &&
          w.baseEnv &&
          this.d.sessionSaved(w.entry.cwd, w.entry.session_id, w.baseEnv)
        ) {
          w.entry = { ...w.entry, turn_session: w.entry.session_id }
          this.dirty = true
        }
        if (!switching) delete w.sdkWait
        else if (await readyForSdk(w, this.d, busy, () => this.slots.background(w)?.count !== 0))
          return this.beginEnd(w.id, 'off', 'switched_off', undefined, NO_BG) // a pointer still owed goes with the hand-over
        // also while a switch waits: background work may run for hours, and the message must not wait for it
        if (w.owed.pending) {
          if (await this.typePointer(w)) return
        } else this.notices.heldPointer(w.id, w.notes, null, false)
        if (switching) return
        // no screen, no decision: a failed capture never parks
        if (seen && rows) await this.slots.idleCheck(w, busy || seen.kind !== 'none')
        return
      }
      case 'parking':
      case 'stopping':
        if (w.liveRead && !w.liveRead.sent && now - w.liveRead.since >= LIVE_READ_S) this.signalAfterRead(w)
        if (w.turnWait) return this.slots.waitTurn(w, w.turnWait)
        if (!w.killed && w.parkAt !== null && now - w.parkAt >= WORKER_TIMING.park_grace_s) {
          w.killed = true
          w.host?.signal('SIGKILL')
        }
        // a session whose exit never comes (the host lost it): what tmux says settles it
        if (w.killed && w.parkAt !== null && now - w.parkAt >= WORKER_TIMING.park_grace_s + 5 && w.host) {
          const p = await w.host.probe()
          if (p.kind === 'running') w.host.signal('SIGKILL') // still there: asked again, by its checked group
          const pid = w.entry.pane_pid
          if (p.kind === 'gone' || p.kind === 'dead')
            await this.onExit(w, pid, { pid, code: null, signal: null, hostLost: true, lastRows: [] })
        }
        return
      default:
        return
    }
  }

  /** No pane, no dialog on it: what it showed is over, and nothing stays on offer. */
  private paneGone(w: WorkerRuntime): void {
    delete w.sdkWait
    w.hold = null // the pane the hold was about is gone
    this.notices.release(w.id, w.notes)
    this.dialogs.end(this.offerTarget(w))
  }

  /** Ended, then failed by the caller: the exit sees a session ending on purpose and records it as such. */
  private async endStart(w: WorkerRuntime): Promise<void> {
    w.host?.signal('SIGKILL')
    releaseWorkerFiles(this.d.home, w.id)
    this.paneGone(w)
    await w.host?.close()
  }

  private async lookAt(w: WorkerRuntime): Promise<Screen | null> {
    const host = w.host
    if (!host) return null
    const rows = await host.visibleRows()
    w.rows = rows
    if (rows === null) return null
    this.cuts.rowsSeen(w, rows) // the permission mode, a fresh spinner, one more Esc line
    const still = this.notices.still(w.notes, rows)
    let seen: Screen = still ? liveScreen(rows) : { kind: 'none' }
    const target = this.offerTarget(w)
    const auto = await this.dialogs.sync(target, host, rows, seen, still)
    // the account question Talos answered itself (dialog-reader.ts): the screen read before the answer is not the screen now
    if (auto !== null) {
      this.notices.accountAnswered(w.id, w.notes, auto)
      seen = { kind: 'none' }
    }
    await this.notices.look(w.id, w.notes, rows, seen, auto === null ? still : false, () => this.ownerTyping(host))
    await this.dialogs.answer(target, host) // a tap's answer for the dialog just noted
    return seen
  }

  private offerTarget(w: WorkerRuntime): OfferTarget {
    return offerTargetOf(w, () => {
      this.dirty = true
    })
  }

  /** An attached client typed within dialog_client_quiet_s (the owner's own picker, or the owner at the keys). Unread: no. */
  private async ownerTyping(host: WorkerHost): Promise<boolean> {
    const c = await host.clientActivities()
    if (!c || c.length === 0) return false
    return this.d.wallMs() - Math.max(...c) < WORKER_TIMING.dialog_client_quiet_s * 1000
  }

  /** One tick of the owed pointer on a live session (owed-pointer.ts): typed, held, or settled when late. True: tick used up. */
  private async typePointer(w: WorkerRuntime): Promise<boolean> {
    if (!w.host) return true
    const nowMs = this.d.wallMs()
    // past its deadline the hub has given the message to Main: from here it is settled like one read back late
    if (!w.owed.restored && w.owed.until !== null && nowMs > w.owed.until) w.owed = { ...w.owed, restored: true }
    const before = JSON.stringify(persisted(w.owed))
    const r = await typeOwedPointer({
      pane: w.host,
      state: w.owed,
      nowMs,
      awake: this.d.now(),
      extraDialog: (rows) => detectPrompt(rows) !== null, // an unnamed prompt: do not type (the Mac's guardShape)
      // the file says done (turn begun), or flagged, the moment that is known; a flag keeps the turn, as the Mac does
      onEnter: (s) => {
        w.owed = s
        if (!s.pending) {
          status.pointerEntered(w, new Date(nowMs).toISOString(), this.d.wallMs())
          this.cuts.pointerEntered(w)
        }
        this.publish()
      },
    })
    w.owed = r.state
    if (r.hold === 'refused' && this.notices.deaf.atWork(w)) r.hold = r.held = null // busy: it waits for the turn's end
    auditPointerLook((e, f) => this.d.audit(e, f), w.id, r.enterCheck, w.host?.unknownShapes?.() ?? [])
    status.applyHold(w, r, new Date(nowMs).toISOString(), () => this.publish())
    const wasHeld = w.heldFor ?? null
    if (r.looked && wasHeld && !r.delivered && !r.state.pending) this.notices.heldAtDrop(w.id, w.notes, wasHeld)
    else if (r.looked) {
      const quiet = r.held === 'enter_uncertain' && r.state.enterUncertain === 'line_still_in_box'
      this.notices.heldPointer(w.id, w.notes, quiet ? null : r.held, r.state.leftover)
    }
    if (r.looked && r.held !== wasHeld) {
      w.heldFor = r.held
      if (r.held) {
        const k = r.held === 'refused' ? (w.host.lastKeyRefusal?.() ?? null) : null // the guard's code and the strange row
        this.d.audit('worker_pointer_held', {
          thread: w.id,
          why: r.held,
          ...(k ? { guard: k.why, ...(k.row !== undefined ? { row: k.row } : {}) } : {}),
        })
      }
    }
    if (r.looked) this.notices.deaf.pointer(w, r.delivered, r.held === 'refused' ? w.host : null) // the deaf-thread alarm
    if (r.delivered) {
      w.idle = activeNow(w.idle, nowMs, this.d.now()) // a pointer is activity
      this.d.audit('worker_pointer', { thread: w.id })
    }
    if (r.wroteLine)
      this.publish() // our line is in the box: a supervisor started from here on must know it is ours
    else if (JSON.stringify(persisted(w.owed)) !== before || r.delivered) this.dirty = true
    return r.used
  }

  /** Since when (monotonic s) a running sub-thread's settings have said its start would be refused (worker-launch.ts). */
  readonly subRefusedSince = new Map<string, number>() // read by launch-changes.ts

  private publishIfDue(): void {
    const needs = status.needsYouSignature(this.workers.values())
    if (this.dirty || needs !== this.needsPublished || this.d.now() - this.lastPublish >= PUBLISH_EVERY_S)
      this.publish()
  }

  publish(): void {
    const { threads, own } = status.publishedThreads(this.workers.values(), {
      nowS: this.d.now(),
      wallMs: this.d.wallMs(),
      adopting: (id) => this.adoptPending?.has(id) === true,
      before: (id) => this.rawPrev[id] ?? {},
    })
    const file = buildWorkersFile({
      pid: this.d.supervisorPid,
      nowMs: this.d.wallMs(),
      mainPanePid: this.d.mainPanePid(),
      threads,
      own,
      aside: this.aside.entries,
      kept: this.kept,
    })
    writeWorkersFile(this.d.home, file, this.aside.source)
    this.d.onPublish?.(file, this.ownedPgids())
    this.dirty = false
    this.needsPublished = status.needsYouSignature(this.workers.values())
    this.lastPublish = this.d.now()
  }
}
