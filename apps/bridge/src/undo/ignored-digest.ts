// What an undo point keeps of an ignored file so a restore can tell "still the same content" from "changed or gone":
// a keyed digest (HMAC-SHA256, cut to 96 bits) of the file's content, never the content and never a plain hash.
//
// Why not the mtime: a file rewritten to the same size inside one clock tick, or given its old mtime back (utimes, tar,
// rsync -t, git), has the same size and mtime with other content. The inode is no identity either: a file system hands a
// freed inode number out again at once, and an in-place rewrite keeps it. Only the content answers the question the
// restore asks (is what was in this file before the turn still there?), so only the content is compared.
//
// Why keyed: history.sqlite is copied (facts reads, backups) and a plain hash of a short secret can be guessed back
// offline. The key is 32 random bytes in a 0600 file in the undo store (the 0700 folder that already holds whole copies of
// folders outside git), so a copy of the database alone says nothing. A lost key makes the old digests unverifiable: a
// restore then offers no deletions, which is safe. It is made when a point is taken, never at a restore.
//
// Bounds: a file is read only when it is a regular file of at most DIGEST_MAX_FILE bytes, and at most DIGEST_MAX_TOTAL bytes
// are read for one record. It is opened without following a link and without waiting (no FIFO or device can block it), and
// read for exactly the size it was seen to have. A link is digested by its target text, never followed.
//
// A file over a bound (a build cache, a local database, a log) is not read: it keeps [size, inode, ctime in ns]. The ctime
// cannot be set back by utimes, tar or rsync -t, and a rewrite in place moves it, so a match is "unchanged" and any mismatch
// "changed" (a chmod or a rename moves it too: that errs toward refusing). It is the way only for such a file; inside the
// bounds the digest decides, and a record with a digest never falls back to it.
//
// Each digest starts with a short id of the key that made it (not the key). A key made again later (lost, or replaced
// because it was damaged) gives other ids: those files read "unknown", never "changed", so the card says what is true.
import { createHmac, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureDir } from '../fsutil.ts'
import { fsPath } from './names.ts'

/** One ignored file as a record keeps it: its size, with its digest, or (over a bound) its inode and ctime, or nothing more. */
export type IgnoredStat = [size: number] | [size: number, digest: string] | [size: number, ino: string, ctimeNs: string]

export const DIGEST_KEY_FILE = 'ignored-digest.key'
/** A file over this has no digest, so a restore offers no deletions for the point. */
export const DIGEST_MAX_FILE = 1024 * 1024
/** The most content read for one record, at a snapshot and at a restore. */
export const DIGEST_MAX_TOTAL = 32 * 1024 * 1024
const KEY_BYTES = 32
const CHUNK = 64 * 1024

/** What is left to read, shared by every file of one record. */
export type DigestBudget = { left: number }
export const newBudget = (): DigestBudget => ({ left: DIGEST_MAX_TOTAL })

export type Key = { key: Buffer; id: string }
export type Warn = (msg: string, fields?: Record<string, unknown>) => void
const keyOf = (key: Buffer): Key => ({
  key,
  id: createHmac('sha256', key).update('id').digest().subarray(0, 4).toString('base64url'),
})

/**
 * The key, or undefined when there is none (or it is not what it should be): made only when `create`. A key file of the
 * wrong size (a disk that filled after the create) is replaced, never kept: it would turn digests off for good. A key is
 * written whole to a temporary file and linked into place (a second point racing this one sees no half-written key), or
 * renamed over a damaged one (the rename replaces the name itself, never what a link points to). Trouble is said through
 * `warn`, plainly, once per attempt.
 */
export async function digestKey(undoDir: string, create: boolean, warn?: Warn): Promise<Key | undefined> {
  const path = join(undoDir, DIGEST_KEY_FILE)
  const read = async (): Promise<{ key?: Key; damaged: boolean }> => {
    const st = await lstat(path).catch(() => undefined)
    if (!st) return { damaged: false }
    if (!st.isFile() || st.size !== KEY_BYTES) return { damaged: true }
    const b = await readFile(path).catch(() => undefined)
    return b?.length === KEY_BYTES ? { key: keyOf(b), damaged: false } : { damaged: true }
  }
  const have = await read()
  if (have.key || !create) return have.key
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  try {
    ensureDir(undoDir)
    await writeFile(tmp, randomBytes(KEY_BYTES), { flag: 'wx', mode: 0o600 })
    if (have.damaged) {
      await rename(tmp, path)
      warn?.('undo digest key was damaged and has been made again: older points read as unknown', {})
    } else await link(tmp, path)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code !== 'EEXIST') {
      warn?.('undo digest key could not be made: ignored files are recorded without a content check', { code })
      return undefined
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined)
  }
  return (await read()).key // another point made it first: use that one
}

const mac = (k: Key, kind: string, ...parts: Buffer[]) =>
  `${k.id}.${createHmac('sha256', k.key)
    .update(kind)
    .update('\0')
    .update(Buffer.concat(parts))
    .digest()
    .subarray(0, 12)
    .toString('base64url')}`

/** What digestOf says for a file that is over a bound: it is not read, so the caller keeps its inode and ctime instead. */
export const OVER_BOUND = Symbol('over a bound')

/**
 * The digest of the file at `abs`, `st` being its lstat. OVER_BOUND when it is a regular file over DIGEST_MAX_FILE or past
 * what is left of the budget; undefined when it cannot be had (it changed while it was read, or could not be opened).
 */
export async function digestOf(
  key: Key,
  abs: string,
  st: { size: number; ino: number; isFile(): boolean; isSymbolicLink(): boolean; mode: number },
  budget: DigestBudget,
): Promise<string | undefined | typeof OVER_BOUND> {
  if (st.isSymbolicLink()) {
    const to = await readlink(fsPath(abs), { encoding: 'buffer' }).catch(() => undefined)
    return to && mac(key, 'link', to)
  }
  // a FIFO, socket, device: nothing in it to have been copied elsewhere, only its kind to compare
  if (!st.isFile()) return mac(key, 'other', Buffer.from(String(st.mode & 0o170000)))
  if (st.size === 0) return mac(key, 'file') // nothing to read, so nothing to open
  if (st.size > DIGEST_MAX_FILE || st.size > budget.left) return OVER_BOUND
  budget.left -= st.size // reserved before any await, so files read side by side stay within the total
  const fh = await open(fsPath(abs), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    () => undefined,
  )
  if (!fh) return undefined
  try {
    const fst = await fh.stat()
    if (!fst.isFile() || fst.size !== st.size || fst.ino !== st.ino) return undefined // not the file that was seen
    const body = Buffer.allocUnsafe(st.size)
    let got = 0
    while (got < st.size) {
      const { bytesRead } = await fh.read(body, got, Math.min(CHUNK, st.size - got), got)
      if (bytesRead === 0) return undefined // shorter than it was
      got += bytesRead
    }
    const { bytesRead: more } = await fh.read(Buffer.alloc(1), 0, 1, st.size)
    return more === 0 ? mac(key, 'file', body) : undefined // longer than it was
  } catch {
    return undefined
  } finally {
    await fh.close().catch(() => undefined)
  }
}

/** The inode and ctime (ns, as text: they do not fit a double) of the file at `abs` now, when its size is still `size`. */
async function inodeAndCtime(abs: string, size: number): Promise<{ ino: string; ctimeNs: string } | undefined> {
  const st = await lstat(fsPath(abs), { bigint: true }).catch(() => undefined)
  return st && st.size === BigInt(size) ? { ino: String(st.ino), ctimeNs: String(st.ctimeNs) } : undefined
}

/**
 * The record's entry for one file as taken now: its size with its digest; with its inode and ctime when it is over a bound
 * and the key is there; its size alone when it could not be had (no key, or it changed under the read).
 */
export async function statOf(
  key: Key | undefined,
  abs: string,
  st: Parameters<typeof digestOf>[2],
  budget: DigestBudget,
): Promise<IgnoredStat> {
  if (!key) return [st.size]
  const digest = await digestOf(key, abs, st, budget)
  if (digest === OVER_BOUND) {
    const was = await inodeAndCtime(abs, st.size)
    return was ? [st.size, was.ino, was.ctimeNs] : [st.size]
  }
  return digest === undefined ? [st.size] : [st.size, digest]
}

/**
 * Whether the file at `abs` still holds what `was` recorded. `unknown` when that cannot be told (an older record with no
 * digest, no key, a digest from another key): the caller then offers nothing. `changed`: gone, another kind, or other
 * content (for an over-bound file: another size, inode or ctime).
 */
export async function compareToRecord(
  key: Key | undefined,
  abs: string,
  was: IgnoredStat,
  budget: DigestBudget,
): Promise<'same' | 'changed' | 'unknown'> {
  const st = await lstat(fsPath(abs)).catch(() => undefined)
  if (!st) return 'changed'
  if (st.size !== was[0]) return 'changed'
  if (was.length === 3) {
    const now = await inodeAndCtime(abs, st.size)
    return now && now.ino === was[1] && now.ctimeNs === was[2] ? 'same' : 'changed'
  }
  const then = was[1]
  if (typeof then !== 'string' || !key) return 'unknown'
  if (!then.startsWith(`${key.id}.`)) return 'unknown' // made by another key: nothing to compare with
  const digest = await digestOf(key, abs, st, budget)
  return digest === undefined || digest === OVER_BOUND ? 'unknown' : digest === then ? 'same' : 'changed'
}
