// The events a session gives off (interface.ts WorkerEvent), built from the runtime where they happen (workers.ts). Pure but for the
// port's transcript lookup, which never throws into the engine.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
function transcriptOf(
  d: Pick<WorkerDeps, 'transcriptPath'>,
  w: WorkerRuntime,
  id = w.entry.session_id,
  env = w.baseEnv,
): string | null {
  if (!d.transcriptPath || !id || !env) return null
  try {
    return d.transcriptPath(w.entry.cwd, id, env)
  } catch {
    return null
  }
}

/** The `.jsonl` files below a folder. None when it is not there. */
function jsonlBelow(dir: string): string[] {
  try {
    const files = readdirSync(dir, { recursive: true }) as string[]
    return files.filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f))
  } catch {
    return []
  }
}

/** The conversation the claude with this pid has open now, from the file Claude Code keeps for each running session; null: not known. */
function liveIdOf(claudeDir: string, pid: number): string | null {
  try {
    const o = JSON.parse(readFileSync(join(claudeDir, 'sessions', `${pid}.json`), 'utf8')) as Record<string, unknown>
    return o.pid === pid && typeof o.sessionId === 'string' && /^[0-9a-f-]{36}$/.test(o.sessionId) ? o.sessionId : null
  } catch {
    return null
  }
}

/**
 * When the session was last written to (epoch ms; null: not known): the conversation its pane has open now, or a helper's (below
 * `<id>/subagents/`). `moved`: a /clear or /resume in the pane made that another one than Talos knows. A session this supervisor found
 * running has no `baseEnv` of its own: the login environment names the same folder.
 */
export function lastWrite(
  d: Pick<WorkerDeps, 'transcriptPath' | 'loginEnv'>,
  w: WorkerRuntime,
): { at: number | null; moved: boolean } {
  const env = w.baseEnv ?? d.loginEnv.current()
  const own = transcriptOf(d, w, w.entry.session_id, env)
  if (!own) return { at: null, moved: false }
  // <claude folder>/projects/<folder>/<id>.jsonl
  const live = liveIdOf(dirname(dirname(dirname(own))), w.entry.pane_pid) ?? w.entry.session_id
  const moved = live !== w.entry.session_id
  const main = moved ? transcriptOf(d, w, live, env) : own
  if (!main) return { at: null, moved }
  const files = [main, ...jsonlBelow(join(main.slice(0, -'.jsonl'.length), 'subagents'))]
  const at = files.flatMap((f) => statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? [])
  return { at: at.length ? Math.max(...at) : null, moved }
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
