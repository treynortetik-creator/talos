// The host's half of "SDK Main's tasks in the Your agent sheet": it feeds the tracker with every message the query says, and writes
// the tracker's snapshot to `run/talos-main-agents.json` (atomic, 0600) for the bridge, on change at most every MAIN_AGENTS_WRITE_MS and
// again every MAIN_AGENTS_REFRESH_MS while it lives, so a host that died shows as a stale file. It also runs the one per-task stop.
// Memory and that one file only; the file is removed when the host stops.
import { removeFile, writeJsonAtomic } from '../fsutil.ts'
import { MAIN_AGENTS_REFRESH_MS, MAIN_AGENTS_WRITE_MS, readMainTurnThread } from '../main-wake.ts'
import { BACKGROUND_TASK_CEILING_MS } from '../sdk-thread/background-tasks.ts'
import type { SdkMessage, SdkQuery } from '../sdk-thread/port.ts'
import { dropHelpersNote, writeHelpersNote } from './main-helpers-note.ts'
import { ReportWait } from './main-report-wait.ts'
import { MainTaskTracker } from './main-task-tracker.ts'

/** The note of the helpers counts for a day (main-helpers-note.ts), so an hour's age does no harm. */
const NOTE_AGAIN_MS = 60 * 60_000

export class MainAgentsHost {
  private readonly tracker: MainTaskTracker
  private readonly report: ReportWait
  private canStop = false
  private dirty = false
  private wroteAt = Number.NEGATIVE_INFINITY
  private failed = false
  private wroteEpoch: string | undefined
  /** Each moved command's task id to the thread whose turn moved it, oldest first: the oldest living one keeps the line. */
  private readonly movedBy = new Map<string, string>()
  /** Helpers that ran when the owner pressed Stop: a restart says nothing of them. */
  private readonly stopped = new Set<string>()
  /** What the note on disk holds of this child; '' while it noted nothing, so an unsent note of an earlier one is left alone. */
  private noted = ''
  private notedAt = 0
  /** How many moved commands the live file last said ran. */
  private movedSaid = 0

  constructor(
    private readonly d: {
      file: string
      /** Wall-clock ms: the file's `at` is read by another process. */
      wallMs: () => number
      /** Monotonic ms: the write throttle and the refresh never read the wall clock, which can jump. */
      monoMs: () => number
      epoch: () => string
      audit: (event: string, fields?: Record<string, string>) => void
      /** The tool_use ids of the commands the host moved to the background (main-steer-move.ts). */
      moved: () => ReadonlySet<string>
      /** The bridge's home: where read_inbound notes the thread a turn answers. */
      home: string
    },
  ) {
    this.tracker = new MainTaskTracker(d.wallMs)
    this.report = new ReportWait(d.monoMs)
  }

  /**
   * One message of the running query (every message goes through here; the tracker keeps only the task ones). True when whether a
   * background task is live has changed, so the host's live file (which tells the bridge) must be written again.
   */
  message(msg: SdkMessage, child: SdkQuery): boolean {
    if (msg.type !== 'system') return false
    const was = this.tracker.liveTasks()
    if (msg.subtype === 'init') this.canStop = typeof child.stopTask === 'function'
    const held = this.tracker.completionIds()
    if (this.tracker.onMessage(msg)) this.write(true)
    if (msg.subtype === 'init') this.report.turnOpened()
    if (msg.subtype === 'session_state_changed') this.report.sessionState((msg as { state?: unknown }).state)
    if (held.some((id) => !this.tracker.isStoppable(id))) this.report.agentEnded()
    const next = this.tracker.liveTasks()
    return next.tasks !== was.tasks || next.taskStartedAt !== was.taskStartedAt
  }

  /** An idle Stop: stop every live task, however many the sheet lists. Each call is its own try: one that fails does not spare the rest. */
  async stopAll(child: SdkQuery): Promise<{ stopped: number; failed: number }> {
    this.forgetHelpers()
    const ids = this.tracker.stoppableIds()
    const stopTask = child.stopTask?.bind(child)
    const results = await Promise.allSettled(
      ids.map((id) => (stopTask ? stopTask(id) : Promise.reject(new Error('no stopTask')))),
    )
    const failed = results.filter((r) => r.status === 'rejected').length
    return { stopped: ids.length - failed, failed }
  }

  /** Any result of the child, an empty one or a background notification's too: a turn it had open is over. */
  turnResult(): void {
    this.report.turnResult()
  }

  /** The host's own end of a turn (not a background notification's result): foreground subagents are over with it. */
  turnEnded(ownerStopped = false): void {
    if (this.tracker.turnEnded()) this.write(true)
    if (ownerStopped) this.forgetHelpers()
    // the turn's epoch changes right after this: the thread it answered is read now and given to the commands it moved
    this.noteMoved(readMainTurnThread(this.d.home, this.d.epoch()))
  }

  /** Forgets the commands that ended; gives each new one the thread `here` (the turn that moved it, when known). */
  private noteMoved(here?: string): void {
    const ids = this.movedIds()
    for (const k of [...this.movedBy.keys()]) if (!ids.includes(k)) this.movedBy.delete(k)
    if (here !== undefined) for (const id of ids) if (!this.movedBy.has(id)) this.movedBy.set(id, here)
  }

  /** The live, stoppable tasks of the commands the host moved to the background (not what the agent itself put there). */
  movedIds(): string[] {
    return this.tracker.idsOfTools(this.d.moved())
  }

  /**
   * The host's part of `run/main-sdk-live`: how many background tasks run, and how many of them are commands we moved, with the thread
   * of the oldest one still running (the bridge then says Main is still working there). Remembers what it said, for `tick`.
   */
  liveFields(): { tasks?: number; taskStartedAt?: number; moved?: number; movedThread?: string } {
    const live = this.tracker.liveTasks()
    this.noteMoved()
    const moved = this.movedIds().length
    const movedThread = this.movedBy.values().next().value
    this.movedSaid = moved
    return {
      ...(live.tasks ? live : {}),
      ...(moved ? { moved, ...(movedThread ? { movedThread } : {}) } : {}),
    }
  }

  /** What a control's checks need of the host: whether tasks run, and how many of them are commands we moved. */
  controlState(): { tasks: boolean; moved: number } {
    return { tasks: this.taskCount() > 0, moved: this.movedIds().length }
  }

  /** An idle Stop while only moved commands run: stops those and nothing else (a dev server the agent started goes on). */
  async stopMoved(child: SdkQuery): Promise<{ stopped: number; failed: number }> {
    const stopTask = child.stopTask?.bind(child)
    const ids = this.movedIds()
    const results = await Promise.allSettled(
      ids.map((id) => (stopTask ? stopTask(id) : Promise.reject(new Error('no stopTask')))),
    )
    const failed = results.filter((r) => r.status === 'rejected').length
    return { stopped: ids.length - failed, failed }
  }

  /** The background helper with this id runs now (its asks may outlive Main's turn). */
  helperRuns(id: string): boolean {
    return this.tracker.runsInBackground(id)
  }

  /** A sub-agent or other task is still running that the turn's end waits for (reply debt, #2058). */
  holdsCompletion(): boolean {
    return this.tracker.holdsCompletion()
  }

  /**
   * The same for a change that ends the child (the terminal, another model), which waits for Main's report on what ended too. A task that
   * never reports its end holds it only so long.
   */
  holdsRestart(): boolean {
    return this.tracker.holdsCompletion(BACKGROUND_TASK_CEILING_MS) || this.report.holds()
  }

  /** Until when a background task held a message read at `at`; null: none did (reply debt, #2484). */
  heldUntil(at: number): number | null {
    return this.tracker.heldUntil(at)
  }

  /** How many live tasks an idle Stop would stop (what the app's button counts). */
  taskCount(): number {
    return this.tracker.stoppableIds().length
  }

  /** A background task is still there to stop: a turn Stop leaves it running, and its answer says so. */
  backgroundState(): { live: boolean; unlisted: boolean } {
    return this.tracker.backgroundState()
  }

  /** The query ended (or its child died): what ran is `unknown` now. */
  exited(): void {
    this.canStop = false
    this.movedBy.clear()
    this.noted = ''
    this.report.reset()
    if (this.tracker.exited()) this.write(true, true)
  }

  /** Every host tick: the rows that may have gone quiet, the throttled write, and the refresh that keeps the file fresh. True when the live file is out of date. */
  tick(busy: boolean): boolean {
    if (this.tracker.quiet(busy)) this.dirty = true
    if (this.d.epoch() !== this.wroteEpoch) this.dirty = true // the bridge matches the file's epoch to Main's live one
    this.write(false)
    return this.movedIds().length !== this.movedSaid // a moved command began or ended: the live file says so at once
  }

  /** The per-task stop of the app's `agent_stop`: false when the host holds no live row by that id; throws when the query cannot stop one. */
  async stop(child: SdkQuery, taskId: string): Promise<boolean> {
    if (!this.tracker.isStoppable(taskId)) return false
    if (typeof child.stopTask !== 'function') throw new Error('this query has no stopTask')
    await child.stopTask(taskId)
    return true
  }

  remove(): void {
    removeFile(this.d.file)
  }

  /** The owner's Stop: the helpers that run now are not named after a restart. */
  private forgetHelpers(): void {
    for (const h of this.tracker.helpers()?.rows ?? []) this.stopped.add(h.id)
    dropHelpersNote(this.d.home)
    this.noted = ''
  }

  /** Keeps the names of the running helpers on disk (main-helpers-note.ts). `refresh`: written again now and then, so its age stays true. */
  private note(refresh = false): void {
    const now = this.tracker.helpers()
    if (!now) return // the child left: what it ran stays noted for the next start
    const names = now.rows.filter((h) => !this.stopped.has(h.id)).map((h) => h.name)
    const key = names.length > 0 ? JSON.stringify([now.session, names]) : ''
    const at = this.d.wallMs()
    // not at every refresh: each write moves the folder the bridge watches, and it would look through everything again
    if (key === this.noted && (key === '' || !refresh || at - this.notedAt < NOTE_AGAIN_MS)) return
    this.noted = key
    this.notedAt = at
    writeHelpersNote(this.d.home, now.session, names, at)
  }

  private write(changed: boolean, now = false): void {
    if (changed) this.dirty = true
    if (changed) this.note()
    const mono = this.d.monoMs()
    const due =
      mono - this.wroteAt >= MAIN_AGENTS_REFRESH_MS ||
      (this.dirty && (now || mono - this.wroteAt >= MAIN_AGENTS_WRITE_MS))
    if (!due) return
    const snapshot = this.tracker.snapshot(this.canStop)
    if (!snapshot) return
    const at = this.d.wallMs()
    const epoch = this.d.epoch()
    try {
      writeJsonAtomic(this.d.file, { session: snapshot.session_id, epoch, at, snapshot }, 0o600)
      this.wroteAt = mono
      this.wroteEpoch = epoch
      this.dirty = false
      this.note(true)
    } catch {
      if (!this.failed) this.d.audit('main_agents_write_failed')
      this.failed = true
    }
  }
}
