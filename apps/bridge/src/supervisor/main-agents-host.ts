// The host's half of "SDK Main's tasks in the Your agent sheet": it feeds the tracker with every message the query says, and writes
// the tracker's snapshot to `run/talos-main-agents.json` (atomic, 0600) for the bridge, on change at most every MAIN_AGENTS_WRITE_MS and
// again every MAIN_AGENTS_REFRESH_MS while it lives, so a host that died shows as a stale file. It also runs the one per-task stop.
// Memory and that one file only; the file is removed when the host stops.
import { removeFile, writeJsonAtomic } from '../fsutil.ts'
import { MAIN_AGENTS_REFRESH_MS, MAIN_AGENTS_WRITE_MS } from '../main-wake.ts'
import type { SdkMessage, SdkQuery } from '../sdk-thread/port.ts'
import { MainTaskTracker } from './main-task-tracker.ts'

export class MainAgentsHost {
  private readonly tracker: MainTaskTracker
  private canStop = false
  private dirty = false
  private wroteAt = Number.NEGATIVE_INFINITY
  private failed = false
  private wroteEpoch: string | undefined

  constructor(
    private readonly d: {
      file: string
      /** Wall-clock ms: the file's `at` is read by another process. */
      wallMs: () => number
      /** Monotonic ms: the write throttle and the refresh never read the wall clock, which can jump. */
      monoMs: () => number
      epoch: () => string
      audit: (event: string, fields?: Record<string, string>) => void
    },
  ) {
    this.tracker = new MainTaskTracker(d.wallMs)
  }

  /**
   * One message of the running query (every message goes through here; the tracker keeps only the task ones). True when whether a
   * background task is live has changed, so the host's live file (which tells the bridge) must be written again.
   */
  message(msg: SdkMessage, child: SdkQuery): boolean {
    if (msg.type !== 'system') return false
    const was = this.tracker.stoppableIds().length
    if (msg.subtype === 'init') this.canStop = typeof child.stopTask === 'function'
    if (this.tracker.onMessage(msg)) this.write(true)
    return this.tracker.stoppableIds().length !== was
  }

  /** An idle Stop: stop every live task, however many the sheet lists. Each call is its own try: one that fails does not spare the rest. */
  async stopAll(child: SdkQuery): Promise<{ stopped: number; failed: number }> {
    const ids = this.tracker.stoppableIds()
    const stopTask = child.stopTask?.bind(child)
    const results = await Promise.allSettled(
      ids.map((id) => (stopTask ? stopTask(id) : Promise.reject(new Error('no stopTask')))),
    )
    const failed = results.filter((r) => r.status === 'rejected').length
    return { stopped: ids.length - failed, failed }
  }

  /** The host's own end of a turn (not a background notification's result): foreground subagents are over with it. */
  turnEnded(): void {
    if (this.tracker.turnEnded()) this.write(true)
  }

  /** A sub-agent or other task is still running that the turn's end waits for (reply debt, #2058). */
  holdsCompletion(): boolean {
    return this.tracker.holdsCompletion()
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
    if (this.tracker.exited()) this.write(true, true)
  }

  /** Every host tick: the rows that may have gone quiet, the throttled write, and the refresh that keeps the file fresh. */
  tick(busy: boolean): void {
    if (this.tracker.quiet(busy)) this.dirty = true
    if (this.d.epoch() !== this.wroteEpoch) this.dirty = true // the bridge matches the file's epoch to Main's live one
    this.write(false)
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

  private write(changed: boolean, now = false): void {
    if (changed) this.dirty = true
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
    } catch {
      if (!this.failed) this.d.audit('main_agents_write_failed')
      this.failed = true
    }
  }
}
