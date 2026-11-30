// The events a session gives off (interface.ts WorkerEvent), built from the runtime where they happen (workers.ts). Pure but for the
// port's transcript lookup, which never throws into the engine.
import type { PtyExit } from '@talos-app/protocol'
import type { WorkerAsked, WorkerEvent } from './interface.ts'
import type { WorkerDeps, WorkerRuntime } from './worker-types.ts'

type Told = Exclude<WorkerEvent, { kind: 'dropped' }>

/** What a park or stop that the engine itself chose (the cap, the idle limit, a changed launch) is told as. */
export function askedOf(endAs: 'parked' | 'off', why: string): WorkerAsked {
  if (endAs === 'off') return 'stop'
  if (why === 'idle' || why === 'cap') return why
  if (why === 'restart' || why === 'fresh' || why === 'config') return 'restart'
  return 'owner'
}

/** The same for a session whose end the last supervisor began (adopted): from the reason it recorded. */
function askedOfEntry(w: WorkerRuntime): WorkerAsked {
  const why = w.entry.stopped_why
  if (w.endAs === 'off') return 'stop'
  return why === 'idle' || why === 'cap' ? why : why === 'restart' ? 'restart' : 'owner'
}

/** The session's transcript, when the port can find one (never an error: the event goes without it). */
function transcriptOf(d: Pick<WorkerDeps, 'transcriptPath'>, w: WorkerRuntime): string | null {
  const id = w.entry.session_id
  if (!d.transcriptPath || !id || !w.baseEnv) return null
  try {
    return d.transcriptPath(w.entry.cwd, id, w.baseEnv)
  } catch {
    return null
  }
}

/** The pane's process ended. `asked`: what had asked for it, null when nobody had (it ended on its own). */
export function exitedEvent(
  d: Pick<WorkerDeps, 'transcriptPath'>,
  w: WorkerRuntime,
  o: { at: string; pid: number; exit: PtyExit; wasEnding: boolean },
): Told {
  return {
    kind: 'exited',
    at: o.at,
    thread: w.id,
    sessionId: w.entry.session_id,
    pid: o.pid,
    code: o.exit.code,
    signal: o.exit.signal,
    hostLost: o.exit.hostLost,
    asked: o.wasEnding ? (w.asked ?? askedOfEntry(w)) : null,
    transcriptPath: transcriptOf(d, w),
  }
}

/** A running session went idle at its prompt after a turn (`at` is last_turn_at). */
export function turnEndedEvent(d: Pick<WorkerDeps, 'transcriptPath'>, w: WorkerRuntime, at: string): Told {
  return { kind: 'turn_ended', at, thread: w.id, sessionId: w.entry.session_id, transcriptPath: transcriptOf(d, w) }
}
