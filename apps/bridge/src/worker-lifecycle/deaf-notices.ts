// The deaf-thread alarm's steps for one supervisor (the Mac's WorkerDeaf.swift, which has the rules): a session at work is never called
// deaf; one that is not, and whose screen the key guard keeps refusing, is listed, then restarted by Talos with its conversation (at most
// once in RESTART_EVERY_S), and only when that did not help, or cannot be done now, shown to the owner as Needs you. Fed by the refused
// pointer (`pointer`) and by a look at the pane while a run is on (`tick`). The clock itself is deaf-watch.ts.

import { NEEDS_YOU_UNTYPEABLE } from '@talos-app/protocol'
import type { BgFound } from '../supervisor/bg-work.ts'
import { deafRead } from '../supervisor/deaf-look.ts'
import { detectPrompt } from '../supervisor/dialog-reader.ts'
import { liveDialog, stripEscapes } from '../supervisor/screen.ts'
import { atWork, type DeafLook, type DeafStep, isDeaf } from './deaf-watch.ts'
import { draftHeld } from './worker-cap.ts'
import type { NoticeRecords, NoticeRuntime } from './worker-notices.ts'
import type { WorkerRuntime } from './worker-types.ts'

/** Talos restarts a stuck session at most this often, and looks whether it may at most once a minute (it reads the process table). */
const RESTART_EVERY_S = 3600
const RESTART_LOOK_S = 60
/** The last such restart in the thread's notice records, for a supervisor started since (the Mac's `stuckRestartKind`). */
const STUCK_RESTART_KIND = 'stuck restart'
/** The conversation's files are looked at this often at most, and only while the screen looks deaf. */
const WROTE_LOOK_S = 5

export type DeafDeps = {
  /** Monotonic seconds, and wall seconds. */
  now(): number
  wallS(): number
  audit(event: string, fields?: Record<string, string>): void
  /** When the session's conversation or a helper's was last written to (epoch ms; null: not known), and whether its pane has another
   * conversation open than the one Talos knows. */
  lastWrite?(w: WorkerRuntime): { at: number | null; moved: boolean }
  /** What the session started and still runs; null: not known. */
  background?(w: WorkerRuntime): BgFound | null
  /** Restarts the session with its conversation and the message it is owed. */
  restart?(w: WorkerRuntime): Promise<void>
}

export class DeafNotices {
  constructor(
    private readonly d: DeafDeps,
    /** The thread's notice records (worker-notices.ts). */
    private readonly records: { read(id: string): NoticeRecords; write(id: string, m: NoticeRecords): void },
  ) {}

  /** The session is at work (deaf-watch.ts `atWork`): its messages wait for the end of the turn, whatever stands under its box. */
  atWork(w: WorkerRuntime): boolean {
    const r = w.notes
    if (!r.deafWrote || this.d.now() - r.deafWrote.looked >= WROTE_LOOK_S)
      r.deafWrote = { looked: this.d.now(), ...(this.d.lastWrite?.(w) ?? { at: null, moved: false }) }
    const turn = w.entry.turn_started_at ? Date.parse(w.entry.turn_started_at) : Number.NaN
    const since = r.deafWrote.at ?? (Number.isNaN(turn) ? null : turn)
    return atWork(since === null ? null : Math.max(0, this.d.wallS() - since / 1000), w.entry.state === 'busy')
  }

  /** One look at the owed pointer: typed (typing works), or refused by the guard (`refusedBy`: its pane). */
  pointer(w: WorkerRuntime, delivered: boolean, refusedBy: { lastKeyRefusal?(): { why: string } | null } | null): void {
    const r = w.notes
    const why = refusedBy ? (refusedBy.lastKeyRefusal?.()?.why ?? null) : null
    if (delivered) this.steps(w, r.deaf.end())
    else if (isDeaf(why)) {
      const wall = this.d.wallS()
      r.deaf.countRefusal(wall)
      this.steps(w, r.deaf.observe(true, this.d.now(), wall))
    }
  }

  /**
   * Each tick on a live pane. While a run is on the pane is read ONCE: a clear stretch ends the run, a deaf look goes on with it, and a
   * look that cannot say counts for nothing (the Mac's noteDeafScreen). A flag a dialog took is raised again once it is empty. True: the
   * session is being restarted.
   */
  async tick(w: WorkerRuntime, typing: () => Promise<boolean>): Promise<boolean> {
    const run = w.notes.deaf
    let look: DeafLook = 'none'
    if (run.sinceWall !== null && w.host) {
      look = await this.look(w, typing)
      if (look !== 'none') this.steps(w, run.observe(look === 'deaf', this.d.now(), this.d.wallS()))
    }
    if (!run.needsYou) return false
    // only on a look that says so now: the owner may be typing, or a turn may have begun, since the run was flagged
    if (look === 'deaf' && (await this.restartStuck(w))) return true
    if (w.notes.needsYou === null) this.raise(w)
    return false
  }

  /** What this tick's one read of the pane is worth. */
  private async look(w: WorkerRuntime, typing: () => Promise<boolean>): Promise<DeafLook> {
    const r = w.notes
    // a real dialog or prompt is up (it has its own card and line), or the owner scrolled back: no evidence either way
    if (r.needsYou !== null && r.needsYou !== NEEDS_YOU_UNTYPEABLE) return 'none'
    if (r.promptWatch.current !== null || w.heldFor === 'copy_mode') return 'none'
    const escaped = (await w.host?.visibleRowsEscaped()) ?? null
    if (escaped !== null) {
      const rows = escaped.map(stripEscapes)
      if (liveDialog(rows).kind !== 'none' || detectPrompt(rows) !== null) return 'none'
    }
    const { look, why } = deafRead(escaped)
    if (look !== 'deaf') return look
    if (this.atWork(w)) return 'clear'
    if (w.entry.state === 'busy' && why === 'no_input_box') return 'none' // a turn can hide the box
    return (await typing()) ? 'none' : 'deaf' // the owner's own typing in an attached window is the owner's
  }

  /**
   * Restarts a stuck session, unless it was restarted for this within the hour, something it started still runs, the owner's own
   * text is in its box, or its pane has another conversation open. True: it is on its way.
   */
  private async restartStuck(w: WorkerRuntime): Promise<boolean> {
    const r = w.notes
    const t = this.d.now()
    if (!this.d.restart || !w.host || (w.entry.state !== 'live' && w.entry.state !== 'busy')) return false
    if (r.deafRestartedAt !== null && t - r.deafRestartedAt < RESTART_EVERY_S) return false
    if (r.deafRestartLookAt !== null && t - r.deafRestartLookAt < RESTART_LOOK_S) return false
    r.deafRestartLookAt = t
    const records = this.records.read(w.id)
    const last = records[STUCK_RESTART_KIND]
    const ago = last ? this.d.wallS() - last.at : -1
    if (ago >= 0 && ago < RESTART_EVERY_S) return false
    if (this.d.background?.(w)?.count !== 0 || r.deafWrote?.moved || (await draftHeld(w.host))) {
      this.d.audit('deaf_thread', { thread: w.id, step: 'restart_held' })
      return false
    }
    r.deafRestartedAt = t
    records[STUCK_RESTART_KIND] = { at: this.d.wallS(), open: false }
    this.records.write(w.id, records)
    r.deaf.end()
    this.unflag(r)
    this.d.audit('worker_restart_stuck', { thread: w.id })
    await this.d.restart(w)
    return true
  }

  /** The pane is gone: the run ends with it. */
  release(id: string, r: NoticeRuntime): void {
    this.over(id, r, r.deaf.end())
  }

  private raise(w: WorkerRuntime): void {
    const r = w.notes
    r.needsYou = NEEDS_YOU_UNTYPEABLE
    r.needsYouAt = new Date((r.deaf.sinceWall ?? this.d.wallS()) * 1000).toISOString()
    r.needsYouResetsAt = null
    this.d.audit('deaf_thread', { thread: w.id, step: 'needs_you' })
  }

  private unflag(r: NoticeRuntime): void {
    if (r.needsYou !== NEEDS_YOU_UNTYPEABLE) return
    r.needsYou = null
    r.needsYouAt = null
    r.needsYouResetsAt = null
  }

  private over(id: string, r: NoticeRuntime, steps: DeafStep[]): void {
    if (!steps.some((s) => s.kind === 'recovered')) return
    this.d.audit('deaf_thread', { thread: id, step: 'recovered' })
    this.unflag(r)
  }

  /** What became due on the watch: listed, or over. The restart and the flag are `tick`'s. */
  private steps(w: WorkerRuntime, steps: DeafStep[]): void {
    if (steps.some((s) => s.kind === 'notice')) this.d.audit('deaf_thread', { thread: w.id, step: 'notice' })
    this.over(w.id, w.notes, steps)
  }
}
