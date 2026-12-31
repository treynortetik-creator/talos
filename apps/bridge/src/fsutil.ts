// Shared local state lives in files under $TALOS_APP_HOME, written atomically (tmp + rename) with 0600 (dirs 0700).
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * A small regular file's text, or null when it is not one: opened without blocking and judged by its own descriptor, so a FIFO
 * or a device (a link to /dev/zero) at that path never stalls the bridge or the supervisor. Throws ENOENT when it is not there.
 */
export function smallText(path: string, max: number, noFollow = false): string | null {
  // noFollow: a link at the path itself is never followed (ELOOP is thrown)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0))
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > max) return null
    // never more than max bytes, even from a file that grows after the fstat
    const buf = Buffer.alloc(max + 1)
    let n = 0
    for (let r = 1; r > 0 && n <= max; n += r) r = readSync(fd, buf, n, max + 1 - n, null)
    if (n > max) return null
    return buf.subarray(0, n).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * A regular file's whole text, whatever its size, or null for anything else: opened and judged as in smallText, so a pipe or a device
 * at that path never stalls the caller. Throws when it cannot be opened, as readFileSync does (ENOENT when it is not there).
 */
export function regularText(path: string): string | null {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd, 'utf8') : null
  } finally {
    closeSync(fd)
  }
}

export function ensureDir(path: string, mode = 0o700): void {
  mkdirSync(path, { recursive: true, mode })
  try {
    // never through a link: chmod follows it and would change the folder it points at
    const s = lstatSync(path)
    if (!s.isSymbolicLink() && (s.mode & 0o7777) !== mode) chmodSync(path, mode)
  } catch {
    // not ours to chmod (e.g. a shared parent); the create above already used the mode
  }
}

/** The one place a durable write reaches the disk, so a test can see it happen. */
export const diskSync = {
  fsync: (fd: number): void => fsyncSync(fd),
  /** Writes some of `bytes` from `offset`; returns how many it took (a write may take fewer than asked). */
  write: (fd: number, bytes: Uint8Array, offset: number): number => writeSync(fd, bytes, offset, bytes.length - offset),
}

/** Flushes a folder's entries (a new or renamed file) to disk. A platform that cannot open a folder for this is left as it is. */
export function syncDir(dir: string): void {
  let fd: number
  try {
    fd = openSync(dir, 'r')
  } catch {
    return
  }
  try {
    diskSync.fsync(fd)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EPERM') throw e
  } finally {
    closeSync(fd)
  }
}

/**
 * `durable`: the bytes are flushed to disk before the rename, and the folder after it, so a power cut cannot leave an answered
 * `consumed` for a file that is gone. Costs two syncs; used where a peer is told "it is safe" the moment this returns.
 */
export function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  mode = 0o600,
  o: { durable?: boolean; stem?: boolean } = {},
): void {
  // Only create a missing parent. Never chmod it: callers also write into folders that are not ours (the agent folder's
  // .mcp.json), and tightening those to 0700 would break shared or served folders. Our own dirs go through ensureDir.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // `stem`: the half-written file is named `<path>.<id>.tmp`, so a deny rule on `<path>.*` covers it too (the sign-in files, which carry
  // a login or page address, are denied that way; a hidden `.<id>.tmp` next to them would not be)
  const id = Math.random().toString(36).slice(2)
  const tmp = o.stem ? `${path}.${id}.tmp` : join(dirname(path), `.${id}.tmp`)
  try {
    if (o.durable) {
      const fd = openSync(tmp, 'w', mode)
      try {
        const bytes = typeof data === 'string' ? Buffer.from(data) : data
        // a write may take fewer bytes than it was given: go on until every byte is written, and fail if one makes no progress
        for (let done = 0; done < bytes.length; ) {
          const n = diskSync.write(fd, bytes, done)
          if (!(n > 0)) throw new Error(`short write: ${done} of ${bytes.length} bytes written`)
          done += n
        }
        diskSync.fsync(fd)
      } finally {
        closeSync(fd)
      }
    } else writeFileSync(tmp, data, { mode })
    chmodSync(tmp, mode)
    renameSync(tmp, path)
    if (o.durable) syncDir(dirname(path))
  } catch (e) {
    removeFile(tmp) // a failed write never leaves its temp file behind
    throw e
  }
}

/** Moves a file between folders and flushes both folders' entries, so a power cut leaves it in one place or the other. */
export function renameDurable(from: string, to: string): void {
  renameSync(from, to)
  syncDir(dirname(to))
  if (dirname(from) !== dirname(to)) syncDir(dirname(from))
}

/** The file's text, or null when it cannot be read. */
export const readTextOrNull = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

// for folders only: a file's real path goes through realFileSync (real-file.ts), as realpath can name a hard-linked file by another of its names
export const realOrSame = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

const parsed = new Map<string, { stamp: string; value: unknown }>()
/** Some file systems stamp a write only every second or two: a file touched this recently could change once more under the same stamp. */
const SETTLED_MS = 2500
/**
 * A JSON file that a loop asks for every second: read and parsed again only when its stamp (inode, size, both times) has changed, so an
 * edit is seen at the very next call, as with a plain read. The value is shared between the callers: never change it. Throws when it cannot
 * be read, is no regular file or is not JSON.
 */
export function readJsonKept(path: string): unknown {
  const asked = Date.now()
  const s = statSync(path, { bigint: true })
  if (!s.isFile()) throw new Error('not a regular file')
  const stamp = `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
  const last = parsed.get(path)
  if (last?.stamp === stamp) return last.value
  parsed.delete(path)
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const age = asked - Math.max(Number(s.mtimeMs), Number(s.ctimeMs))
  if (age > SETTLED_MS) {
    if (parsed.size >= 16) parsed.clear() // a handful of settings files; many paths is a test run
    parsed.set(path, { stamp, value })
  }
  return value
}

export function readJsonFile<T = unknown>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return undefined
  }
}

export function writeJsonAtomic(
  path: string,
  value: unknown,
  mode = 0o600,
  o: { durable?: boolean; stem?: boolean } = {},
): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, mode, o)
}

/** Skip only an identical private file, including the last successful timestamp. Use the file
 * stamp for mtime readers and for a file shared with another writer. The caller supplies the same content for either stamp. */
export function snapshotWriter(refreshMs = Infinity, fileTime?: (data: string, mtimeMs: number) => number) {
  let last = -Infinity
  return (
    path: string,
    now: number,
    text: (at: number) => string,
    write: (path: string, data: string) => void = writeFileAtomic,
  ) => {
    const data = text(now)
    const fresh = (at: number) => now >= at && now - at < refreshMs
    if (fileTime || fresh(last)) {
      try {
        const s = lstatSync(path)
        if (
          s.isFile() &&
          s.nlink === 1 &&
          s.uid === process.getuid?.() &&
          (s.mode & 0o7777) === 0o600 &&
          s.size === Buffer.byteLength(data)
        ) {
          const old = smallText(path, s.size, true)
          const at = fileTime && old ? fileTime(old, s.mtimeMs) : last
          if (fresh(at) && old === text(at)) return
        }
      } catch {
        // Missing, unreadable or malformed: try the original atomic write.
      }
    }
    write(path, data)
    last = now
  }
}

export function removeFile(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // already gone
  }
}

/** mtime in ms, 0 when the file is missing. Used to notice edits made by other processes. */
export function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/** What changes when a file is replaced or edited: its time, size and inode; '' when it is not there. */
export function fileStamp(path: string): string {
  try {
    const { mtimeMs, size, ino } = statSync(path)
    return `${mtimeMs} ${size} ${ino}`
  } catch {
    return ''
  }
}

export function fileMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777
  } catch {
    return undefined
  }
}

/** Whether `path` is a directory (a missing path, or one that cannot be read, is not). */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
