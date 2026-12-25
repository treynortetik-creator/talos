// An SDK thread's own `/` list on its way to the bridge. The runner (the supervisor's process) writes the list one thread's session has,
// one small file per thread; the bridge reads it on its poll. A file is only ever read through readSmallFile (no link, no pipe, capped),
// parsed with the protocol's own SessionInventory, and dropped whole when it does not fit: the app never sees a half list.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { SessionInventory, type SessionInventoryT, ThreadId } from '@talos-app/protocol'
import { fileStamp, writeJsonAtomic } from '../fsutil.ts'
import { readSmallFile } from '../small-file.ts'
import { sdkLiveSessionId, sdkWorkersPath } from '../worker/files.ts'
import { commandsOfMessage, inventoryFromSdkCommands } from './command-inventory.ts'
import type { Clock, SdkMessage, SdkQuery } from './port.ts'
import { bounded } from './runner-util.ts'
import { askSupportedModels } from './supported-models.ts'

export const THREAD_INVENTORY_DIR = 'run/sdk-thread-inventory'
/** The most the bridge reads of one thread's file (the runner writes far less: 400 rows of short text). */
export const THREAD_INVENTORY_MAX_BYTES = 256 * 1024

const fileOf = (home: string, threadId: string): string | undefined =>
  ThreadId.safeParse(threadId).success ? join(home, THREAD_INVENTORY_DIR, `${threadId}.json`) : undefined

/**
 * Runner side: the list thread `threadId`'s session has now, stamped with that session's id. A name that is no thread id writes nothing.
 * The bridge serves the file only while the runner still holds that very session for the thread, so a list left behind by a deleted thread
 * is never served to a new thread that reuses the id.
 */
export function writeThreadInventory(
  home: string,
  threadId: string,
  inventory: SessionInventoryT,
  sessionId: string,
): void {
  const file = fileOf(home, threadId)
  if (!file) return
  mkdirSync(join(home, THREAD_INVENTORY_DIR), { recursive: true, mode: 0o700 })
  writeJsonAtomic(file, { thread_id: threadId, session_id: sessionId, inventory }, 0o600)
}

/** What `readThreadInventory` answers from: the same text, the same answer. */
export const threadInventoryStamp = (home: string, threadId: string): string =>
  `${fileStamp(sdkWorkersPath(home))} ${fileStamp(fileOf(home, threadId) ?? '')}`

/** Bridge side: the list of one thread, or nothing (no file, a link, past the cap, another thread's or another session's stamp, or one that does not fit the type). */
export function readThreadInventory(home: string, threadId: string): SessionInventoryT | undefined {
  const path = fileOf(home, threadId)
  const live = sdkLiveSessionId(home, threadId)
  if (!path || !live) return undefined
  const file = readSmallFile(path, THREAD_INVENTORY_MAX_BYTES)
  if (file.kind !== 'data') return undefined
  let got: { thread_id?: unknown; session_id?: unknown; inventory?: unknown } | undefined
  try {
    got = JSON.parse(file.text)
  } catch {
    return undefined
  }
  if (got?.thread_id !== threadId || got.session_id !== live) return undefined
  const parsed = SessionInventory.safeParse(got.inventory)
  return parsed.success ? parsed.data : undefined
}

/** How long the runner waits for the session's own `supportedCommands()` before it takes the names the init message gave. */
const COMMANDS_ASK_MS = 10_000

/**
 * Called with every message of a thread's query. At the session's start (`init`) and at each `commands_changed` push it writes the list
 * the session has: the SDK's own (`supportedCommands()`, or the push's whole list), skills and custom commands in it, and the models its
 * Claude Code supports. The thread's own
 * messages only (a subagent's are not the thread's list). Never throws and never holds the turn: a list that cannot be made or written
 * leaves the app on the fixed one.
 */
export function shareCommandsOf(
  home: string,
  clock: Clock,
  threadId: string,
  m: SdkMessage,
  q: Pick<SdkQuery, 'supportedCommands' | 'supportedModels'> | null,
  heldSessionId: string,
): void {
  if (m.type !== 'system' || (m.subtype !== 'init' && m.subtype !== 'commands_changed')) return
  if (m.parent_tool_use_id != null || !q) return
  const within = <T>(p: Promise<T>) => bounded(clock, p, COMMANDS_ASK_MS)
  Promise.all([commandsOfMessage(q, m, within), askSupportedModels(q, within)])
    .then(([cmds, supported]) =>
      writeThreadInventory(
        home,
        threadId,
        inventoryFromSdkCommands(cmds, new Date(clock.now()).toISOString(), supported),
        typeof m.session_id === 'string' && m.session_id !== '' ? m.session_id : heldSessionId, // the id the runner will hold after this message
      ),
    )
    .catch(() => {})
}
