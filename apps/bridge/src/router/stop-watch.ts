// When a thread session's agent stops, its thread gets ONE plain line saying why (stop-reason.ts finds why). A refusal or an API error
// keeps its own card (session-error-watch.ts): this only makes that watch look sooner. A question or a stuck agent gets a line here.
//
// When it looks:
//   - at the poll (every 10 s), for every dedicated thread session that is up;
//   - at a re-check timer the poll sets for a file written too recently (its quiet wait not yet over), so a stop seen by a poll that
//     came just after the last write is told at the end of the wait, not at the next poll: about 10 s at most;
//   - at once, through onWorkerStopped(evt), when the worker engine says a turn ended or the session exited. The poll stays as the
//     backstop: that stream can drop events, and the keys below stop doubles.
// Once per stop: kv `stop_reason:<session>:<uuid>` (the last record's uuid; for a repeat, the first call of the run), set BEFORE the
// post, so a second look, a later poll or a restart never tells it again. Doubles with the other paths are skipped, never repeated:
//   - refusal and error: the error watch's own key (`session_error:...`); this watch never posts them;
//   - an open AskUserQuestion that the phone already shows as cards (permission/question.ts), a dialog or a prompt the supervisor
//     reports (`needs_you`, `dialog`), or a needs-you notice posted since the stop's record was written: remembered as told, not posted;
//   - the needs-you notice, in turn, skips a thread whose stop line is about the session's current last record (stop-wiring.ts).
// A step with no result is stuck only after STUCK_MS of time it was free to run: while a permission card, a prompt or a dialog holds
// it nothing is said and its window starts again, and a gap in the polls longer than ASLEEP_GAP_MS (the bridge or the machine asleep)
// starts every window again.
//   - the quiet notice (quiet-watch.ts) skips a message whose thread was told a stop after it was read (kv `stop_told:<thread>`).
import { statSync } from 'node:fs'
import { WORKER_LIVE_STATES, type WorkerEntryT, type WorkersFileT } from '@talos-app/protocol'
import type { Clock } from '../clock.ts'
import {
  type CheckOpts,
  QUIET_MS as ERROR_QUIET_MS,
  lastConversationRecord,
  readEnd,
  type SessionErrorWatch,
} from './session-error-watch.ts'
import { classifyStop, type StopReason } from './stop-reason.ts'
import { findTranscript, transcriptPath } from './worker-context.ts'

/** The quiet wait before a question or a stuck agent is told: long enough that the turn's next record has started. */
export const STOP_QUIET_MS = 3_000
/** The end of the file read (a stop is decided by the last records; a repeat run fits easily). */
const TAIL_BYTES = 1024 * 1024

/**
 * The worker engine's event (worker-lifecycle/, another machine's change). A LOCAL mirror until that lands: then import
 * `WorkerEvent` from `../worker-lifecycle/index.ts` and delete this copy.
 */
export type WorkerEvent =
  | {
      kind: 'exited'
      at: string
      thread: string
      sessionId: string | null
      pid: number
      code: number | null
      signal: number | null
      hostLost: boolean
      /** Who asked for the exit; null: nobody did. */
      asked: 'owner' | 'cap' | 'idle' | 'stop' | 'update' | 'restart' | null
      transcriptPath: string | null
    }
  | { kind: 'turn_ended'; at: string; thread: string; sessionId: string | null; transcriptPath: string | null }

/** The port the worker engine calls: run the stop check for that thread now. */
export type StopPort = { onWorkerStopped(evt: WorkerEvent): void }

export type StopLine = Extract<StopReason, { kind: 'question' | 'stuck' }> & { exited?: boolean }

export type StopWatchDeps = {
  claudeDir: () => string | undefined
  clock: Pick<Clock, 'now' | 'setTimeout' | 'clearTimeout'>
  /** workers.json now (the timer and the event read it fresh). */
  file: () => WorkersFileT | null
  dedicated: (thread: string) => boolean
  /** When this bridge began watching (ms): older stops are history. */
  sinceMs: number
  seen: (key: string) => boolean
  mark: (key: string) => void
  /** Did the owner end this thread's turn by hand at or after `at`? */
  ownerEndedSince: (thread: string, at: number) => boolean
  /** Has another path told the owner this thread waits on him at or after `since` (question cards now, the needs-you notice)? */
  toldElsewhere: (thread: string, since: number) => boolean
  /** Is a tool prompt of this thread's session waiting on a card right now (permission/relay.ts)? A step held there is not stuck. */
  permissionPending?: (thread: string) => boolean
  /** A line was posted for this stop: the session and its transcript's last record then (the needs-you notice reads it). */
  told?: (thread: string, session: string, lastUuid: string | undefined) => void
  /** The error watch, asked to look at one thread now. */
  errors: Pick<SessionErrorWatch, 'checkThread'>
  /** Posts the line (stop-reason-words.ts) in the thread. Never throws. */
  post: (thread: string, line: StopLine) => Promise<void>
  warn?: (msg: string, f?: Record<string, unknown>) => void
}

export const stopKey = (session: string, uuid: string) => `stop_reason:${session}:${uuid}`
export const stopToldKey = (thread: string) => `stop_told:${thread}`

type Look = { key: string; reason: StopReason; last: string | undefined }
/** Polls further apart than this mean the bridge (or the machine) was asleep: three poll intervals (bridge.ts POLL_MS is 10 s). */
export const ASLEEP_GAP_MS = 3 * 10_000
type Mode = { event?: 'turn_ended' | 'exited'; asked?: boolean; path?: string; session?: string }

export class StopWatch implements StopPort {
  private looks = new Map<string, Look>()
  private timers = new Map<string, { at: number; handle: unknown }>()
  private found = new Map<string, { session: string; path: string | undefined; at: number }>()
  /** When something last held each thread's step (a permission card, a prompt or dialog on the pane): its stuck window starts again then. */
  private heldAt = new Map<string, number>()
  private lastPollAt: number | undefined
  /** When the bridge last woke from a gap in its polls: no step's stuck window counts the time before it. */
  private awakeSince = Number.NEGATIVE_INFINITY

  constructor(private readonly d: StopWatchDeps) {}

  /** The poll: every dedicated thread session that is up. */
  tick(file: WorkersFileT | null, dedicated: (thread: string) => boolean = this.d.dedicated): void {
    const now = this.d.clock.now()
    if (this.lastPollAt !== undefined && now - this.lastPollAt > ASLEEP_GAP_MS) this.awakeSince = now
    this.lastPollAt = now
    if (!file) return
    const live = new Set<string>()
    for (const [thread, e] of Object.entries(file.threads)) {
      if (!dedicated(thread) || !e.session_id) continue
      live.add(thread)
      this.check(thread, e, {})
    }
    for (const t of [...this.looks.keys()]) if (!live.has(t)) this.looks.delete(t)
    for (const m of [this.found, this.heldAt]) for (const t of [...m.keys()]) if (!live.has(t)) m.delete(t)
  }

  /** The worker engine's event: the stop check for that thread, now (see the header). */
  onWorkerStopped(evt: WorkerEvent): void {
    try {
      if (!this.d.dedicated(evt.thread)) return
      const e = this.d.file()?.threads[evt.thread]
      const session = evt.sessionId ?? e?.session_id ?? null
      if (!e || !session) return
      const asked = evt.kind === 'exited' && evt.asked !== null
      const mode: Mode = {
        event: evt.kind,
        asked,
        session,
        ...(evt.transcriptPath ? { path: evt.transcriptPath } : {}),
      }
      const errOpts: CheckOpts = {
        quietMs: 0,
        anyState: true,
        ...(asked ? { refusalOnly: true } : {}),
        ...(evt.transcriptPath ? { path: evt.transcriptPath } : {}),
      }
      this.d.errors.checkThread(evt.thread, { ...e, session_id: session }, errOpts)
      this.check(evt.thread, { ...e, session_id: session }, mode)
    } catch (err) {
      this.d.warn?.('stop check failed', { thread: evt.thread, error: (err as Error).message })
    }
  }

  /** Every re-check timer stopped (the router closing). */
  close(): void {
    for (const t of this.timers.values()) this.d.clock.clearTimeout(t.handle)
    this.timers.clear()
  }

  private check(thread: string, e: WorkerEntryT, m: Mode): void {
    const session = m.session ?? e.session_id
    if (!session) return
    if (!m.event && (!WORKER_LIVE_STATES.includes(e.state) || e.state === 'starting' || e.limit_wait)) return
    const claudeDir = this.d.claudeDir()
    const path = m.path ?? (claudeDir ? this.pathOf(thread, claudeDir, e.cwd, session) : undefined)
    if (!path) return
    let st: { mtimeMs: number; size: number }
    try {
      st = statSync(path)
    } catch {
      return
    }
    const now = this.d.clock.now()
    const quiet = now - st.mtimeMs
    // the error watch's own wait (it guards a turn that goes on after an error record): its re-check comes from here too
    if (!m.event && quiet < ERROR_QUIET_MS) this.recheck(thread, st.mtimeMs + ERROR_QUIET_MS)
    if (!m.event && quiet < STOP_QUIET_MS) {
      this.recheck(thread, st.mtimeMs + STOP_QUIET_MS)
      return
    }
    // the stuck window counts only time the step was free to run and the bridge was awake to see it: a held step's window starts
    // again at every look, so it is never stuck (nor remembered as told) while a prompt holds it
    const held = Boolean(e.needs_you || e.dialog || this.d.permissionPending?.(thread))
    if (held) this.heldAt.set(thread, now)
    const asleep = this.lastPollAt !== undefined && now - this.lastPollAt > ASLEEP_GAP_MS // a timer firing before the first poll after a wake
    const from = Math.max(
      st.mtimeMs,
      this.heldAt.get(thread) ?? Number.NEGATIVE_INFINITY,
      asleep ? now : this.awakeSince,
    )
    const busy = !m.event && e.state === 'busy'
    const { reason, last } = this.look(
      thread,
      path,
      `${st.mtimeMs}:${st.size}:${m.event === 'exited'}:${busy}`,
      now - from,
      m,
      busy,
    )
    if (reason.kind === 'none') {
      if (reason.recheckInMs !== undefined) this.recheck(thread, now + reason.recheckInMs)
      return
    }
    if (reason.kind !== 'question' && reason.kind !== 'stuck') return // a refusal or an error: the error watch's card
    // a busy session's turn has not ended: only a stuck step or an open question is news then (a cut reply needs the turn over)
    if (!m.event && e.state === 'busy' && reason.kind === 'stuck' && reason.how === 'cut') return
    const key = stopKey(session, reason.uuid)
    if (this.d.seen(key)) return
    const at = reason.at ?? now
    const toldOther =
      e.needs_you || e.dialog || this.d.toldElsewhere(thread, at) || (m.asked === true && reason.kind === 'stuck')
    if (at < this.d.sinceMs || this.d.ownerEndedSince(thread, at) || toldOther) {
      this.d.mark(key) // history, moved past, already told, or a stop someone asked for: remembered, never posted
      return
    }
    this.d.mark(key) // BEFORE the post
    this.d.mark(stopToldKey(thread))
    this.d.told?.(thread, session, last)
    const line: StopLine = { ...reason, ...(m.event === 'exited' ? { exited: true } : {}) }
    void this.d
      .post(thread, line)
      .catch((err) => this.d.warn?.('stop line not posted', { thread, error: (err as Error).message }))
  }

  private look(thread: string, path: string, key: string, quietMs: number, m: Mode, busy: boolean): Look {
    const hit = this.looks.get(thread)
    // a cached answer with a pending stuck window is decided again: the quiet time moved
    if (hit && hit.key === `${path}:${key}` && !(hit.reason.kind === 'none' && hit.reason.recheckInMs !== undefined))
      return hit
    const r = readEnd(path, TAIL_BYTES)
    const reason = r
      ? classifyStop(r.lines, { quietMs, exited: m.event === 'exited', busy })
      : ({ kind: 'none' } as const)
    const lastRow = r ? lastConversationRecord(r.lines) : undefined
    const look = { key: `${path}:${key}`, reason, last: typeof lastRow?.uuid === 'string' ? lastRow.uuid : undefined }
    this.looks.set(thread, look)
    return look
  }

  /** One timer per thread, at the earliest moment something is due; it looks at that thread again (and the error watch with it). */
  private recheck(thread: string, at: number): void {
    const t = this.timers.get(thread)
    if (t && t.at <= at) return
    if (t) this.d.clock.clearTimeout(t.handle)
    const handle = this.d.clock.setTimeout(
      () => {
        this.timers.delete(thread)
        try {
          const e = this.d.file()?.threads[thread]
          if (!e?.session_id || !this.d.dedicated(thread)) return
          this.d.errors.checkThread(thread, e)
          this.check(thread, e, {})
        } catch (err) {
          this.d.warn?.('stop re-check failed', { thread, error: (err as Error).message })
        }
      },
      Math.max(0, at - this.d.clock.now()) + 50,
    )
    this.timers.set(thread, { at, handle })
  }

  /** The transcript's path: where the folder name says, else (on a miss, at most once a minute) wherever that session id lives. */
  private pathOf(thread: string, claudeDir: string, cwd: string, session: string): string | undefined {
    const direct = transcriptPath(claudeDir, cwd, session)
    try {
      statSync(direct)
      return direct
    } catch {
      // not there: look in every project folder
    }
    const now = this.d.clock.now()
    const hit = this.found.get(thread)
    if (hit && hit.session === session && (hit.path || now - hit.at < 60_000)) return hit.path
    const path = findTranscript(claudeDir, session)
    this.found.set(thread, { session, path, at: now })
    return path
  }
}
