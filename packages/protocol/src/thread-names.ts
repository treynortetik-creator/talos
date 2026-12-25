// One thread, one name. Two rows with the same name look like a bug in the sidebar and make "General 2" in a quick-compose list, so
// a rename or a new thread may not take a name another thread already has (archived ones included). Names are compared trimmed,
// case-insensitive and after Unicode NFKC, so "Work", " work " and a full-width "Ｗｏｒｋ" are one name.
// A config that ALREADY holds duplicates still loads: this is a patch-time rule (like threadPatchIssue), never part of the schema.

import { clipUnits } from './untrusted.ts'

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

/** What an empty thread is called until its first message names it. */
export const NEW_THREAD_NAME = 'New thread'
/** The longest name a thread may have (the `Thread` schema's own limit). */
export const THREAD_NAME_MAX = 40
/**
 * On a thread the app adds in a `config.patch`: its name is the first words of the message about to be sent, not one a person
 * typed, so the Mac may improve it once. Never stored: the schema drops it, and an older Mac just keeps the first words.
 */
export const AUTO_NAME_KEY = 'auto_name'

/** One line of plain text, at most 40 characters, cut between words when it can be. '' when nothing readable is left. */
export function shortThreadName(text: string): string {
  const line = text
    .slice(0, 2000)
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .replace(/(?!\u200d)[\p{Cf}\p{Cs}]/gu, '')
    .trim()
  if (line.length <= THREAD_NAME_MAX) return line
  const cut = clipUnits(line, THREAD_NAME_MAX)
  const space = cut.lastIndexOf(' ')
  const words = line[cut.length] === ' ' || space < 1 ? cut : cut.slice(0, space)
  return words.replace(/[\s,;:.\u2013\u2014-]+$/u, '') || cut
}

/** `name`, or with a number after it ("Denver 2") when another thread has it. Never over 40 characters. */
export function freeThreadName(threads: readonly Named[], name: string, exceptId?: string): string {
  let out = name
  for (let n = 2; threadNameTaken(threads, out, exceptId); n++)
    out = `${clipUnits(name, THREAD_NAME_MAX - String(n).length - 1).trimEnd()} ${n}`
  return out
}
