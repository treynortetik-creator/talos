// One session per folder: another worker there would edit the same files; except the agent folder (Main's own: sessions there do
// not touch git, OPTION-C 7.2), as on the Mac. Used by a start (workers.ts) and by the look at a pane (worker-repair.ts).
import { folderKey } from '../supervisor/worker-policy.ts'
import { inOneFamily } from './worker-launch.ts'
import type { WorkerDeps, WorkerRuntime, WorkerThread } from './worker-types.ts'

/** The thread that holds this folder. When rechecking a failed claim, an explicit start waiting for a slot also holds it. */
export function folderHeldBy(
  m: { d: WorkerDeps; workers: Map<string, WorkerRuntime>; known: WorkerThread[] },
  t: WorkerThread,
  w: WorkerRuntime,
  includeHeldStarts = false,
): string | undefined {
  const folder = folderKey(t.cwd)
  const agentDir = m.d.agentDir?.() ?? null
  if (agentDir !== null && folder === folderKey(agentDir)) return undefined
  return [...m.workers.values()].find((o) => {
    if (o.id === w.id) return false
    let cwd: string | undefined = o.entry.cwd
    if (!['starting', 'live', 'busy', 'parking', 'stopping'].includes(o.entry.state)) {
      if (!includeHeldStarts || o.entry.state !== 'parked' || o.held?.forPointer !== false) return false
      cwd = m.known.find((thread) => thread.id === o.id)?.cwd
    }
    return cwd !== undefined && folderKey(cwd) === folder && !inOneFamily(t, m.known, o.id)
  })?.id
}

/**
 * A thread refused `folder_claimed` is looked at again against the folder it wants now (its thread's, as a start asks), with the same
 * holder and family rules as a start, also keeping the claim of a parked thread with an explicit start waiting. Once the folder
 * is free, park the failed thread and clear its error so a message can start it. Returns the threads moved.
 * `skip`: threads whose old session is still being looked for.
 */
export function freedClaims(
  m: { d: WorkerDeps; workers: Map<string, WorkerRuntime>; known: WorkerThread[] },
  among: Iterable<WorkerRuntime>,
  skip: (id: string) => boolean,
  move: (w: WorkerRuntime, to: 'parked') => boolean,
): string[] {
  const at = new Date(m.d.wallMs()).toISOString()
  const freed: string[] = []
  for (const w of among) {
    if (w.entry.state !== 'failed' || w.entry.error?.code !== 'folder_claimed' || skip(w.id)) continue
    const t = m.known.find((k) => k.id === w.id)
    if (!t || folderHeldBy(m, t, w, true)) continue
    if (!move(w, 'parked')) continue
    w.entry = { ...w.entry, error: null, parked_at: at }
    freed.push(w.id)
  }
  return freed
}
