// A pointer read back from workers.json, or owed by a wake that came while the session was on its way down, for a worker with no pane:
// started once while it is still wanted (owed-pointer.ts holds the pointer itself; workers.ts is the manager this works on).
import { NOTHING_OWED } from './owed-pointer.ts'
import type { WorkerDeps, WorkerRuntime, WorkerThread } from './worker-types.ts'

type StartNow = (threadId: string, opts: { fresh?: boolean; forPointer?: boolean }) => Promise<void>

/**
 * A pointer read back from workers.json for a worker with no pane: asleep, it is started (once) if the message is still wanted;
 * failed, or past its deadline, it is dropped. A worker with a pane is settled by typePointer, which has the screen.
 */
export async function reviveOwed(
  m: { d: WorkerDeps; workers: Map<string, WorkerRuntime>; known: WorkerThread[]; dirty: boolean; startNow: StartNow },
  pending: (id: string) => boolean,
): Promise<void> {
  const nowMs = m.d.wallMs()
  for (const w of m.workers.values()) {
    // any owed pointer on a worker with no pane: read back from workers.json, or owed by a wake that came while the session
    // was on its way down, or whose start was held (no login environment yet): it is started once, while still wanted
    if (!w.owed.pending || pending(w.id) || m.d.sdkThreadIds?.().has(w.id)) continue // an sdk thread's is handed over (switch.ts)
    const s = w.entry.state
    if (s === 'starting' || s === 'live' || s === 'busy' || s === 'parking' || s === 'stopping') continue
    if (s === 'failed' || nowMs > (w.owed.until ?? 0) || !m.known.some((t) => t.id === w.id)) {
      w.owed = NOTHING_OWED
      // a start held for a slot only to type this pointer has nothing to do any more; one someone asked for still waits
      if (w.held?.forPointer) w.held = null
      m.dirty = true
      continue
    }
    if ((s === 'off' || s === 'parked') && !w.owed.revived) {
      await m.startNow(w.id, { forPointer: true })
      // only a start that happened counts: a held one is asked again next tick, until the deadline
      if (w.entry.state === 'starting') w.owed = { ...w.owed, revived: true }
    }
  }
}
