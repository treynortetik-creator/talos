// Small pure helpers of the SDK thread runner (runner.ts), kept apart so that file stays within its size.
import type { WorkerEntryT } from '@talos-app/protocol'
import type { Handoff, WorkerAsked, WorkerEvent } from '../worker-lifecycle/index.ts'
import { holdsBackground } from './background-tasks.ts'
import type { Clock, SdkThreadPort, StoredSdk } from './port.ts'
import type { Rec } from './rec.ts'

/** The switch hold's length, from the lifecycle's switch rules (through its index.ts, the module boundary). */
export { SDK_HOLD_S } from '../worker-lifecycle/index.ts'

export const isoOf = (ms: number): string => new Date(ms).toISOString()

/** A wait that ran out (bounded()). */
export class TimedOut extends Error {}

/** `p`, or a TimedOut after `ms` on the runner's clock. */
export function bounded<T>(clock: Clock, p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const h = clock.setTimeout(() => reject(new TimedOut()), ms)
    p.then(
      (v) => {
        clock.clearTimeout(h)
        resolve(v)
      },
      (e) => {
        clock.clearTimeout(h)
        reject(e)
      },
    )
  })
}

const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 }

/** The exit code and signal number a stream's end names (the SDK's error text says "exited with code N" or "signal NAME"). */
export function exitOf(err: unknown): { code: number | null; signal: number | null } {
  const text = err instanceof Error ? err.message : ''
  const code = /exited with code (\d+)/.exec(text)
  const sig = /signal (\w+)/.exec(text)
  return { code: code ? Number(code[1]) : err ? null : 0, signal: sig ? (SIGNALS[sig[1] as string] ?? 0) : null }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const isUuid = (s: string): boolean => UUID.test(s)

/** The entry with a new session id; the one it replaced is kept (the last five) so it is not lost. */
export function withSessionId(entry: WorkerEntryT, id: string | null): WorkerEntryT {
  const old = entry.session_id
  return { ...entry, session_id: id, previous_ids: old ? [...entry.previous_ids, old].slice(-5) : entry.previous_ids }
}

/** The entry with a failure stamped on it. */
export function withError(entry: WorkerEntryT, code: string, detail: string, nowMs: number): WorkerEntryT {
  return { ...entry, error: { code: code as 'start_failed', detail, at: isoOf(nowMs) } }
}

/** What the pane engine left for this thread (a conversation to go on with, a message owed) is taken into the record; null: nothing, or the session runs. */
export function takeHandoffFor(
  rec: Rec,
  port: SdkThreadPort['handoff'],
  save: () => boolean,
): Handoff | null | 'unwritable' {
  // a session that runs keeps its own id: a hand-over that comes late is left alone
  if (rec.state !== 'off' && rec.state !== 'parked' && rec.state !== 'failed') return null
  const h = port?.peek(rec.id) ?? null
  if (h === null) return null
  if (h.sessionId !== null && h.sessionId !== rec.entry.session_id) rec.entry = withSessionId(rec.entry, h.sessionId)
  if (h.owed) rec.owed = true
  if (!save()) return 'unwritable'
  port?.take(rec.id)
  return h
}

/** What the store keeps of a session record. */
export function storedOf(rec: Rec): StoredSdk {
  return {
    entry: rec.entry,
    ...(rec.rewindResult ? { rewindResult: rec.rewindResult } : {}),
    ...(rec.child && rec.reportedMode ? { reportedMode: rec.reportedMode } : {}),
    owed: rec.owed,
    start: rec.child?.start ?? null,
    switchingUntil: rec.switchingUntil,
    ...(rec.holdSince !== null ? { holdSince: rec.holdSince } : {}),
    turn: rec.turn,
    ...(rec.owed && rec.rerunNext ? { rerunNext: true } : {}),
    ...(rec.state === 'failed' && rec.retryable ? { retryable: true } : {}),
  }
}

/** The quiet session that makes room under the live cap: one with no background task running first (parking it ends the task, so it is chosen only when nothing else can be), then one with no /loop or cron job, then the one idle longest (ties by id), or none. */
export function idleVictim(recs: Iterable<Rec>): Rec | undefined {
  return [...recs]
    .filter((r) => r.state === 'idle')
    .sort(
      (a, b) =>
        Number(holdsBackground(a)) - Number(holdsBackground(b)) ||
        Number(a.hasCrons) - Number(b.hasCrons) ||
        Date.parse(a.entry.last_active_at ?? '') - Date.parse(b.entry.last_active_at ?? '') ||
        a.id.localeCompare(b.id),
    )[0]
}

/** The entry of a session that is being started now: its ids and place set, the last failure and stop reason cleared. */
export function startedEntry(
  entry: WorkerEntryT,
  s: { sessionId: string; cwd: string; model: WorkerEntryT['model']; at: string },
): WorkerEntryT {
  return {
    ...entry,
    session_id: s.sessionId,
    cwd: s.cwd,
    model: s.model,
    error: null,
    stopped_why: null,
    parked_at: null,
    started_at: s.at,
    last_active_at: s.at,
  }
}

/** What a message for a thread came to. */
export type NotifyResult =
  | 'delivered' // the session is up: the pointer is in (or owed after the turn that is running)
  | 'started' // the session was started (resumed) for it
  | 'held' // a start is held (the cap, the other owner still ending, no login environment, a registry that cannot be read): the hub's own deadline decides
  | 'not_sdk' // this thread is not an SDK thread: nothing was started
  | 'unavailable' // the session is going down right now
  | 'failed' // the start was refused or failed

/** The lifecycle event for a child that exited, from the stream's end `err`. */
export function exitedEvent(rec: Rec, at: string, pid: number, err: unknown, asked: WorkerAsked | null): WorkerEvent {
  return {
    kind: 'exited',
    at,
    thread: rec.id,
    sessionId: rec.entry.session_id,
    pid,
    ...exitOf(err),
    hostLost: false,
    asked,
    transcriptPath: null,
  }
}
