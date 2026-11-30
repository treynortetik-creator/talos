// The one place a thread session's state is written. Every move is one WORKER_TRANSITIONS allows (a restart goes THROUGH park, a
// crash of a live session parks it at once); anything else is a bug here: it is audited as `worker_bug` and refused, never thrown
// into a running supervisor. A session's state is also set when its entry is first made (`off`) or read back from the last
// supervisor's workers.json (adoption): enterAt, which refuses a state the table does not know (the file's schema has already said
// so; this is the second look) but does not judge whether the state is plausible: a schema-valid file that says `starting` is adopted
// as it says, and probed, as before. No other file assigns `entry.state` (test/worker-lifecycle/transitions.test.ts scans).
import { WORKER_TRANSITIONS, type WorkerEntryT, type WorkerStateT } from '@talos-app/protocol'

export const legalMove = (from: WorkerStateT, to: WorkerStateT): boolean => WORKER_TRANSITIONS[from].includes(to)

/** A session's entry at the state it starts in or was adopted at (not a move). */
export function enterAt(state: WorkerStateT, rest: Omit<WorkerEntryT, 'state'>): WorkerEntryT {
  if (!Object.hasOwn(WORKER_TRANSITIONS, state)) throw new Error(`not a session state: ${String(state)}`)
  return { ...rest, state }
}

/** Moves a session to `to` when that is a legal move (or it is there already); false, with a `worker_bug` audit, when it is not. */
export function moveTo(
  w: { id: string; entry: WorkerEntryT },
  to: WorkerStateT,
  audit: (event: string, fields?: Record<string, string>) => void,
): boolean {
  if (w.entry.state === to) return true
  if (!legalMove(w.entry.state, to)) {
    audit('worker_bug', { thread: w.id, from: w.entry.state, to })
    return false
  }
  w.entry = { ...w.entry, state: to }
  return true
}
