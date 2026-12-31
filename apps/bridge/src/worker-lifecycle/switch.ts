// A thread has one runtime owner at a time: the pane engine (this module) or the SDK runner (sdk-thread/). A change of `runtime` in
// config.json is a SWITCH, in this order: the side that has the thread ends its session (after the turn, or at once on the owner's stop),
// its group is proved gone, the session id (and a message still owed) is handed over in a small file, and only then does the other side
// start. Neither side starts while the other still holds the thread; a message that comes meanwhile waits (a held start, as for a full
// cap), never goes to Main.
//
// The hand-over is `<home>/workers/<thread>/session-handoff` (0600, the fenced folder): `{"session_id": <uuid or null>, "owed": bool,
// "folder": <path>}`. Whoever takes it removes it. `owed`: a message was waiting for a pointer on the side that let go; the new side
// delivers it once. `folder`: where the conversation ran, as only there can it be resumed; left out when the side that let go does not
// know it.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { AbsolutePath, type WorkerThread } from '@talos-app/protocol'
import { ensureDir, writeFileAtomic } from '../fsutil.ts'
import { claudeIsReady, draftPresent, stripEscapes } from '../supervisor/screen.ts'
import { workerDir } from '../worker/files.ts'
import { escHintShown } from './cut-turn.ts'
import { NOTHING_OWED, owe } from './owed-pointer.ts'
import { SLOT_STATES } from './worker-cap.ts'
import { lastFolder, ranIn } from './worker-launch.ts'
import { askLiveSession, keepLiveSession } from './worker-live-session.ts'
import type { WorkerDeps, WorkerRuntime } from './worker-types.ts'

export const HANDOFF_FILE = 'session-handoff'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type Handoff = { sessionId: string | null; owed: boolean; folder?: string }

const handoffPath = (home: string, thread: string) => join(workerDir(home, thread), HANDOFF_FILE)

const folderIn = (folder: unknown): { folder?: string } => {
  const r = AbsolutePath.safeParse(folder)
  return r.success ? { folder: r.data } : {}
}

/** Leaves the session id of a thread (with the folder it ran in, and whether a message is owed) for the side that starts next. Nothing is left when there is neither. */
export function giveSession(
  home: string,
  thread: string,
  sessionId: string | null,
  owed = false,
  folder: string | null = null,
): void {
  const id = sessionId !== null && UUID.test(sessionId) ? sessionId : null
  if (id === null && !owed) return
  ensureDir(join(home, 'workers'))
  ensureDir(workerDir(home, thread))
  const left = { session_id: id, owed, ...(id !== null ? folderIn(folder) : {}) }
  writeFileAtomic(handoffPath(home, thread), `${JSON.stringify(left)}\n`, 0o600)
}

/** What is left for this thread, or null (nothing is removed). */
export function peekHandoff(home: string, thread: string): Handoff | null {
  const p = handoffPath(home, thread)
  if (!existsSync(p)) return null
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as { session_id?: unknown; owed?: unknown; folder?: unknown }
    const id = typeof raw.session_id === 'string' && UUID.test(raw.session_id) ? raw.session_id : null
    return { sessionId: id, owed: raw.owed === true, ...(id !== null ? folderIn(raw.folder) : {}) }
  } catch {
    return null
  }
}

/** What is left for this thread, taken: the file is removed. */
export function takeHandoff(home: string, thread: string): Handoff | null {
  const h = peekHandoff(home, thread)
  if (h !== null) rmSync(handoffPath(home, thread), { force: true })
  return h
}

/** A start that waits for the SDK side to end its session: held like a start the cap holds (retryHeld asks again each tick). */
export function holdForSdk(
  w: WorkerRuntime,
  d: { now(): number; audit(event: string, fields?: Record<string, string>): void },
  forPointer: boolean,
  fresh = false,
): void {
  if (!w.held) d.audit('worker_start_held', { thread: w.id, why: 'sdk' })
  w.held = {
    since: w.held?.since ?? d.now(),
    // a fresh start someone asked for stays fresh, and a "fresh" tapped during a switch is kept for the start that follows
    fresh: fresh || w.held?.fresh === true,
    victim: null,
    forPointer: (w.held?.forPointer ?? true) && forPointer,
    sdk: true,
  }
}

/**
 * How long a start held for the SDK side waits for it to let go (seconds). Not the cap hold's 120 s: a turn on the SDK side runs to its end
 * before the switch (runner.switchOut), and a message dropped to Main in that wait would contradict the hand-over's own rule. A hold that
 * is still there after this means the SDK side never let go (a wedged child its own bounds should have ended).
 */
export const SDK_HOLD_S = 30 * 60
const SDK_RETRY_S = 60

/** Unlike a Stop, a switch never cuts a turn when its wait expires. Leave the pane up and try again later. */
export async function readyForSdk(
  w: WorkerRuntime,
  d: WorkerDeps,
  busy: boolean,
  background: () => boolean,
): Promise<boolean> {
  const now = d.now()
  w.sdkWait ??= { since: now }
  const wait = w.sdkWait
  if (now < wait.since) return false
  if (now - wait.since >= SDK_HOLD_S) {
    w.sdkWait = { since: now + SDK_RETRY_S }
    d.audit('worker_handover_deferred', { thread: w.id })
    return false
  }
  const escaped = busy ? null : await w.host?.visibleRowsEscaped?.()
  const rows = escaped?.map(stripEscapes)
  if (
    !escaped ||
    !rows ||
    !claudeIsReady(rows) ||
    draftPresent(escaped) !== false ||
    escHintShown(rows) ||
    background()
  ) {
    delete wait.read
    return false
  }
  // The lookup can take seconds. Stay live and check the pane and jobs again on the beat that uses the answer.
  const pid = w.entry.pane_pid
  const env = w.baseEnv ?? d.loginEnv.current()
  if (d.liveSessionId && pid > 0 && env) {
    if (!wait.read) {
      wait.read = {}
      const read = wait.read
      void askLiveSession(d, pid, env).then((live) => {
        read.live = live
      })
      return false
    }
    if (wait.read.live === undefined) return false
    keepLiveSession(w, pid, wait.read.live, d.audit)
  }
  return true
}

/**
 * Does this pane engine hold the thread now: a session that runs or is on its way in or out, a pid in its entry, or an old session still
 * being looked for? The entry says it: the engine zeroes `pane_pid` and rests the state when the pane has exited. A host's own pid is not
 * asked (a host may keep the old one after its process is gone, and a pane that ended must not hold a thread for ever).
 */
export function paneHolds(w: WorkerRuntime | undefined, pending: boolean): boolean {
  if (!w) return false
  return pending || w.entry.pane_pid > 0 || SLOT_STATES.includes(w.entry.state)
}

/**
 * Does the engine hold this thread for the SDK runner: not before its first look at the last supervisor's panes (`adoptPending` is
 * null: an old pane may still run), and for as long as it has ANY worker for it. The worker is dropped only in the hand-over, after the
 * session id was written, so the SDK side never starts in the gap.
 */
export function holdsThread(
  id: string,
  w: WorkerRuntime | undefined,
  adoptPending: ReadonlyMap<string, unknown> | null,
): boolean {
  return adoptPending === null || w !== undefined || adoptPending.has(id)
}

/** How many panes hold a slot now, as the cap counts them (a session on its way in or out counts). */
export const paneSlots = (workers: Iterable<WorkerRuntime>): number =>
  [...workers].filter((w) => SLOT_STATES.includes(w.entry.state)).length

/**
 * The pane engine's side of a switch to `sdk`: a thread that is the SDK runner's by config and whose pane has ended (resting, no pid, no
 * process) hands its session id over, and a message still owed with it, and leaves the engine's list, so the next switch back starts
 * from the SDK's newer id, not this one. Returns whether anything changed.
 */
export function handOverToSdk(
  home: string,
  workers: Map<string, WorkerRuntime>,
  sdkIds: ReadonlySet<string>,
  pending: (id: string) => boolean,
  audit: (event: string, fields?: Record<string, string>) => void,
): boolean {
  let changed = false
  for (const w of [...workers.values()]) {
    if (!sdkIds.has(w.id) || paneHolds(w, pending(w.id))) continue
    giveSession(home, w.id, w.entry.session_id, w.owed.pending, lastFolder(w.entry))
    workers.delete(w.id)
    audit('worker_handed_to_sdk', { thread: w.id, ...(w.owed.pending ? { owed: 'yes' } : {}) })
    changed = true
  }
  return changed
}

/**
 * The pane engine's side of a switch back to `cli`: a session id the SDK runner left for a thread of this engine's list becomes that
 * thread's own, once the SDK side has let go of the thread and no pane of ours holds it; a message it left owed is owed on the pane
 * (a cold start for it, once).
 */
export function takeFromSdk(o: {
  home: string
  known: readonly WorkerThread[]
  sdkOwns?: ((id: string) => boolean) | undefined
  get(id: string): WorkerRuntime | undefined
  make(t: WorkerThread): WorkerRuntime
  pending(id: string): boolean
  wallMs(): number
  publish(): void
}): void {
  for (const t of o.known) {
    if (o.sdkOwns?.(t.id)) continue
    const h = peekHandoff(o.home, t.id)
    if (h === null) continue
    const w = o.get(t.id) ?? o.make(t)
    if (paneHolds(w, o.pending(t.id))) continue
    const old = w.entry.session_id
    if (h.sessionId !== null)
      w.entry = {
        ...(h.folder ? ranIn(w.entry, h.folder) : w.entry),
        session_id: h.sessionId,
        previous_ids: old && old !== h.sessionId ? [...w.entry.previous_ids, old].slice(-5) : w.entry.previous_ids,
      }
    if (h.owed) w.owed = owe(w.owed.pending ? w.owed : NOTHING_OWED, { cold: true, nowMs: o.wallMs(), wakeAtMs: null })
    o.publish() // Both the session and its owed pointer must survive before the handoff is acknowledged.
    rmSync(handoffPath(o.home, t.id), { force: true })
  }
}
