// A dedicated thread's inbox (docs/OPTION-C.md "Leads and the fence"). The files the owner sends to a thread that has its own
// session are copied from media/ (one flat folder for every thread) into `<inbox root>/<thread>/` (`~/.talos-inbox`, outside
// the Talos home), and the path the session is told is the copy. There is no deny on it and no carve-out: another thread's
// session can read it, which docs/OPTION-C.md says plainly.
//
// Nothing here follows a link. The root and the thread folder are looked at with lstat before anything is read or written,
// and looked at AGAIN (device and inode) right before each write, rename and unlink, so a folder swapped for a link or for
// another folder after the first look is refused. The source is opened by a handle that refuses a link in any component.
// Folders are 0700 and files 0600. A thread's folder is removed when the thread leaves the config, if Talos made it (an
// archived thread keeps its copies; the normal pruning ages them out: 7 days, 1 GiB a thread; un-archiving gets them back):
// each folder it makes holds a marker file, and a folder without one is never removed (the root may be shared).
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { ThreadId } from '@talos-app/protocol'
import { MORE_FILES_META, type Notification } from '../notify.ts'
import { realFileSync } from '../real-file.ts'
import { openResolvedNoFollow } from '../safe-open.ts'

/** A copy older than this is removed, unless a routing row still names it (`FileUse`): a message that waits is kept however old, and so are its files. */
const INBOX_MAX_AGE_MS = 7 * 24 * 3600_000
/** One thread's inbox is cut back to this size, oldest files first. A file an unfinished message names does not go for this: past the size, no new message's files are taken in (`refuseWhenFull`). */
const INBOX_MAX_BYTES = 1024 * 1024 * 1024
type Limits = { maxAgeMs: number; maxBytes: number }
const LIMITS: Limits = { maxAgeMs: INBOX_MAX_AGE_MS, maxBytes: INBOX_MAX_BYTES }
/** The largest file copied (the same limit as a download). */
const MAX_COPY_BYTES = 50 * 1024 * 1024
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/
const FILE_KEY = /^file_path(_\d+)?$/
/** The line `moreFiles` (notify.ts) adds when a message carries more than ten files. */
const MORE_FILES = /\((\d+) more files? beyond file_path_10: [^)]*\)/

/**
 * The file Talos leaves in a thread folder it made itself. Only a folder that holds it (as a plain file) is ever removed
 * with its thread: the root may be a folder the owner shares with other things (`TALOS_INBOX_ROOT`).
 */
export const INBOX_MARKER = '.talos-inbox-folder'
const MARKER_TEXT =
  'Talos made this folder for the files of one thread. It deletes the folder when the thread leaves the config; the files of an archived thread age out as usual.\n'

/**
 * What a routing row still needs a copy for (store.ts `routedFiles`). `needed`: its message is not finished (unread, read but not answered, or
 * on its way to Main), so the copy is never removed. `kept`: it is finished but the row is still there: not removed for age, only for size.
 */
export type FileUse = 'needed' | 'kept'

/** The files a notification names: `file_path`, `file_path_2` ... in its meta. Throws when it has no meta. */
export const namedFiles = (n: Notification): string[] =>
  Object.entries(n.meta)
    .filter(([k, v]) => FILE_KEY.test(k) && typeof v === 'string')
    .map(([, v]) => v)

export class InboxError extends Error {}

/** Test seam: runs right before each re-check, i.e. inside the window between the first look and the act. */
export const inboxSeam: { beforeRecheck?: ((stage: 'write' | 'rename' | 'unlink') => void) | undefined } = {}

export const inboxPath = (root: string, thread: string) => join(root, thread)

type Folder = { path: string; recheck(stage: 'write' | 'rename' | 'unlink'): void }

const identity = (path: string): string => {
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(path)
  } catch {
    throw new InboxError(`${path} is gone`)
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new InboxError(`${path} is a link or not a folder`)
  return `${st.dev}:${st.ino}`
}

/** A new 0600 file. Throws when something is already there (a link included: it is never written through). */
function writeNew(path: string, text: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
}

/** In the root: says the one-time adoption of older folders is done (or was never needed: Talos made the root itself). */
const ADOPTED_FLAG = '.talos-inbox-adopted'

/**
 * Builds before the marker made thread folders without one, so nothing would ever prune or remove them. Once, and only
 * when `root` is the default root (`~/.talos-inbox`, which is Talos's alone), every thread-id-shaped real folder there
 * gets the marker. A root the owner chose with `TALOS_INBOX_ROOT` may be shared, so nothing in it is ever adopted. A flag
 * file in the root makes it once: a folder that appears there later was not made by an old Talos.
 */
export function adoptLegacyInboxes(root: string, defaultRoot: string): void {
  if (resolve(root) !== resolve(defaultRoot)) return
  const flag = join(root, ADOPTED_FLAG)
  let names: string[]
  try {
    const st = lstatSync(root)
    if (st.isSymbolicLink() || !st.isDirectory()) return
    names = readdirSync(root)
  } catch {
    return // no root yet: the bridge will make it, flag included
  }
  if (names.includes(ADOPTED_FLAG)) return
  for (const t of names) {
    if (!ThreadId.safeParse(t).success) continue
    const dir = join(root, t)
    try {
      const st = lstatSync(dir)
      if (st.isSymbolicLink() || !st.isDirectory() || isOurs(dir)) continue
      writeNew(join(dir, INBOX_MARKER), MARKER_TEXT)
    } catch {
      // something else is at the marker's name, or the folder went away: not adopted
    }
  }
  try {
    writeNew(flag, 'Folders made by earlier Talos builds were marked here once.\n')
  } catch {
    // it is tried again next time; marking a marked folder is a no-op
  }
}

/**
 * Leaves the marker in a thread folder this call has just made. A folder that was already there never gets one: Talos
 * did not make it, so Talos will not remove it. If the marker cannot be written the new, empty folder is taken away again.
 */
function markAsOurs(dir: string): void {
  try {
    writeNew(join(dir, INBOX_MARKER), MARKER_TEXT)
  } catch {
    try {
      rmdirSync(dir)
    } catch {
      // something is in it already: leave it
    }
    throw new InboxError(`cannot set up ${dir}`)
  }
}

/** True when anything (a file, a link, a folder) is at `path`. */
function presentAt(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/** True when `dir` holds the marker as a plain file. A link there does not count. */
function isOurs(dir: string): boolean {
  try {
    return lstatSync(join(dir, INBOX_MARKER)).isFile()
  } catch {
    return false
  }
}

/**
 * Whether `file` is a copy in this thread's own inbox folder that a session may look at without a question (owner, 2026-12-29): a plain
 * file with one name, straight in a folder Talos made. A link above the inbox is fine; the inbox, the folder and the file may be none.
 */
export function inOwnInbox(root: string, thread: string, file: string): boolean {
  try {
    const st = lstatSync(file)
    return (
      ThreadId.safeParse(thread).success &&
      dirname(file) === inboxPath(root, thread) &&
      !basename(file).startsWith('.') &&
      isOurs(dirname(file)) &&
      st.isFile() &&
      st.nlink === 1 &&
      realFileSync(file) === join(realFileSync(dirname(root)), basename(root), thread, basename(file))
    )
  } catch {
    return false
  }
}

/**
 * The folder `<root>/<thread>`, made if `create` (both 0700; an existing root looser than that is tightened). The root and the
 * thread folder must be real folders: a link there (made by anything running as this user) would send a copy somewhere else,
 * so it throws. Without `create`, a folder that is not there returns undefined. `recheck` looks at both again.
 */
function openFolder(root: string, thread: string, create: boolean): Folder | undefined {
  if (!ThreadId.safeParse(thread).success) throw new InboxError(`"${thread}" is not a thread id`)
  const dirs = [root, join(root, thread)]
  for (const dir of dirs) {
    let st: ReturnType<typeof lstatSync> | undefined
    try {
      st = lstatSync(dir)
    } catch {
      st = undefined
    }
    if (!st) {
      if (!create) return undefined
      mkdirSync(dir, { mode: 0o700 })
      if (dir !== root) markAsOurs(dir)
      else {
        try {
          writeNew(join(root, ADOPTED_FLAG), 'Talos made this folder: there are no older folders to mark.\n')
        } catch {
          // the copy does not depend on it
        }
      }
    } else if (st.isSymbolicLink() || !st.isDirectory()) throw new InboxError(`${dir} is a link or not a folder`)
    else if (create && (st.mode & 0o077) !== 0) chmodSync(dir, 0o700) // just looked at with lstat: a real folder
  }
  const ids = dirs.map(identity)
  return {
    path: dirs[1] as string,
    recheck(stage) {
      inboxSeam.beforeRecheck?.(stage)
      dirs.forEach((d, i) => {
        if (identity(d) !== ids[i]) throw new InboxError(`${d} changed while it was being used`)
      })
    },
  }
}

/** Copies one downloaded file into the thread's inbox and returns the copy's path. The source must be a regular file inside `mediaDir`. */
export function copyToInbox(o: { root: string; mediaDir: string; thread: string; source: string }): string {
  let real: string
  let mediaReal: string
  try {
    // walked, never another hard link's name: that name is what the copy in the inbox is called (real-file.ts)
    real = realFileSync(o.source)
    mediaReal = realpathSync(o.mediaDir)
  } catch {
    throw new InboxError(`cannot find ${basename(o.source)}`)
  }
  if (!real.startsWith(`${mediaReal}${sep}`)) throw new InboxError(`${basename(o.source)} is not in the media folder`)
  const name = basename(real)
  if (!SAFE_NAME.test(name)) throw new InboxError(`${name} is not a name this folder keeps`)
  const folder = openFolder(o.root, o.thread, true)
  if (!folder) throw new InboxError('no inbox folder')
  const dest = join(folder.path, name)
  // a folder Talos did not make is shared: anything already there (a file, a link) is somebody else's, never replaced
  const shared = !isOurs(folder.path)
  if (shared && presentAt(dest)) throw new InboxError(`${name} is already in a folder Talos did not make`)
  let bytes: Uint8Array
  let fd: number
  try {
    fd = openResolvedNoFollow(real)
  } catch {
    throw new InboxError(`cannot read ${name}`)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new InboxError(`${name} is not a regular file`)
    if (st.size > MAX_COPY_BYTES) throw new InboxError(`${name} is over 50 MB`)
    bytes = new Uint8Array(readFileSync(fd))
  } finally {
    closeSync(fd)
  }
  // written under a temp name, then moved into place: in our own folder a link already at `dest` is replaced, never written
  // through; in a shared folder nothing at `dest` is ever replaced
  const tmp = join(folder.path, `.${Math.random().toString(36).slice(2)}.tmp`)
  folder.recheck('write')
  const out = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    try {
      writeSync(out, bytes)
      fchmodSync(out, 0o600)
    } finally {
      closeSync(out)
    }
    folder.recheck('rename')
    if (shared) {
      // no replace, atomically: link() fails when anything appeared at `dest` since the check above
      linkSync(tmp, dest)
      folder.recheck('unlink')
      unlinkSync(tmp)
    } else renameSync(tmp, dest)
  } catch (e) {
    try {
      folder.recheck('unlink')
      unlinkSync(tmp)
    } catch {
      // the folder is not ours any more, or the file is gone: leave it
    }
    if ((e as NodeJS.ErrnoException).code === 'EEXIST')
      throw new InboxError(`${name} is already in a folder Talos did not make`)
    throw e
  }
  return dest
}

/**
 * The content with the generated overflow line (notify.ts `moreFiles`) rewritten for a thread session. Only a notification whose
 * meta says it has overflow is touched, and only the LAST such line (the generated one is added after the owner's words), so an
 * owner who quotes the line in their own text is never rewritten. A new notification with files always carries the count (`0`
 * when nothing overflowed, so exactly ten files leave the text alone). Only one queued before `more_files` existed has
 * `file_path_10` and no count: it still gets the old treatment.
 */
function leftOutLine(n: Notification): string {
  const counted = n.meta[MORE_FILES_META] !== undefined
  if (counted && n.meta[MORE_FILES_META] === '0') return n.content
  if (!counted && n.meta.file_path_10 === undefined) return n.content
  const all = [...n.content.matchAll(new RegExp(MORE_FILES.source, 'g'))]
  const last = all[all.length - 1]
  if (!last || last.index === undefined) return n.content
  if (counted && last[1] !== n.meta[MORE_FILES_META]) return n.content
  const text = `(${last[1]} more files were left out: a thread session is given ten files at most)`
  return n.content.slice(0, last.index) + text + n.content.slice(last.index + last[0].length)
}

const sizeOf = (path: string): number => {
  try {
    const st = lstatSync(path)
    return st.isFile() ? st.size : 0
  } catch {
    return 0 // not there: it takes no room (a source that is missing is refused by the copy itself)
  }
}

/**
 * Files of unfinished messages are never pruned (`FileUse` 'needed'), so they alone could pass the size limit. They cannot: a message whose
 * files do not fit beside them is refused here, before anything is copied. The caller hands the message to the main session with its files
 * still in media/ (the router's `routeFallback`). Only a folder Talos made has a limit (`pruneInbox`); when what is in use cannot be read,
 * the message is not refused (the prune after the copy is skipped for the same reason).
 */
function refuseWhenFull(
  o: { root: string; thread: string; inUse?: () => ReadonlyMap<string, FileUse> },
  sources: Iterable<string>,
  maxBytes: number,
): void {
  const dir = inboxPath(o.root, o.thread)
  if (!isOurs(dir)) return
  let use: ReadonlyMap<string, FileUse> | undefined
  try {
    use = o.inUse?.()
  } catch {
    return
  }
  const needed = new Set([...(use ?? [])].filter(([p, u]) => u === 'needed' && dirname(p) === dir).map(([p]) => p))
  let total = 0
  for (const p of needed) total += sizeOf(p)
  // a file that is already there for a waiting message is counted once: placing it again changes nothing
  for (const src of new Set([...sources].map(realOrSame)))
    if (!needed.has(join(dir, basename(src)))) total += sizeOf(src)
  if (total > maxBytes) throw new InboxError(`the inbox of ${o.thread} is full of files still waiting to be read`)
}

/** The real path (the copy is named by it), or the path as given when it leads nowhere. */
const realOrSame = (path: string): string => {
  try {
    return realFileSync(path)
  } catch {
    return path
  }
}

/**
 * The same notification with every file path replaced by its copy in the thread's inbox. `file_path`, `file_path_2` ... are
 * read from meta; a line that names more files by their media path is replaced
 * by one that says they were left out. Throws `InboxError` when any file cannot be placed, so the caller can hand the whole
 * message to the main session instead of giving the thread a path it cannot read. Also when the files do not fit beside those of
 * messages still waiting (`refuseWhenFull`).
 */
export function placeFilesInInbox(
  n: Notification,
  o: { root: string; mediaDir: string; thread: string; now: number; inUse?: () => ReadonlyMap<string, FileUse> },
  limits: Limits = LIMITS,
): Notification {
  const keys = Object.keys(n.meta).filter((k) => FILE_KEY.test(k))
  if (!keys.length) return n
  // a message sent again names the copies its first delivery made: this thread's own, still named by one of its routes
  let routed: ReadonlyMap<string, FileUse> | undefined
  try {
    routed = o.inUse?.()
  } catch {
    routed = undefined
  }
  const ownCopy = (src: string): boolean => {
    try {
      return (
        routed?.has(src) === true &&
        dirname(src) === inboxPath(o.root, o.thread) &&
        isOurs(dirname(src)) &&
        lstatSync(src).isFile() &&
        // a link above the inbox is fine (a home on another disk); the inbox, the thread's folder and the file may be none
        realFileSync(src) === join(realFileSync(dirname(o.root)), basename(o.root), o.thread, basename(src))
      )
    } catch {
      return false
    }
  }
  refuseWhenFull(
    o,
    keys.map((k) => n.meta[k] as string).filter((s) => !ownCopy(s)),
    limits.maxBytes,
  )
  const meta = { ...n.meta }
  const done = new Map<string, string>()
  for (const k of keys) {
    const src = n.meta[k] as string
    let copy = done.get(src)
    if (copy === undefined && ownCopy(src)) {
      copy = src
      done.set(src, copy) // still needed: the prune below leaves it
    }
    if (copy === undefined) {
      copy = copyToInbox({ root: o.root, mediaDir: o.mediaDir, thread: o.thread, source: src })
      done.set(src, copy)
    }
    meta[k] = copy
  }
  const content = leftOutLine(n)
  try {
    // these copies have no routing row yet
    const inUse = new Map(o.inUse?.())
    for (const copy of done.values()) inUse.set(copy, 'needed')
    pruneInbox(o.root, o.thread, o.now, limits, inUse)
  } catch {
    // what is in use could not be read: nothing is removed now; the message has its files, and the next pass tries again
  }
  return { content, meta }
}

/** Removes copies past the age limit, then the oldest until the folder is within the size limit, but none still in use (`FileUse`). Plain files only; never follows a link. */
export function pruneInbox(
  root: string,
  thread: string,
  now: number,
  limits: Limits = LIMITS,
  inUse: ReadonlyMap<string, FileUse> = new Map(),
): void {
  let folder: Folder | undefined
  let names: string[]
  try {
    folder = openFolder(root, thread, false)
    // only a folder Talos made is pruned: the root may be shared, and anything else in it is not ours to delete
    if (!folder || !isOurs(folder.path)) return
    names = readdirSync(folder.path)
  } catch {
    return
  }
  const files: Array<{ path: string; at: number; size: number }> = []
  for (const name of names) {
    const path = join(folder.path, name)
    try {
      const st = lstatSync(path)
      if (name === INBOX_MARKER && st.isFile()) continue // the marker stays for as long as the folder does
      if (st.isSymbolicLink() || !st.isFile()) {
        folder.recheck('unlink')
        unlinkSync(path) // nothing of ours is a link or a folder: a link goes, its target is left alone
        continue
      }
      files.push({ path, at: st.mtimeMs, size: st.size })
    } catch (e) {
      if (e instanceof InboxError) return // the folder is not the one we looked at: stop
    }
  }
  let total = files.reduce((s, f) => s + f.size, 0)
  files.sort((a, b) => a.at - b.at)
  for (const f of files) {
    const use = inUse.get(f.path)
    if (use === 'needed') continue
    const aged = now - f.at > limits.maxAgeMs && use === undefined
    if (!aged && total <= limits.maxBytes) continue
    try {
      folder.recheck('unlink')
      unlinkSync(f.path)
      total -= f.size
    } catch (e) {
      if (e instanceof InboxError) return
    }
  }
}

/** `pruneInbox` for every thread folder under the root that Talos made. */
export function pruneInboxes(
  root: string,
  now: number,
  limits?: { maxAgeMs: number; maxBytes: number },
  inUse?: ReadonlyMap<string, FileUse>,
): void {
  let threads: string[]
  try {
    threads = readdirSync(root)
  } catch {
    return
  }
  for (const t of threads) if (ThreadId.safeParse(t).success) pruneInbox(root, t, now, limits, inUse)
}

/**
 * Removes a thread's inbox folder, if Talos made it (it holds the marker). Anything else under the root is left exactly as
 * it is: a folder with no marker, a link, a file. Inside the folder only plain files and links are removed (a link itself,
 * never its target); a folder someone put there is not entered, and while one is there the inbox folder and its marker stay.
 */
export function removeInbox(root: string, thread: string): void {
  let folder: Folder | undefined
  try {
    folder = openFolder(root, thread, false)
  } catch {
    return // not a thread id, or a link or a file where a folder would be: not ours
  }
  if (!folder || !isOurs(folder.path)) return
  let names: string[]
  try {
    names = readdirSync(folder.path)
  } catch {
    return
  }
  let left = 0
  for (const name of names) {
    if (name === INBOX_MARKER) continue
    const path = join(folder.path, name)
    try {
      if (lstatSync(path).isDirectory()) {
        left++
        continue
      }
      folder.recheck('unlink')
      unlinkSync(path)
    } catch (e) {
      if (e instanceof InboxError) return // the folder is not the one we looked at: stop
      left++
    }
  }
  if (left) return
  try {
    folder.recheck('unlink')
    unlinkSync(join(folder.path, INBOX_MARKER))
    rmdirSync(folder.path)
  } catch {
    // something arrived in it meanwhile, or it is no longer ours to remove
  }
}

/** Removes the inbox Talos made for every thread that is not in `live` (removed from the config, or never a thread of this config). */
export function removeGoneInboxes(root: string, live: Iterable<string>): void {
  const keep = new Set(live)
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return
  }
  for (const t of names) if (!keep.has(t)) removeInbox(root, t)
}

/** The threads whose inbox is kept: every thread in the config. Archiving keeps it; the normal pruning ages the files out. */
export const keptInboxThreadIds = (config: { threads: ReadonlyArray<{ id: string }> }): string[] =>
  config.threads.map((t) => t.id)
