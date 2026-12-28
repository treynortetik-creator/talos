// A thread's live state file (`<agentDir>/threads/<id>.state.md`), seeded at each start so the session finds the sections it keeps
// current (kit/hooks/thread-state.py puts it back in front of the session at every boundary). Never overwritten, never written
// through a link; a failure here is reported by the caller and never stops the start.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { LEAD_MARKER } from '../lead/init.ts'
import { realFileOrNull } from '../real-file.ts'
import { openLooked, openResolvedNoFollow } from '../safe-open.ts'
import { foldsCase } from './worker-policy.ts'

/** The folder under the agent folder (or under a lead's shared folder, SHARED_STATE_DIR) a thread's state file is kept in. */
const STATE_DIR = 'threads'
/** Where a sub-thread that shares its lead's folder keeps its state file: inside that folder, which the lead's fence leaves open. */
export const SHARED_STATE_DIR = '.talos-threads'

/** The state file's path for a thread (the id is a validated ThreadId: no separator can be in it). */
export const threadStatePath = (root: string, id: string, dir = STATE_DIR) => join(root, dir, `${id}.state.md`)

/** The lead marker is a few hundred bytes; one over this is not one `lead init` wrote. */
const MARKER_MAX = 4096

/**
 * The lead marker in `folder`: null when there is none (or it is not a regular file: a link, a FIFO, a folder), else the `thread`
 * it names (null when it names none: too big, not UTF-8, not JSON, no top-level string `thread`). Opened with O_NOFOLLOW and
 * O_NONBLOCK, checked with fstat and read from that descriptor only: no swap between a check and a read.
 */
function readMarker(folder: string): { thread: string | null } | null {
  let fd: number
  try {
    fd = openSync(join(folder, LEAD_MARKER), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return null
    if (st.size > MARKER_MAX) return { thread: null }
    const buf = Buffer.alloc(MARKER_MAX + 1)
    const n = readSync(fd, buf, 0, buf.length, 0)
    if (n > MARKER_MAX) return { thread: null }
    const named = (
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n))) as { thread?: unknown } | null
    )?.thread
    return { thread: typeof named === 'string' ? named : null }
  } catch {
    return { thread: null }
  } finally {
    closeSync(fd)
  }
}

/** Where a thread's live state is kept. `board`: another thread's use of a lead folder's BOARD.md (a kit hook too old for `shared`). */
export type StateHome =
  | { kind: 'lead'; file: string }
  | { kind: 'board'; root: string; file: string }
  | { kind: 'shared'; root: string; file: string }
  | { kind: 'agent'; file: string }

/**
 * Where the thread's live state lives, by the folder it runs in and the fence it carries:
 * - `lead`: the thread is the lead (its folder holds a marker that NAMES it, outside the agent folder): its own BOARD.md. A lead's
 *   fence denies Edit under the agent folder, where `threads/<id>.state.md` lives, and a deny beats an allow, so its state is the
 *   BOARD.md it already keeps in its own folder: named in its preamble, put back at every boundary by the state hook, not seeded.
 * - `shared`: any other thread whose settings carry that fence has its state file at `<fence folder>/.talos-threads/<id>.state.md`,
 *   inside the folder the fence leaves open. Never the lead's BOARD.md. `fence` is that folder (state-fence.ts carriedFenceFolder:
 *   the folder of the thread or its repo roots, or its parent's, whose settings deny the agent folder), or null when the thread
 *   carries none; left out (a caller that does not know), the thread's own folder counts when it holds a lead marker.
 * - `agent`: any other thread: `<agent>/threads/<id>.state.md`.
 * A fence folder or a marker at or under the agent folder is no lead's: the folder is resolved (links, `..`, the disk's spelling)
 * and compared with the agent folder's real place, without regard to letter case where the file system folds it (the Mac twin:
 * ThreadStateSeed.leadBoard). A folder or agent folder that cannot be resolved is no lead folder. `sharedOk` false (the kit's
 * thread-state hook is too old to know `.talos-threads`): a thread whose carried fence folder is a lead's (it holds a lead marker)
 * shares that folder's BOARD.md (`board`); in any other folder the state stays in `.talos-threads`, which the old hook cannot inject.
 */
export function stateHome(
  folder: string | null,
  agentDir: string,
  threadId: string,
  sharedOk = true,
  fence?: string | null,
  localOnly = false,
): StateHome {
  const plain: StateHome = { kind: 'agent', file: threadStatePath(agentDir, threadId) }
  if (folder === null) return plain
  // An agent limited to this folder runs no state hook and cannot edit a file in a parent folder.
  if (localOnly) return { kind: 'shared', root: folder, file: threadStatePath(folder, threadId, SHARED_STATE_DIR) }
  const marker = readMarker(folder)
  const here = realFileOrNull(folder)
  const agent = realFileOrNull(agentDir)
  if (here === null || agent === null) return plain
  const fold = foldsCase(here) || foldsCase(agent)
  const norm = (p: string) => (fold ? p.normalize('NFC').toLowerCase() : p).replace(/\/+$/, '')
  const a = norm(agent)
  const inAgent = (p: string) => norm(p) === a || norm(p).startsWith(`${a}/`)
  if (inAgent(here)) return plain
  if (marker !== null && marker.thread === threadId) return { kind: 'lead', file: join(folder, 'BOARD.md') }
  const root = fence === undefined ? (marker !== null ? folder : null) : fence
  if (root === null) return plain
  const rootReal = realFileOrNull(root)
  if (rootReal === null || inAgent(rootReal)) return plain
  // a kit hook too old to know .talos-threads takes only a BOARD.md: a lead's folder lends its own; any other folder keeps .talos-threads
  // (the old hook cannot inject it, and the audit says so)
  if (!sharedOk && readMarker(root) !== null) return { kind: 'board', root, file: join(root, 'BOARD.md') }
  return { kind: 'shared', root, file: threadStatePath(root, threadId, SHARED_STATE_DIR) }
}

/** A lead's own continuity file (its BOARD.md), or null for any other thread. */
export const leadBoardPath = (folder: string | null, agentDir: string, threadId: string): string | null => {
  const h = stateHome(folder, agentDir, threadId)
  return h.kind === 'lead' ? h.file : null
}

/** The file the state hook injects in place of `<agent>/threads/<id>.state.md` (a lead's BOARD.md, a shared folder's own), or undefined. */
export const hookStateFile = (
  folder: string | null,
  agentDir: string,
  threadId: string,
  sharedOk = true,
  fence?: string | null,
): string | undefined => {
  const h = stateHome(folder, agentDir, threadId, sharedOk, fence)
  return h.kind === 'agent' ? undefined : h.file
}

/** Whether `folder` is a lead's: it holds a lead marker (a regular file, read as `readMarker` reads it). */
export const isLeadFolder = (folder: string): boolean => readMarker(folder) !== null

/**
 * The folder and the file under it (`rel`) a thread's state-file allow rules are made for, or null for a lead (its BOARD.md is in
 * its own folder and needs none) and for an id that is not a thread id. A thread that borrows a lead folder's BOARD.md (`board`) gets
 * the exact file allowed too: it is outside the thread's own folder.
 */
export function stateRuleSpot(
  folder: string | null,
  agentDir: string,
  threadId: string,
  sharedOk = true,
  fence?: string | null,
): { root: string; rel: string } | null {
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(threadId)) return null
  const h = stateHome(folder, agentDir, threadId, sharedOk, fence)
  if (h.kind === 'lead') return null
  if (h.kind === 'board') return { root: h.root, rel: 'BOARD.md' }
  return h.kind === 'shared'
    ? { root: h.root, rel: `${SHARED_STATE_DIR}/${threadId}.state.md` }
    : { root: agentDir, rel: `${STATE_DIR}/${threadId}.state.md` }
}

/** The seed text: `name` is the thread's display name (its id when it has none), flattened to one short line. */
export function threadStateTemplate(id: string, name: string | null | undefined, notes = ''): string {
  // eslint-free: strip control characters (a name is config text and lands in a heading)
  const label =
    [...(name ?? '')]
      .map((c) => ((c.codePointAt(0) as number) < 0x20 || c === '\x7f' ? ' ' : c))
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || id
  return `# ${label} live state (thread ${id})
READ FIRST after any restart or compaction. Rule: update THIS file the same turn anything here changes (an owner ask, a
decision, a landing, a hold). Keep it under 8,000 characters; history goes in the thread or a log, not here.

${notes}## Owner asks open (newest first, dated)
## Waiting on the owner
## In flight
## CI (optional: leave empty if this thread does no builds)
## Rules learned
`
}

/** Carry the thread's earlier notes into its own folder only on the first start there. */
function previousState(root: string, id: string): Buffer | null {
  const agent = realFileOrNull(root)
  if (!agent) return null
  const path = threadStatePath(agent, id)
  if (!lstatSync(join(agent, STATE_DIR), { throwIfNoEntry: false })?.isDirectory()) return null
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null
  const { fd, oneName } = openLooked(path, () => openResolvedNoFollow(path, constants.O_NONBLOCK))
  try {
    return oneName ? readFileSync(fd) : null
  } finally {
    closeSync(fd)
  }
}

/**
 * Makes the file when it is missing: `threads/` (`sub`: `.talos-threads` in a lead's shared folder, where `agentDir` is that folder) 0700 if absent (refused when it is a link or not a folder), the file opened with
 * O_CREAT|O_EXCL|O_NOFOLLOW (never overwrites, never follows a link), 0600. `dry` checks the same and writes nothing.
 * Returns what happened, or why not.
 */
export function seedThreadState(
  agentDir: string,
  id: string,
  name: string | null | undefined,
  dry = false,
  sub = STATE_DIR,
  notes = '',
  previousRoot?: string,
): { ok: 'created' | 'exists' } | { problem: string } {
  const dir = join(agentDir, sub)
  const file = threadStatePath(agentDir, id, sub)
  try {
    let st: ReturnType<typeof lstatSync> | null = null
    try {
      st = lstatSync(dir)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    if (st && (st.isSymbolicLink() || !st.isDirectory())) return { problem: `${dir} is not a plain folder` }
    let fst: ReturnType<typeof lstatSync> | null = null
    try {
      fst = lstatSync(file)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    if (fst) {
      if (fst.isSymbolicLink()) return { problem: `${file} is a link` }
      // a folder (or anything else) there is not a state file: the session's rules deny what is under it, and it would not be read
      if (!fst.isFile()) return { problem: `${file} is not a regular file` }
      return { ok: 'exists' }
    }
    if (dry) return { ok: 'created' }
    const previous = previousRoot && sub === SHARED_STATE_DIR ? previousState(previousRoot, id) : null
    if (!st) mkdirSync(dir, { mode: 0o700 })
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      // threads/ could have been swapped for a link between the check above and the open: the file must really be in the agent
      // folder's own threads/, else what was made is removed
      let fine = fstatSync(fd).isFile()
      try {
        fine = fine && !lstatSync(dir).isSymbolicLink() && realpathSync(dir) === join(realpathSync(agentDir), sub)
      } catch {
        fine = false
      }
      if (!fine) {
        try {
          unlinkSync(file)
        } catch {}
        return { problem: `${dir} is not the folder's own ${sub} folder` }
      }
      writeFileSync(fd, previous ?? threadStateTemplate(id, name, notes))
    } finally {
      closeSync(fd)
    }
    return { ok: 'created' }
  } catch (e) {
    // EEXIST: another start made it first (or a link appeared): nothing is overwritten
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return { ok: 'exists' }
    return { problem: `${file} could not be made: ${(e as Error).message}` }
  }
}
