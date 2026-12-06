// BSUP-6: the conversation a pane really runs, kept before a park (workers.ts beginEnd).
import type { WorkerDeps, WorkerRuntime } from './worker-types.ts'

/** The pane's live conversation id, or null when it cannot be told (an error counts as that). */
export async function askLiveSession(
  d: Pick<WorkerDeps, 'liveSessionId'>,
  pid: number,
  env: Record<string, string>,
): Promise<string | null> {
  try {
    return (await d.liveSessionId?.(pid, env)) ?? null
  } catch {
    return null
  }
}

/**
 * The pane's live conversation into the entry before a park: a UUID that is not the entry's own replaces it, the old one goes to
 * previous_ids, and the turn mark is dropped (the transcript check decides again whether the next start resumes). A pane that
 * could not be asked, or answered with no id, or has since gone, leaves the entry as it is. True when the entry changed.
 */
export function keepLiveSession(
  w: WorkerRuntime,
  pid: number,
  live: string | null,
  audit: (event: string, fields?: Record<string, string>) => void,
): boolean {
  if (live === null || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(live)) return false
  if (w.entry.pane_pid !== pid || live === w.entry.session_id) return false
  const old = w.entry.session_id
  audit('worker_session_followed', { thread: w.id, from: old ?? '', to: live })
  w.entry = {
    ...w.entry,
    session_id: live,
    turn_session: undefined,
    previous_ids: old ? [old, ...w.entry.previous_ids.filter((x) => x !== live)].slice(0, 5) : w.entry.previous_ids,
  }
  return true
}
