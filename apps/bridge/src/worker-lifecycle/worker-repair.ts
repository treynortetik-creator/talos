// A look at one thread's pane when the supervisor's own record says nothing runs there (parked or failed) but a pane may still be
// the thread's real session: the record lost track of it (a start that failed after the owner answered the trust question at the
// pane, an adoption that read a pane as gone for a moment). The hub accepts a session's hello only against a recorded pane pid, so
// until the record is true the session can say hello for ever and never be typed into. The look reads the real pane pid, checks that
// it is THIS thread's launch, and writes it down; nothing is started, nothing is stopped.
//
// The checks, all of which must hold (adoption checks the recorded pid and the pane; this has no recorded pid, so the launch's own
// nonce stands in for it):
//   - the entry is parked or failed, the thread is a dedicated thread, and the owner never stopped it (`stopped_why` owner);
//   - the tmux session is the thread's (`t-<id>`, as the host names it) and its pane is running (probe: dead, gone or unreadable
//     is not repaired);
//   - the pane's pid leads its own process group and a process in that group holds the nonce the supervisor wrote for the last
//     launch of this thread (workers/<id>/nonce): a pane of another name, another launch or another program fails here;
//   - the pid the host attaches to is the one probed.
// Where a step cannot be done (no nonce file, no way to read a process) the pane is left alone and the audit line says which step.
import type { PtyExit, WorkerEntryT } from '@talos-app/protocol'
import { activeNow, monoOf, seedLastActive } from './worker-idle.ts'
import * as status from './worker-status.ts'
import type { WorkerDeps, WorkerHost, WorkerRuntime, WorkerThread } from './worker-types.ts'
import { readNonce } from './workers-file.ts'

/** What the look needs of the manager (its own members, so workers.ts stays small). */
export type RepairPort = {
  d: WorkerDeps
  /** Not frozen and not still being looked for by adoption. */
  usable(id: string): boolean
  thread(id: string): WorkerThread | undefined
  move(w: WorkerRuntime, to: 'starting' | 'live'): boolean
  /** What follows the pane's exit once it is ours (the manager's own onExit). */
  follow(w: WorkerRuntime, pid: number): (exit: PtyExit) => void
  /** The thread whose live session already holds this thread's folder (one session per folder), or undefined. */
  folderHeldBy(w: WorkerRuntime): string | undefined
  /** The entry changed: write workers.json at once (the hub matches the hello against pane_pid). */
  changed(): void
}

export type LookWhy = 'adopt' | 'wake' | 'start' | 'nudge'

/** True when the entry was repaired (live, with the pane's real pid). */
export async function lookAtPane(r: RepairPort, w: WorkerRuntime | undefined, why: LookWhy): Promise<boolean> {
  const { d } = r
  const was = w?.entry
  if (!w || !was || (was.state !== 'parked' && was.state !== 'failed')) return false
  if (!r.usable(w.id) || !r.thread(w.id)) return false
  if (was.stopped_why === 'owner' || w.stoppedAtMs !== null) return false // an owner's stop stays a stop
  if (!d.paneProof) return false // no way to tell whose pane it is: never taken, and the host is not even asked
  const refuse = (because: string) => {
    d.audit('worker_pane_repair_refused', { thread: w.id, why: because, look: why })
    return false
  }
  const host = w.host ?? d.hostFor(w.id)
  const p = await host.probe()
  if (p.kind !== 'running') return false // nothing runs there (or tmux did not say): a start, as before
  if (was.tmux !== `t-${w.id}`) return refuse('the recorded tmux session is not this thread’s')
  const nonce = readNonce(d.home, w.id)
  if (!nonce) return refuse('no nonce is recorded for this thread’s last launch')
  if (!d.paneProof(p.pid, nonce)) return refuse('the pane is not this thread’s launch')
  const holder = r.folderHeldBy(w)
  if (holder) return refuse(`the session of ${holder} works in this folder`)
  if ((await host.attachIfRunning(was.tmux)) !== p.pid) {
    host.detach()
    return refuse('the pane changed while it was checked')
  }
  // parked or failed -> starting -> live: the moves the state machine has; the entry says what is true
  if (!r.move(w, 'starting') || !r.move(w, 'live')) {
    host.detach()
    return false
  }
  w.host = host
  w.held = null
  w.parkAt = null
  w.liveRead = null
  w.killed = false
  w.endAs = null
  w.asked = null
  w.nonce = nonce
  w.entry = {
    ...status.withoutStatus(w.entry),
    pane_pid: p.pid,
    parked_at: null,
    error: null,
  }
  await seedAttached(d, w, host, was, r.follow(w, p.pid))
  // a session found like this is the owner's live one, possibly mid-turn: active as of now, never idle from the entry's old clocks
  w.idle = activeNow(w.idle, d.wallMs(), d.now())
  w.turnSeenBusy = false
  d.audit('worker_pane_repaired', { thread: w.id, pid: String(p.pid), from: was.state, look: why })
  r.changed()
  return true
}

/**
 * A pane found running becomes this supervisor's (adoption and the look share these steps): its exit followed, its clocks seeded from
 * the entry it was found with. The idle clock carries on from the file (a restart buys no idle time); the pane's output time as it is
 * now is seen, not a change, so a worker quiet before is not busy for a window after.
 */
export async function seedAttached(
  d: WorkerDeps,
  w: WorkerRuntime,
  host: WorkerHost,
  e: WorkerEntryT,
  onExit: (exit: PtyExit) => void,
): Promise<void> {
  host.onExit(onExit)
  w.startedAt = d.now() // a start still waiting for its ready gets a full ready_s from here
  const seeded = seedLastActive({
    saved: e.last_active_at,
    lastTurn: e.last_turn_at,
    started: e.started_at,
    nowMs: d.wallMs(),
  })
  w.idle = { lastActiveMs: seeded, activeMono: monoOf(seeded, d.wallMs(), d.now()), body: null }
  w.busyWatch = { seen: await host.lastOutputAt(), changedAt: null }
  w.turnSeenBusy = Boolean(e.turn_started_at) // a turn the last supervisor saw begin: quiet now ends it
}
