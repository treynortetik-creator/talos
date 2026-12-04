// Reading workers.json when the supervisor starts (the Mac's WorkersFileRead and WorkerAdopt). Only a file that is confirmed missing
// begins an empty list. One that is there and cannot be read (no permission, torn, a newer version) is not guessed at: the manager
// keeps what the file says, writes nothing over it and starts and stops nothing, tells the owner once, and reads it again each beat
// (frozen, in workers.ts). A thread the Mac set aside under `unreadable_threads` (workers-unreadable.ts) is carried on exactly as read
// and never started here; an entry there that a newer build can read is the Mac's to put back, not this version's.
import { readFileSync } from 'node:fs'
import { parseWorkersFile, WORKERS_UNREADABLE_KEY, type WorkersFileT } from '@talos-app/protocol'
import { workersJsonPath } from '../worker/files.ts'
import type { WorkerDeps } from './worker-types.ts'

export type Registry =
  | {
      ok: true
      /** None: the file is confirmed missing. */
      prev: WorkersFileT | null
      /** The file's own thread entries as written (this supervisor's own fields are in them, not in `prev`). */
      rawThreads: Record<string, Record<string, unknown>>
      /** `unreadable_threads` as read, key by key in the file's order (each value the entry's JSON text); none when absent. */
      aside: Record<string, unknown>
    }
  | { ok: false; empty?: true }

/** No file: an empty list. A zero-byte file reads as this too (the shared contract, workers-unreadable.ts), with the guard in adopt(). */
export const MISSING: Registry = { ok: true, prev: null, rawThreads: {}, aside: {} }

/** The file now: missing (ENOENT, and only that), read, or not readable. */
export function readRegistry(home: string): Registry {
  let text: string
  try {
    text = readFileSync(workersJsonPath(home), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return MISSING
    return { ok: false } // no permission, a folder, anything else: it is there, and what it says is not known
  }
  if (text.length === 0) return { ok: false, empty: true } // nothing to lose: missing, once adopt() is sure it is not a save in progress
  const prev = parseWorkersFile(text)
  if (!prev) return { ok: false } // torn, or a shape this version does not know
  let rawThreads: Record<string, Record<string, unknown>> = {}
  let aside: unknown
  try {
    const raw = JSON.parse(text) as { threads?: typeof rawThreads }
    rawThreads = raw.threads ?? {}
    aside = (raw as Record<string, unknown>)[WORKERS_UNREADABLE_KEY]
  } catch {
    rawThreads = {}
  }
  // not an object: the file is refused as a whole, as the Mac's writer does (WORKERS_FILE_REFUSED_WHEN)
  if (aside !== undefined && (typeof aside !== 'object' || aside === null || Array.isArray(aside))) return { ok: false }
  return { ok: true, prev, rawThreads, aside: (aside as Record<string, unknown> | undefined) ?? {} }
}

/** A thread whose saved session a Mac set aside unread: not started, not touched, said in the audit. */
export function refuseSetAside(d: WorkerDeps, threadId: string): void {
  d.audit('worker_start_refused', { thread: threadId, why: 'its saved session is set aside as unreadable' })
}
