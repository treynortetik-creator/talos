// Does an undo of one thread's point also reach edits that other threads made in the same folder? A git point is of
// the whole repo and a copy point of the whole folder, so when main's threads, or a parent and its sub-threads, share
// one folder, undoing thread A's turn also puts back thread B's later edits. T3 Code refuses a file restore unless the
// workspace is isolated to the thread (the idea, from t3code CheckpointRestoreSafety.ts; no T3 code is copied here).
// Talos's restore is planned and approved, so it says so on the card instead.
// Conservative: it names who could have written there, never claims which files are whose.

export type FolderSessions = { main: boolean; leads: string[] }

/**
 * The sessions, other than the point's own, that can write in the point's folder: the thread leads whose folder overlaps
 * it, and main's session when the point's thread is a dedicated one (main's threads all share the one main session).
 * `ownDedicated`: the point's thread has a session of its own; otherwise it is answered by main.
 */
export function otherWriters(
  sessions: FolderSessions,
  ownThread: string,
  ownDedicated: boolean,
): { main: boolean; threads: string[] } {
  return {
    main: sessions.main && ownDedicated,
    threads: sessions.leads.filter((l) => l !== ownThread),
  }
}

/** The card's line, or '' for an isolated folder. `names`: thread names by id. */
export function sharedFolderLine(
  others: { main: boolean; threads: string[] },
  names: ReadonlyMap<string, string>,
): string {
  const who = [...others.threads.map((t) => `“${names.get(t) ?? t}”`), ...(others.main ? ['Main'] : [])]
  if (!who.length) return ''
  const list = who.length === 1 ? (who[0] as string) : `${who.slice(0, -1).join(', ')} and ${who.at(-1)}`
  return `This folder is shared with ${list}. Undoing here may also put back edits ${who.length === 1 ? 'that thread' : 'those threads'} made since, and Talos can't tell which files are whose.`
}
