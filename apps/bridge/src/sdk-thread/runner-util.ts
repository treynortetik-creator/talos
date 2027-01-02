// Small pure helpers of the SDK thread runner (runner.ts), kept apart so that file stays within its size.
import type { WorkerEntryT } from '@talos-app/protocol'
import { BRIDGE_VERSION } from '../version.ts'
import { type Handoff, ranIn } from '../worker-lifecycle/index.ts'
import { backgroundStartedAt, holdsBackground, runningWork, workOf } from './background-tasks.ts'
import type { Clock, SdkThreadPort, StoredSdk } from './port.ts'
import type { Rec } from './rec.ts'
import { publishedEntry } from './warm.ts'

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

/** The entry with a new session id; the one it replaced is kept (the last five) so it is not lost. */
export function withSessionId(entry: WorkerEntryT, id: string | null): WorkerEntryT {
  const old = entry.session_id
  const previous_ids = old ? [...entry.previous_ids, old].slice(-5) : entry.previous_ids
  return { ...entry, session_id: id, previous_ids, limit_reset: null, cut_turn: null } // nothing to go on with in another conversation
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
  if (h.sessionId !== null && h.sessionId !== rec.entry.session_id) {
    const entry = withSessionId({ ...rec.entry, launched: undefined }, h.sessionId)
    rec.entry = h.folder ? ranIn(entry, h.folder) : entry
    rec.folderUnknown = !h.folder
  }
  if (h.owed) rec.owed = true
  if (!save()) return 'unwritable'
  port?.take(rec.id)
  return h
}

/**
 * A fresh start's first step, whole or not at all: the conversation (what the pane engine left too) is set aside in the file, before the
 * start is tried and whatever that comes to. False: it could not be written, and the conversation is kept.
 */
export function setAside(rec: Rec, port: SdkThreadPort['handoff'], save: () => boolean): boolean {
  if (takeHandoffFor(rec, port, save) === 'unwritable') return false
  const entry = rec.entry
  const lost = rec.lostWork
  rec.entry = withSessionId(entry, null)
  rec.lostWork = [] // the old conversation's
  if (save()) return true
  rec.entry = entry
  rec.lostWork = lost
  return false
}

/** The turn that runs, with what it has in the background: a cut tells the next session nothing of that. */
export function turnNow(rec: Rec): Rec['turn'] {
  const work = workOf(rec)
  return rec.turn && work ? { ...rec.turn, work } : rec.turn
}

/** The turn as the file has it: with the approval or the question that waits for the owner now, its own and not a helper's. */
function turnStored(rec: Rec): Rec['turn'] {
  const turn = turnNow(rec)
  const waits = rec.asks
    .pending()
    .map((id) => rec.asks.get(id))
    .find((a) => a && a.kind !== 'elicitation' && a.agentId === undefined)
  if (!turn || !waits) return turn
  return { ...turn, waits: waits.kind ? 'question' : waits.toolName === 'Bash' ? 'ok_command' : 'ok_step' }
}

/** Auto and Ask me both run in the SDK's default mode. Keep the menu choice apart from its own report for job limits. */
function menuMode(rec: Rec): WorkerEntryT['sdk_permission'] {
  if (!rec.q?.setPermissionMode || !rec.permission || rec.permission.changing || rec.ending || rec.agent !== null)
    return
  const mode = rec.reportedMode ?? rec.permission.started
  if (mode === 'bypassPermissions') return 'bypass'
  if (mode === 'acceptEdits') return 'edits'
  if (mode !== 'default') return
  return rec.permission.chosen === 'default' ? 'ask' : (rec.permission.chosen ?? 'inherit')
}

/** What the store keeps of a session record. */
export function storedOf(rec: Rec): StoredSdk {
  const background = rec.lostWork.length > 0 ? rec.lostWork : runningWork(rec)
  return {
    entry: { ...publishedEntry(rec), sdk_permission: menuMode(rec) },
    ...(rec.agent === null ? {} : { agent: rec.agent }),
    ...(rec.warm ? { warm: true as const } : {}),
    ...(rec.mcpSkip ? { mcpSkip: rec.mcpSkip } : {}),
    ...(rec.rewindResult ? { rewindResult: rec.rewindResult } : {}),
    ...(rec.child && !rec.permission?.changing && rec.reportedMode ? { reportedMode: rec.reportedMode } : {}),
    ...(rec.permission?.own ? { ownMode: rec.permission.own } : {}),
    ...(background.length > 0 ? { background } : {}),
    ...(rec.lostWork.length === 0 && background.length ? { backgroundStartedAt: backgroundStartedAt(rec) } : {}),
    ...(rec.q && rec.timers ? { timers: rec.timers } : {}),
    ...(rec.limitUntil !== null ? { limitUntil: rec.limitUntil } : {}),
    ...(rec.workWokeAt !== null ? { workWokeAt: rec.workWokeAt } : {}),
    ...(rec.replyNote ? { replyNote: rec.replyNote } : {}),
    owed: rec.owed,
    start: rec.child?.start ?? null,
    switchingUntil: rec.switchingUntil,
    ...(rec.holdSince !== null ? { holdSince: rec.holdSince } : {}),
    ...(rec.holdSince !== null && rec.owed && rec.messageAt !== null ? { messageAt: rec.messageAt } : {}),
    turn: turnStored(rec),
    ...(rec.movedFrom ? { movedFrom: rec.movedFrom } : {}),
    ...(rec.owed && rec.startCancelled ? { startCancelled: true } : {}),
    ...(rec.owed && rec.rerunNext ? { rerunNext: true, ...(rec.rerunOf ? { rerunOf: rec.rerunOf } : {}) } : {}),
    ...(rec.state === 'failed' && rec.retryable ? { retryable: true } : {}),
    ...(rec.state === 'failed' ? { failedIn: BRIDGE_VERSION } : {}),
    ...(rec.folderUnknown ? { folderUnknown: true } : {}),
  }
}

/** The quiet session that makes room under the live cap: one with no background task running first (parking it ends the task; cap-room.ts leaves such a session out until the task's ceiling has passed), then one with no /loop or cron job, then the one idle longest (ties by id), or none. */
export function idleVictim(recs: Iterable<Rec>): Rec | undefined {
  return [...recs].sort(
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

/** Why a start is held, as the audit names it (the host's gate has its own words, host-gate.ts); control-notice.ts says it to the owner. */
export const HOLD = {
  cap: 'cap',
  pane: 'the pane engine still holds this thread',
  login: 'no login environment',
  child: 'an earlier session is still running',
  handoff: 'the session handoff could not be recorded',
  registry: 'the sessions file cannot be read',
  turn: 'its session is in a turn',
} as const

/** Who asked for a session: a message, a control (its action), or nobody: a new bridge starts it for a message that was `owed` already. */
export type NotifyCause = 'message' | 'owed' | 'resume' | 'restart' | 'fresh'

/** What a message for a thread came to. */
export type NotifyResult =
  | 'delivered' // the session is up: the pointer is in (or owed after the turn that is running)
  | 'started' // the session was started (resumed) for it
  | 'held' // a start is held (the cap, the other owner still ending, no login environment, a registry that cannot be read): the hub's own deadline decides
  | 'not_sdk' // this thread is not an SDK thread: nothing was started
  | 'unavailable' // the session is going down right now
  | 'failed' // the start was refused or failed
  | 'kept' // a fresh start that could not set the old conversation aside: nothing was started

/** A fresh start that is not made, and why. */
export function keptFor(rec: Rec, why: string): NotifyResult {
  rec.holdWhy = why
  return 'kept'
}
