// The chats that are Talos's own: Main's conversation and each thread's. Claude Code saves a thread's session beside the owner's own
// chats of the same folder, so the folder can't tell them apart; what Talos wrote down about the sessions it started can.
//
// The files are read as text for anything shaped like a session id, not by their schema: a torn or newer file still gives its ids, and
// an id too many only leaves a chat out. A file that is there and can't be read is an error, never "no sessions": then nothing is
// offered. A session that is in none of them any more (the files keep a thread's last few, the ledger 35 days) is told by what is
// inside it (transcript.ts isTalosRecord): in what the list reads of its ends, and in the whole of it when the owner ticks it.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DESKTOP_SESSION_HANDOFF_FILE } from '@talos-app/protocol'
import { desktopJsonPath } from '../app-managed.ts'
import { mainSessionHome } from '../main-wake.ts'
import { SUPERVISOR_FILES } from '../supervisor/lock.ts'
import { LEDGER_FILE, ledgerDays } from '../usage/token-ledger.ts'
import { sdkWorkersPath, workersJsonPath } from '../worker/files.ts'
import { HANDOFF_FILE, WORKER_EVENTS_FILE } from '../worker-lifecycle/index.ts'

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/** `read`, or `none` when the file or folder is not there. Any other failure is thrown, without the path. */
function there<T>(read: () => T, none: T): T {
  try {
    return read()
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return none
    throw new Error(`could not tell which chats are Talos's own (${code ?? 'unreadable'})`)
  }
}

/** Every session id Talos has on record as its own. Throws when a record is there and can't be read. */
export function ownSessions(talosHome: string, userHome: string): ReadonlySet<string> {
  const workers = join(talosHome, 'workers')
  const files = [
    join(talosHome, SUPERVISOR_FILES.config),
    join(talosHome, DESKTOP_SESSION_HANDOFF_FILE),
    desktopJsonPath(userHome),
    workersJsonPath(talosHome),
    sdkWorkersPath(talosHome),
    join(talosHome, WORKER_EVENTS_FILE),
    join(talosHome, `${WORKER_EVENTS_FILE}.1`),
    join(talosHome, LEDGER_FILE),
    join(mainSessionHome(talosHome), LEDGER_FILE),
    ...there(() => ledgerDays(talosHome), []),
    ...there(() => ledgerDays(mainSessionHome(talosHome)), []),
    ...there(() => readdirSync(workers), []).map((thread) => join(workers, thread, HANDOFF_FILE)),
  ]
  const ids = new Set<string>()
  for (const f of files)
    for (const id of there(() => readFileSync(f, 'utf8'), '').match(ID) ?? []) ids.add(id.toLowerCase())
  return ids
}
