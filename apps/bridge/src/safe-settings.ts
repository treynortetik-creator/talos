// Reading, copying and writing an agent folder's settings files (and .mcp.json) without being steered by a link. The agent can make links in
// its own folder, and can swap a link, or a whole folder above a file, while this runs. So:
//   1. a file is resolved ONCE to its real path and that path is checked against the protected roots (the Talos home, the Claude config folders);
//   2. it is opened at that real path following no link (macOS: in any component), and then WHERE THE OPEN DESCRIPTOR REALLY IS is read back (fd-path.ts) and must be exactly
//      that path, outside the roots (a folder swapped between 1 and the open shows up here: the descriptor is somewhere else);
//   3. everything after that goes through descriptors: the read; a backup and a new content are created under a directory that was opened and
//      verified the same way (its descriptor's real path must be the directory that was checked), each new file's descriptor is checked too, and the
//      new content is written to a temp file, fsynced and renamed over the target INSIDE that open directory (never through a path).
// When where a descriptor is cannot be had, the answer is a refusal, never a guess.
import { randomBytes } from 'node:crypto'
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fdPathIs, renameInDir } from './fd-path.ts'
import { realFileSync } from './real-file.ts'
import { isSameOneNameFile, O_NOFOLLOW_ANY, openLooked } from './safe-open.ts'

/** An open, checked file: its real path, its content as read from the descriptor, its mode, and the protected roots it was checked against. */
export type Checked = {
  fd: number
  real: string
  text: string
  mode: number
  /** What the file was when it was read: another program saving it since (Claude Code, the owner) is found before anything is replaced. */
  stat: Seen
  writable: boolean
  roots: readonly string[]
}
export type Problem = { problem: string }
export type Seen = { dev: number; ino: number; mtimeMs: number; size: number }
/** Test-only seams: `afterResolve` runs between the file being resolved and being opened, `afterOpen` between that open and the first look at the handle, `afterDirVerified` between a folder being verified and a file being made in it (a test swaps a folder there). */
export const safeSeams: {
  afterDirVerified?: () => void
  beforeDirOpen?: () => void
  afterResolve?: () => void
  afterOpen?: () => void
} = {}
export type OpenSeam = { afterResolve?: () => void }

function insideRoots(real: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    let r = root
    try {
      r = realpathSync(root)
    } catch {
      // not there: compared as given
    }
    if (real === r || real.startsWith(`${r}/`)) return r
  }
  return undefined
}

/**
 * Why `real` (the resolved path of `path`) must not be written or copied, or undefined. A link on the file itself is followed only to a regular
 * .json file; the real path may not be inside the roots.
 */
function rootsProblem(path: string, real: string, roots: readonly string[]): string | undefined {
  if (
    lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() &&
    (!statSync(real).isFile() || !real.endsWith('.json'))
  )
    return `${path} is a link to ${real}, which is not a .json file; nothing was changed.`
  const root = insideRoots(real, roots)
  if (root) return `${path} leads to ${real}, inside ${root}, which this command never writes; nothing was changed.`
  return undefined
}

/** Resolves `path` once and checks the result, without opening it: the plan's answer. undefined = fine, or the file is not there. */
export function checkPath(path: string, roots: readonly string[]): string | undefined {
  let real: string
  try {
    real = realFileSync(path)
  } catch {
    return undefined
  }
  return rootsProblem(path, real, roots)
}

const cannotTell = (path: string) =>
  `${path}: cannot tell where the open file is, so it was not touched; nothing was changed.`

/** Why the path of an open file is not the checked one: inside a protected place, another name of the same file, or a different file. */
function pathProblem(path: string, actual: string, root: string | undefined, st: { dev: number; ino: number }): string {
  if (root) return `${path} leads to ${actual}, inside ${root}, which this command never writes; nothing was changed.`
  try {
    const other = statSync(actual)
    if (other.dev === st.dev && other.ino === st.ino) {
      return `${path} has another name on disk (${actual}); nothing was changed.`
    }
  } catch {
    // gone: it changed
  }
  return `${path} changed while it was being checked (it now leads to ${actual}); nothing was changed.`
}

/**
 * Resolves, checks and opens `path` (see the top of this file). undefined: the file is not there. `{problem}`: it must not be touched (a plain
 * sentence). A file that is to be written (`write`) may not have a second name. The caller closes it with `closeChecked`.
 */
export function openChecked(
  path: string,
  roots: readonly string[],
  write: boolean,
  seam: OpenSeam = {},
): Checked | Problem | undefined {
  let real: string
  try {
    real = realFileSync(path)
  } catch {
    return undefined
  }
  const problem = rootsProblem(path, real, roots)
  if (problem) return { problem }
  ;(seam.afterResolve ?? safeSeams.afterResolve)?.()
  let fd: number
  let oneName: boolean
  let seen: BigIntStats
  // `real` has no link in it, so macOS can refuse one in any component (O_NOFOLLOW together with it is EINVAL there)
  const noLinks = process.platform === 'darwin' ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW
  try {
    ;({ fd, oneName, seen } = openLooked(real, () => {
      const opened = openSync(real, (write ? constants.O_RDWR : constants.O_RDONLY) | noLinks)
      safeSeams.afterOpen?.()
      return opened
    }))
  } catch {
    return { problem: `${path} could not be opened as the file that was checked; nothing was changed.` }
  }
  // the file kind and the number of names come from fstat FIRST: a hard-linked file may be reported by any of its names, so the path check must not decide the reason
  const st = fstatSync(fd)
  if (!st.isFile()) {
    closeSync(fd)
    return { problem: `${path} is not a regular file; nothing was changed.` }
  }
  // a second name (a hard link to a file elsewhere) is refused on EVERY open: its text would be copied, backed up or merged from that other file
  if (st.nlink > 1) {
    closeSync(fd)
    return {
      problem: `${path} has more than one name (a hard link), which this command never reads or writes; nothing was changed.`,
    }
  }
  const there = fdPathIs(fd, real)
  const actual = there.actual
  if (!actual) {
    closeSync(fd)
    return { problem: cannotTell(path) }
  }
  const root = insideRoots(actual, roots)
  if (!there.same || root) {
    closeSync(fd)
    return { problem: pathProblem(path, actual, root, st) }
  }
  // the name was looked at before the open: a second name taken away since leaves one on the descriptor (safe-open.ts). And
  // the descriptor is looked at again now, and this must stay AFTER the path was asked: on macOS lsof prints whichever name of
  // the file was looked up last (measured on APFS), so an agent that links and opens a name chooses the answer; the link moves ctime
  if (!oneName || !isSameOneNameFile(seen, fstatSync(fd, { bigint: true }))) {
    closeSync(fd)
    return { problem: `${path} changed while it was being checked; nothing was changed.` }
  }
  const stat = { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size }
  return { fd, real, text: readFileSync(fd, 'utf8'), mode: st.mode & 0o777, stat, writable: write, roots }
}

export const isProblem = (c: Checked | Problem | undefined): c is Problem => !!c && 'problem' in c

export function closeChecked(c: Checked): void {
  try {
    closeSync(c.fd)
  } catch {
    // already closed
  }
}

/** Opens `dir` (a real path that was checked) and requires that the descriptor really is there, outside the roots. Returns its descriptor. */
function openVerifiedDir(dir: string, roots: readonly string[]): number {
  safeSeams.beforeDirOpen?.()
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const there = fdPathIs(fd, dir)
  const actual = there.actual
  if (!actual || !there.same || insideRoots(actual, roots)) {
    closeSync(fd)
    throw new Error(
      actual
        ? `${dir} changed while it was being checked (it now leads to ${actual}); nothing was written.`
        : `${cannotTell(dir)}`,
    )
  }
  safeSeams.afterDirVerified?.()
  return fd
}

/** Creates a new file `name` under `dir` (exclusive), and requires that its descriptor really is `dir/name`; else removes what it made and throws. */
function createUnder(dir: string, name: string, mode: number): number {
  const p = join(dir, name)
  const fd = openSync(p, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode)
  const there = fdPathIs(fd, p)
  if (!there.same) {
    closeSync(fd)
    try {
      // the file this call just made (a name of its own, created exclusively), wherever it landed; when where cannot be told, at the path it was asked for
      unlinkSync(there.actual ?? p)
    } catch {
      // gone already
    }
    throw new Error(
      there.actual ? `${dir} changed while a file was being written there; nothing was changed.` : cannotTell(dir),
    )
  }
  return fd
}

function writeAll(fd: number, data: Buffer): void {
  let off = 0
  while (off < data.length) off += writeSync(fd, data, off, data.length - off)
}

/** Writes `data` as `dir/base` through a temp file under the verified open directory, renamed over inside it (never through a path). */
export function replaceInDir(
  dir: string,
  base: string,
  data: Buffer,
  mode: number,
  roots: readonly string[],
  seen?: Seen,
  beforeRename?: () => void,
  prepare?: (fd: number) => void,
): void {
  const dfd = openVerifiedDir(dir, roots)
  try {
    const tmpName = `.${base}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    const tfd = createUnder(dir, tmpName, mode)
    try {
      writeAll(tfd, data)
      prepare?.(tfd)
      fsyncSync(tfd)
    } catch (e) {
      closeSync(tfd)
      try {
        unlinkSync(join(dir, tmpName))
      } catch {
        // gone already
      }
      throw e
    }
    closeSync(tfd)
    try {
      // another program saved the file since it was read (its device, inode, time or size differ): its work is not overwritten
      if (seen) {
        const now = lstatSync(join(dir, base), { throwIfNoEntry: false })
        if (
          !now ||
          now.dev !== seen.dev ||
          now.ino !== seen.ino ||
          now.mtimeMs !== seen.mtimeMs ||
          now.size !== seen.size
        )
          throw new Error(
            `${join(dir, base)} was changed by another program while this was running, so it was not replaced; nothing was changed. Run it again.`,
          )
      }
      beforeRename?.()
      renameInDir(dfd, tmpName, base)
    } catch (e) {
      try {
        unlinkSync(join(dir, tmpName))
      } catch {
        // gone already
      }
      throw e
    }
    try {
      fsyncSync(dfd)
    } catch {
      // some file systems refuse an fsync of a folder; the rename is done either way
    }
  } finally {
    closeSync(dfd)
  }
}

/** Replaces the checked file's content: a temp file under the verified directory, fsynced, renamed over the target inside it. A kill leaves the old file whole. */
export function writeThrough(c: Checked, text: string): void {
  if (!c.writable) throw new Error('internal: a file opened for reading was asked to be written')
  replaceInDir(dirname(c.real), basename(c.real), Buffer.from(text, 'utf8'), c.mode, c.roots, c.stat)
}

/**
 * Keeps a copy of what was read through the descriptor beside the REAL file (the checked path, outside the roots), as <real>.bak-<time>-<pid>
 * (a counter when taken): created exclusively under the verified directory, its descriptor checked, written and fsynced. Never by `path`.
 */
export function backupChecked(_path: string, c: Checked): string {
  const dir = dirname(c.real)
  const dfd = openVerifiedDir(dir, c.roots)
  try {
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14)
    for (let n = 1; ; n++) {
      const name = `${basename(c.real)}.bak-${stamp}-${process.pid}${n > 1 ? `-${n}` : ''}`
      let fd: number
      try {
        fd = createUnder(dir, name, c.mode)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw e
      }
      try {
        writeAll(fd, Buffer.from(c.text, 'utf8'))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      return join(dir, name)
    }
  } finally {
    closeSync(dfd)
  }
}

/** Opens `path` for reading (checked), keeps a copy of it, and closes it. A file that is not there is fine; a refusal throws. */
export function backupFileChecked(path: string, roots: readonly string[]): void {
  const c = openChecked(path, roots, false)
  if (!c) return
  if (isProblem(c)) throw new Error(c.problem)
  try {
    backupChecked(path, c)
  } finally {
    closeChecked(c)
  }
}

/**
 * Writes `text` as the file `path` (which may not exist yet) through a verified open directory: the file is resolved once, its folder is
 * checked against the roots and opened, and a temp file is renamed over it inside that folder. The way .mcp.json is written.
 */
export function safeWriteFile(path: string, text: string, mode: number, roots: readonly string[], seen?: Seen): void {
  const real = existsSync(path) ? realFileSync(path) : join(realFileSync(dirname(path)), basename(path))
  const root = insideRoots(real, roots)
  if (root)
    throw new Error(`${path} leads to ${real}, inside ${root}, which this command never writes; nothing was changed.`)
  replaceInDir(dirname(real), basename(real), Buffer.from(text, 'utf8'), mode, roots, seen)
}
