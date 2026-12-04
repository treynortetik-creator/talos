// One session per folder: another worker there would edit the same files; except the agent folder (Main's own: sessions there do
// not touch git, OPTION-C 7.2), as on the Mac. Used by a start (workers.ts) and by the look at a pane (worker-repair.ts).
import { folderKey } from '../supervisor/worker-policy.ts'
import { inOneFamily } from './worker-launch.ts'
import type { WorkerDeps, WorkerRuntime, WorkerThread } from './worker-types.ts'

/** The thread whose live session already holds this thread's folder, or undefined. */
export function folderHeldBy(
  m: { d: WorkerDeps; workers: Map<string, WorkerRuntime>; known: WorkerThread[] },
  t: WorkerThread,
  w: WorkerRuntime,
): string | undefined {
  const agentDir = m.d.agentDir?.() ?? null
  if (agentDir !== null && folderKey(t.cwd) === folderKey(agentDir)) return undefined
  return [...m.workers.values()].find(
    (o) =>
      o.id !== w.id &&
      folderKey(o.entry.cwd) === folderKey(t.cwd) &&
      ['starting', 'live', 'busy', 'parking', 'stopping'].includes(o.entry.state) &&
      !inOneFamily(t, m.known, o.id), // a parent and its folder-sharing sub-threads are one family
  )?.id
}

/**
 * A thread refused `folder_claimed` is looked at again against the folder it wants now (its thread's, as a start asks), with the same
 * holder and family rules as a start. While that folder is held it stays failed; once it is free (the holder parked, or the owner
 * moved the thread to another folder) it is parked again with its error cleared, which is what lets a message start it. Returns the
 * threads moved. `skip`: threads whose old session is still being looked for.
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
    if (!t || folderHeldBy(m, t, w)) continue
    if (!move(w, 'parked')) continue
    w.entry = { ...w.entry, error: null, parked_at: at }
    freed.push(w.id)
  }
  return freed
}
