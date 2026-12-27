// When a thread session's agent stops, its thread gets ONE plain line saying why (stop-reason.ts finds why). A refusal or an API error
// keeps its own card (session-error-watch.ts): this only makes that watch look sooner. A question or a stuck agent gets a line here.
// A turn that ended on a question waits until the transcript has been still for QUESTION_QUIET_MS (2 minutes); a stuck agent, and an open
// AskUserQuestion (the session is blocked on it), wait STOP_QUIET_MS; an exit is told at once.
// A question still waiting is told at the end of its wait also when that session is parked or off by then.
//
// When it looks:
//   - at the poll (every 10 s), for every dedicated thread session that is up;
//   - at a re-check timer the poll sets for a file written too recently (its quiet wait not yet over), so a stop seen by a poll that
//     came just after the last write is told at the end of the wait, not at the next poll: about 10 s at most;
//   - at once, through onWorkerStopped(evt), when the worker engine says a turn ended or the session exited. The poll stays as the
//     backstop: that stream can drop events, and the keys below stop doubles.
//     An event that comes late (the bridge was down, or a log replayed after a reset) is dropped, left to the poll: one whose `at` is
//     before the transcript's last write (EVENT_SLACK_MS allowed), before workers.json's last_turn_at or turn_started_at, or not a time.
//     Judged against a later transcript, a turn still running would read as cut off.
// Once per stop: kv `stop_reason:<session>:<uuid>` (the last record's uuid; for a repeat, the first call of the run), set BEFORE the
// post, so a second look, a later poll or a restart never tells it again. A repeat is read back to its first call (up to
// RUN_MAX_BYTES); past that the first call in view moves, so each look also marks the run's newest call, and a run holding any
// marked call is already told. Doubles with the other paths are skipped, never repeated:
//   - refusal and error: the error watch's own key (`session_error:...`); this watch never posts them;
//   - an open AskUserQuestion that the phone already shows as cards (permission/question.ts), a dialog or a prompt the supervisor
//     reports (`needs_you`, `dialog`), or a needs-you notice posted since the stop's record was written: remembered as told, not posted;
//   - the needs-you notice, in turn, skips a thread whose stop line is about the session's current last record (stop-wiring.ts).
// A step with no result is stuck only after STUCK_MS of time it was free to run: while a permission card, a prompt or a dialog holds
// it nothing is said and its window starts again. Wall time that advances ASLEEP_GAP_MS beyond the monotonic clock starts every
// window again. Slow polls with both clocks advancing count as awake time.
//   - the quiet notice (quiet-watch.ts) skips a message of this thread told a stop after it was read (kv `stop_told:<thread>`),
//     while the session is still at that stop (stop-wiring.ts stopToldSince).
import { statSync } from 'node:fs'
import { WORKER_LIVE_STATES, type WorkerEntryT, type WorkersFileT } from '@talos-app/protocol'
import type { Clock } from '../clock.ts'
import type { WorkerEvent } from '../worker-lifecycle/index.ts'
import {
  type CheckOpts,
  QUIET_MS as ERROR_QUIET_MS,
  lastConversationRecord,
  readEnd,
  type SessionErrorWatch,
} from './session-error-watch.ts'
import { classifyStop, runMayStartEarlier, type StopReason } from './stop-reason.ts'
import { findTranscript, pathInProjects, transcriptPath } from './worker-context.ts'

/** The stuck kinds that mean "nothing answered the last record". */
const NO_REPLY = new Set(['no_reply_tool', 'no_reply_prompt', 'no_reply_notice', 'no_reply_stream'])

/** The quiet wait before a stuck agent or an open AskUserQuestion is told: long enough that the turn's next record has started. */
export const STOP_QUIET_MS = 3_000
/** The quiet wait before a question is told (an agent that asked and went on, or another turn about to start, is common): two minutes. */
export const QUESTION_QUIET_MS = 2 * 60_000
/** How far the transcript's last write may come after an event's `at` and the event still be about it (clocks and mtimes are coarse). */
export const EVENT_SLACK_MS = 1_000
/** The end of the file read first (most stops are decided by the last records). */
const TAIL_BYTES = 1024 * 1024
/** The most read to find where a repeat run starts: calls with large results (screenshots) fill the first read after a few. */
const RUN_MAX_BYTES = 32 * TAIL_BYTES

/** The transcript's end, read further back while a run of identical calls reaches the start of what was read. */
export function readRun(path: string, through?: number): ReturnType<typeof readEnd> {
  for (let bytes = TAIL_BYTES; ; bytes *= 2) {
    const r = readEnd(path, bytes)
    if (!r || r.whole || bytes >= RUN_MAX_BYTES || !runMayStartEarlier(r.lines, through)) return r
  }
}

/** The port the worker engine calls: run the stop check for that thread now. */
export type StopPort = { onWorkerStopped(evt: WorkerEvent): void }

/** `session` and `last`: the session the stop is in and its transcript's last record then (the card made for the line binds both). */
export type StopLine = Extract<StopReason, { kind: 'question' | 'stuck' }> & {
  exited?: boolean
  session?: string
  last?: string
}
/** What brought a stop line: the supervisor's event, or a look while workers.json says the session is in a turn (`busy`). */
export type StopAt = { event?: 'turn_ended' | 'exited'; busy: boolean }

export type StopWatchDeps = {
  claudeDir: () => string | undefined
  clock: Pick<Clock, 'now' | 'setTimeout' | 'clearTimeout'>
  /** Monotonic milliseconds, from the same environment as the wall clock. */
  monotonicNow?: (() => number) | undefined
  /** workers.json now (the timer and the event read it fresh). */
  file: () => WorkersFileT | null
  dedicated: (thread: string) => boolean
  /** When this bridge began watching (ms): older stops are history. */
  sinceMs: number
  seen: (key: string) => boolean
  mark: (key: string) => void
  /** Takes a mark back: the line it stood for was not posted. */
  unmark: (key: string) => void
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
  /** Posts the line (stop-reason-words.ts) in the thread. `at`: what brought it (a turn end or an exit), and whether the turn still runs. Never throws. */
  post: (thread: string, line: StopLine, at: StopAt) => Promise<void>
  warn?: (msg: string, f?: Record<string, unknown>) => void
}

export const stopKey = (session: string, uuid: string) => `stop_reason:${session}:${uuid}`
export const stopToldKey = (thread: string) => `stop_told:${thread}`

/** `due`: a stop inside its window, which ends once the session was quiet this long; until then the same file gives the same answer. */
type Look = { key: string; reason: StopReason; last: string | undefined; due?: number }
/** Wall time beyond the monotonic clock that counts as a sleep gap, kept at three normal poll intervals. */
export const ASLEEP_GAP_MS = 3 * 10_000
type Mode = { event?: 'turn_ended' | 'exited'; asked?: boolean; path?: string; session?: string }

export class StopWatch implements StopPort {
  private looks = new Map<string, Look>()
  private timers = new Map<string, { at: number; handle: unknown }>()
  private found = new Map<string, { session: string; path: string | undefined; at: number }>()
  /** When something last held each thread's step (a permission card, a prompt or dialog on the pane): its stuck window starts again then. */
  private heldAt = new Map<string, number>()
  /** The session whose question waits out its 2 minutes, per thread: it is told even when that session is parked or off by then. */
  private asking = new Map<string, string>()
  /** The last event path told as ignored: one warn for it, though several looks read the same event. */
  private ignoredPath: string | undefined
  private lastPoll: { wall: number; monotonic: number | undefined } | undefined
  /** When the bridge last woke: no step's stuck window counts the time before it. */
  private awakeSince = Number.NEGATIVE_INFINITY

  constructor(private readonly d: StopWatchDeps) {}

  /** The poll: every dedicated thread session that is up. */
  tick(file: WorkersFileT | null, dedicated: (thread: string) => boolean = this.d.dedicated): void {
    const now = this.d.clock.now()
    const monotonic = this.d.monotonicNow?.()
    if (this.hasSleepGap(now, monotonic)) this.awakeSince = now
    this.lastPoll = { wall: now, monotonic }
    if (!file) return
    const live = new Set<string>()
    for (const [thread, e] of Object.entries(file.threads)) {
      if (!dedicated(thread) || !e.session_id) continue
      live.add(thread)
      this.check(thread, e, {})
    }
    for (const t of [...this.looks.keys()]) if (!live.has(t)) this.looks.delete(t)
    for (const m of [this.found, this.heldAt, this.asking]) for (const t of [...m.keys()]) if (!live.has(t)) m.delete(t)
  }

  /** When the bridge's polls last resumed after a gap (now, when this look comes after one): no window counts time before it. The main session's stop watch reads it. */
  awakeFrom(now = this.d.clock.now()): number {
    return this.hasSleepGap(now, this.d.monotonicNow?.()) ? now : this.awakeSince
  }

  private hasSleepGap(wall: number, monotonic: number | undefined): boolean {
    const previous = this.lastPoll
    if (!previous) return false
    const elapsed = monotonic !== undefined && previous.monotonic !== undefined ? monotonic - previous.monotonic : 0
    return wall - previous.wall - elapsed > ASLEEP_GAP_MS
  }

  /** The worker engine's event: the stop check for that thread, now (see the header). */
  onWorkerStopped(evt: WorkerEvent): void {
    if (evt.kind === 'dropped') return // nothing to look at: the poll is the backstop
    try {
      if (!this.d.dedicated(evt.thread)) return
      const e = this.d.file()?.threads[evt.thread]
      const session = evt.sessionId ?? e?.session_id ?? null
      if (!e || !session) return
      if (e.cut_turn) return // it goes on by itself, or the owner has a card with "Go on"
      if (this.stale(evt, e, session)) return // the poll looks at it as it is now
      const asked = evt.kind === 'exited' && evt.asked !== null
      const named = this.namedPath(evt)
      const mode: Mode = {
        event: evt.kind,
        asked,
        session,
        ...(named ? { path: named } : {}),
      }
      const errOpts: CheckOpts = {
        quietMs: 0,
        anyState: true,
        ...(asked ? { refusalOnly: true } : {}),
        ...(named ? { path: named } : {}),
      }
      this.d.errors.checkThread(evt.thread, { ...e, session_id: session }, errOpts)
      this.check(evt.thread, { ...e, session_id: session }, mode)
    } catch (err) {
      this.d.warn?.('stop check failed', { thread: evt.thread, error: (err as Error).message })
    }
  }

  /** The event's transcript path, used only when it resolves under the Claude projects folder: it was read from a file. */
  private namedPath(evt: Exclude<WorkerEvent, { kind: 'dropped' }>): string | undefined {
    const named = evt.transcriptPath
    if (!named) return undefined
    const claudeDir = this.d.claudeDir()
    const path = claudeDir ? pathInProjects(claudeDir, named) : undefined
    if (!path && this.ignoredPath !== named) {
      this.ignoredPath = named
      this.d.warn?.('worker event transcript path ignored', { thread: evt.thread })
    }
    return path
  }

  /** Is this event older than what the session did since (see the header)? A transcript that cannot be found is no evidence. */
  private stale(evt: Exclude<WorkerEvent, { kind: 'dropped' }>, e: WorkerEntryT, session: string): boolean {
    const at = Date.parse(evt.at)
    if (Number.isNaN(at)) return true
    for (const later of [e.last_turn_at, e.turn_started_at]) if (later && Date.parse(later) > at) return true
    // an exit that names no session belongs to the run that was up then: a run that started after it is not the one that exited
    if (!evt.sessionId && e.started_at && Date.parse(e.started_at) > at) return true
    const claudeDir = this.d.claudeDir()
    const path = this.namedPath(evt) ?? (claudeDir ? this.pathOf(evt.thread, claudeDir, e.cwd, session) : undefined)
    if (!path) return false
    try {
      return statSync(path).mtimeMs > at + EVENT_SLACK_MS
    } catch {
      return false
    }
  }

  /**
   * How this session thread's turn ended, using transcript records through the supervisor's reported end.
   */
  reasonNow(thread: string, evt?: Exclude<WorkerEvent, { kind: 'dropped' }>): StopReason | undefined {
    const e = this.d.file()?.threads[thread]
    const session = evt?.sessionId ?? e?.session_id
    if (!session) return undefined
    const claudeDir = this.d.claudeDir()
    const path =
      (evt && this.namedPath(evt)) ?? (claudeDir && e ? this.pathOf(thread, claudeDir, e.cwd, session) : undefined)
    if (!path) return undefined
    let mtimeMs: number
    try {
      mtimeMs = statSync(path).mtimeMs
    } catch {
      return undefined
    }
    const ended = Date.parse(evt?.at ?? e?.last_turn_at ?? '')
    const through = Number.isFinite(ended) ? ended : undefined
    const r = readRun(path, through)
    if (!r) return undefined
    return classifyStop(r.lines, {
      through,
      quietMs: this.d.clock.now() - Math.min(mtimeMs, through ?? mtimeMs),
      exited: evt?.kind === 'exited',
      busy: false,
    })
  }

  /** Every re-check timer stopped (the router closing). */
  close(): void {
    for (const t of this.timers.values()) this.d.clock.clearTimeout(t.handle)
    this.timers.clear()
  }

  private check(thread: string, e: WorkerEntryT, m: Mode): void {
    const session = m.session ?? e.session_id
    if (!session) return
    if (!m.event && (e.state === 'starting' || e.limit_wait)) return
    const down = !m.event && !WORKER_LIVE_STATES.includes(e.state)
    if (down && this.asking.get(thread) !== session) return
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
    const from = Math.max(st.mtimeMs, this.heldAt.get(thread) ?? Number.NEGATIVE_INFINITY, this.awakeFrom(now))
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
    if (down && reason.kind !== 'question') return
    // a turn that ended on a question waits for a transcript still for QUESTION_QUIET_MS, on the poll and on a turn-end event (an exit tells at once)
    if (
      reason.kind === 'question' &&
      reason.how === 'text' &&
      m.event !== 'exited' &&
      now - st.mtimeMs < QUESTION_QUIET_MS
    ) {
      this.asking.set(thread, session)
      this.recheck(thread, st.mtimeMs + QUESTION_QUIET_MS)
      return
    }
    // A tail nobody answered is news only while the pane is working on it (a hung request keeps its spinner going): an idle live
    // session sitting on one is a resumed session, not a stuck one. An exit event says the session is gone: that is news.
    if (!m.event && e.state !== 'busy' && reason.kind === 'stuck' && NO_REPLY.has(reason.how)) return
    const key = stopKey(session, reason.uuid)
    const run = reason.kind === 'stuck' ? (reason.uuids ?? []).map((u) => stopKey(session, u)) : []
    const newest = run[0]
    const carry = () => {
      if (newest && !this.d.seen(newest)) this.d.mark(newest)
    }
    if (this.d.seen(key) || run.some((k) => this.d.seen(k))) {
      carry()
      return
    }
    const at = reason.at ?? now
    const toldOther =
      e.needs_you || e.dialog || this.d.toldElsewhere(thread, at) || (m.asked === true && reason.kind === 'stuck')
    if (at < this.d.sinceMs || this.d.ownerEndedSince(thread, at) || toldOther) {
      this.d.mark(key) // history, moved past, already told, or a stop someone asked for: remembered, never posted
      carry()
      return
    }
    this.d.mark(key) // BEFORE the post
    carry()
    this.d.mark(stopToldKey(thread))
    this.d.told?.(thread, session, last)
    const line: StopLine = {
      ...reason,
      session,
      ...(last !== undefined ? { last } : {}),
      ...(m.event === 'exited' ? { exited: true } : {}),
    }
    void this.d
      .post(thread, line, { ...(m.event ? { event: m.event } : {}), busy: !m.event && e.state === 'busy' })
      .catch((err) => {
        // nothing was told: the quiet notice may speak. A store closed by a stop while the post was in flight throws here:
        // this runs detached, so it must not throw out of the catch.
        try {
          this.d.unmark(stopToldKey(thread))
        } catch {}
        this.d.warn?.('stop line not posted', { thread, error: (err as Error).message })
      })
  }

  private look(thread: string, path: string, key: string, quietMs: number, m: Mode, busy: boolean): Look {
    const hit = this.looks.get(thread)
    if (hit && hit.key === `${path}:${key}`) {
      if (hit.due === undefined) return hit
      // its window is still open: only the time left moved
      if (quietMs < hit.due) return { ...hit, reason: { kind: 'none', recheckInMs: hit.due - quietMs } }
    }
    const r = readRun(path)
    const reason: StopReason = r
      ? classifyStop(r.lines, { quietMs, exited: m.event === 'exited', busy })
      : { kind: 'none' }
    const lastRow = r ? lastConversationRecord(r.lines) : undefined
    const look: Look = {
      key: `${path}:${key}`,
      reason,
      last: typeof lastRow?.uuid === 'string' ? lastRow.uuid : undefined,
      ...(reason.kind === 'none' && reason.recheckInMs !== undefined ? { due: quietMs + reason.recheckInMs } : {}),
    }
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
    if (hit && hit.session === session) {
      // a path found earlier that is gone (the folder was renamed or the file moved) is looked for again, by session id
      if (hit.path && !pathExists(hit.path)) this.found.delete(thread)
      else if (hit.path || now - hit.at < 60_000) return hit.path
    }
    const path = findTranscript(claudeDir, session)
    this.found.set(thread, { session, path, at: now })
    return path
  }
}

function pathExists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}
