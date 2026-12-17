// One thread, one name. Two rows with the same name look like a bug in the sidebar and make "General 2" in a quick-compose list, so
// a rename or a new thread may not take a name another thread already has (archived ones included). Names are compared trimmed,
// case-insensitive and after Unicode NFKC, so "Work", " work " and a full-width "Ｗｏｒｋ" are one name.
// A config that ALREADY holds duplicates still loads: this is a patch-time rule (like threadPatchIssue), never part of the schema.

/** What the app says when the name field is empty or only spaces. */
export const THREAD_NAME_EMPTY = 'A thread needs a name.'

/** The refusal for a name another thread already has. One sentence, shown inline by the app and returned by the bridge. */
export const threadNameTakenMessage = (name: string): string =>
  `Another thread is already called "${name.trim()}". Pick a different name.`

/** The form two names are compared in. */
export const threadNameKey = (name: string): string => name.normalize('NFKC').trim().toLowerCase()

type Named = { id: string; name: string }

/** Whether `name` is the name of a thread other than `exceptId` (the thread being renamed; none for a new thread). */
export function threadNameTaken(threads: readonly Named[], name: string, exceptId?: string): boolean {
  const key = threadNameKey(name)
  return threads.some((t) => t.id !== exceptId && threadNameKey(t.name) === key)
}

/**
 * Null when `after` may be written, else the refusal. Only a thread that is new, or whose name changed, is judged, so a config
 * that already has a duplicate pair stays editable as long as the patch does not add another collision.
 */
export function newThreadNameIssue(
  before: { threads: readonly Named[] },
  after: { threads: readonly Named[] },
): string | null {
  const was = new Map(before.threads.map((t) => [t.id, t.name]))
  for (const t of after.threads) {
    if (was.get(t.id) === t.name) continue
    if (threadNameTaken(after.threads, t.name, t.id)) return threadNameTakenMessage(t.name)
  }
  return null
}
