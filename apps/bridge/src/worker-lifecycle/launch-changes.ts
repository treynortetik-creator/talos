// A running session whose launch settings changed after it started, restarted once the change has stood (worker-launch.ts decides what
// counts; workers.ts is the manager this works on).
import { folderOf, launchCheck, refusedSubCheck, stuck, subFenceProblem, wantedFolder } from './worker-launch.ts'
import type { WorkerSlots } from './worker-slots.ts'
import type { WorkerDeps, WorkerRuntime, WorkerThread } from './worker-types.ts'

export type LaunchChangeHost = {
  d: WorkerDeps
  workers: Map<string, WorkerRuntime>
  known: WorkerThread[]
  dirty: boolean
  slots: WorkerSlots
  subRefusedSince: Map<string, number>
  beginEnd(threadId: string, endAs: 'parked' | 'off', why: string): void
}

/**
 * A running session whose folder, model, effort or MCP list differs from what it was started with, the difference having stood
 * for launch_change_settle_s, is restarted (the Mac's checkLaunchChanges): after its turn, through `stopping` with the capped wait
 * (not the owner's stop limit: a saved setting is not a tap), or at once when it is stuck. A new folder is a fresh conversation.
 */
export function checkLaunchChanges(m: LaunchChangeHost, pending: (id: string) => boolean): void {
  for (const w of m.workers.values()) {
    const t = m.known.find((x) => x.id === w.id)
    const refused = refusedSubCheck(w, t, {
      pending: pending(w.id),
      now: m.d.now(),
      since: m.subRefusedSince,
      fence: (x, r) => subFenceProblem(x, r, m.d.parentFolderProblem),
    })
    if (refused === 'park') {
      m.d.audit('worker_sub_refused', { thread: w.id })
      w.afterPark = null
      m.slots.requestPark(w, 'sub_refused', false)
      m.dirty = true
    }
    if (refused !== 'none') continue
    const fire = launchCheck(w, t, {
      pending: pending(w.id),
      now: m.d.now(),
      real: (c) => (t && c === t.cwd ? folderOf(t, m.d.realFolder) : (m.d.realFolder ?? wantedFolder)(c)),
    })
    if (!fire) continue
    m.d.audit('worker_launch_changed', {
      thread: w.id,
      changed: fire.kind === 'fresh' ? 'cwd' : fire.changed.join(','),
    })
    // the start after the park decides fresh or resume from the folder as it is then (startNow): a change back resumes
    const after = { fresh: false }
    if (stuck(w)) {
      w.afterPark = after
      m.beginEnd(w.id, 'parked', 'config')
    } else {
      m.slots.requestPark(w, 'config', false)
      // only once it is on its way down: a move refused leaves nothing to start after
      if (w.entry.state === 'stopping') w.afterPark = after
    }
    m.dirty = true
  }
}
