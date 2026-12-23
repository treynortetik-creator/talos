// Where a private card's value is kept (protocol secret-card.ts): one file per key under `<home>/keys/<agent>/<NAME>`, holding only the
// value, folders 0700, file 0600, and beside them an index of words and dates (never a value) for Settings.
//
//   - The path is built here from a checked name and a checked folder name: the agent never names a file or a folder.
//   - A write goes to a new file made with O_EXCL | O_NOFOLLOW, is flushed, and is renamed over the old one, then the folder is flushed:
//     a stop in the middle leaves the old value or the new one, never half of either. A link in the way (the folder, the agent's folder,
//     the file) refuses the write before anything is made.
//   - No message in this file holds the value. A failure says what went wrong with the disk or the path, in fixed words.
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { SecretKeyRow, type SecretKeyRowT, SecretName } from '@talos-app/protocol'

export const KEYS_DIR = 'keys'
const INDEX = 'index.json'
const AGENT_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** A fixed-word failure: the owner reads `message`, and it never holds a value. */
export class KeyFileError extends Error {}

/** The folder name for an agent: its thread id when that is already a plain name, else a short stable form of it. */
export function agentFolder(threadOrMain: string): string {
  const low = threadOrMain.toLowerCase()
  // 'main' is Main's own folder: a thread that happens to be called main gets the hashed form, never Main's keys
  if (AGENT_KEY.test(low) && low !== 'main') return low
  const plain = low
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 40)
  return `${plain || 'agent'}-${createHash('sha256').update(threadOrMain).digest('hex').slice(0, 6)}`
}

export const keysRoot = (home: string): string => join(home, KEYS_DIR)

/** The file for one key, or throws: only a checked name and a checked folder make a path. */
export function keyPath(home: string, agentKey: string, name: string): string {
  if (!AGENT_KEY.test(agentKey)) throw new KeyFileError('That folder name is not allowed.')
  if (!SecretName.safeParse(name).success) throw new KeyFileError('That name is not allowed.')
  return join(keysRoot(home), agentKey, name)
}

const isLink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

/** Refuses a link at any step of the way to the file (the keys folder, the agent's folder, the file itself). */
function checkNoLinks(home: string, agentKey: string, name: string): void {
  const root = keysRoot(home)
  for (const p of [root, join(root, agentKey), join(root, agentKey, name)])
    if (isLink(p)) throw new KeyFileError('Talos will not save the key through a link, so nothing was written.')
}

function makeDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const st = lstatSync(path)
  if (!st.isDirectory() || st.isSymbolicLink())
    throw new KeyFileError('Talos could not make a private folder for the key.')
  if (typeof process.getuid === 'function' && st.uid !== process.getuid())
    throw new KeyFileError("The key folder is not this user's, so nothing was written.")
  // mkdir does not touch a folder that exists: a loose one is tightened, never trusted
  if ((st.mode & 0o077) !== 0) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY)
    try {
      fchmodSync(fd, 0o700)
    } finally {
      closeSync(fd)
    }
  }
}

function flushDir(dir: string): void {
  try {
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY)
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    // a disk that cannot flush a folder still has the renamed file; the file itself was flushed
  }
}

/**
 * Writes `value` as the whole content of the key's file and returns its path. Throws KeyFileError (fixed words, no value). The old file
 * is untouched unless the new one was written whole.
 */
export function writeKeyFile(home: string, agentKey: string, name: string, value: string): string {
  const path = keyPath(home, agentKey, name)
  checkNoLinks(home, agentKey, name)
  const bytes = Buffer.from(value, 'utf8')
  let tmp = ''
  try {
    makeDir(keysRoot(home))
    makeDir(dirname(path))
    tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      let at = 0
      while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    checkNoLinks(home, agentKey, name)
    renameSync(tmp, path)
    tmp = ''
    flushDir(dirname(path))
    return path
  } catch (e) {
    if (tmp) {
      try {
        unlinkSync(tmp)
      } catch {
        // already gone
      }
    }
    if (e instanceof KeyFileError) throw e
    const code = (e as NodeJS.ErrnoException).code
    throw new KeyFileError(
      code === 'ENOSPC' ? 'The disk is full, so the key was not saved.' : "Your Mac couldn't write the key file.",
    )
  } finally {
    bytes.fill(0)
  }
}

/** Removes the key's file (and a folder left empty). True when a file was there. */
/**
 * Removes the temp files a hard stop left between the write and the rename (`<NAME>.<12 hex>.tmp`): they hold a value that neither
 * Settings nor Delete lists. Only that name pattern, only regular files, never a link, never outside keys/.
 */
export function sweepTempKeyFiles(home: string): void {
  const root = keysRoot(home)
  try {
    if (lstatSync(root).isSymbolicLink()) return // keys/ itself is a link: nothing behind it is ours to clear
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue
      for (const f of readdirSync(join(root, dir.name), { withFileTypes: true }))
        if (f.isFile() && /^[A-Z][A-Z0-9_]{0,63}\.[0-9a-f]{12}\.tmp$/.test(f.name))
          unlinkSync(join(root, dir.name, f.name))
    }
  } catch {
    // no keys/ yet, or one that cannot be read: nothing to clear
  }
}

export function deleteKeyFile(home: string, agentKey: string, name: string): boolean {
  const path = keyPath(home, agentKey, name)
  checkNoLinks(home, agentKey, name)
  let had = true
  try {
    unlinkSync(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new KeyFileError("Your Mac couldn't remove the key file.")
    had = false
  }
  try {
    if (readdirSync(dirname(path)).length === 0) rmdirSync(dirname(path))
  } catch {
    // not empty, or gone
  }
  return had
}

export const keyFileExists = (home: string, agentKey: string, name: string): boolean => {
  try {
    return lstatSync(keyPath(home, agentKey, name)).isFile()
  } catch {
    return false
  }
}

// ---- the index: words and dates, never a value ----

const indexPath = (home: string) => join(keysRoot(home), INDEX)

/**
 * The rows Settings lists. Only a missing index (ENOENT) means "no rows from it"; an index that cannot be read or has a bad row is not
 * trusted for that row. Then every key file under keys/ with no good row is listed too, by its real name, so the owner can always see
 * and delete what is on disk. A row whose file is gone is dropped by the callers (keyFileExists).
 */
export function readIndex(home: string): SecretKeyRowT[] {
  const rows: SecretKeyRowT[] = []
  try {
    const parsed = JSON.parse(readFileSync(indexPath(home), 'utf8')) as unknown
    if (Array.isArray(parsed))
      for (const r of parsed) {
        const ok = SecretKeyRow.safeParse(r)
        if (ok.success) rows.push(ok.data)
      }
  } catch {
    // missing, unreadable or not JSON: nothing is taken from it, and the files below are listed by their own names
  }
  const known = new Set(rows.map((r) => `${r.agent_key}/${r.name}`))
  for (const f of keyFilesOnDisk(home)) if (!known.has(`${f.agentKey}/${f.name}`)) rows.push(orphanRow(home, f))
  return rows
}

/** The files under keys/<agent>/<NAME>: only plain files with a checked name in a checked folder; a link is never followed. */
function keyFilesOnDisk(home: string): Array<{ agentKey: string; name: string; at: Date }> {
  const out: Array<{ agentKey: string; name: string; at: Date }> = []
  const root = keysRoot(home)
  let agents: string[] = []
  try {
    if (isLink(root)) return out
    agents = readdirSync(root)
  } catch {
    return out
  }
  for (const agentKey of agents) {
    if (!AGENT_KEY.test(agentKey)) continue
    const dir = join(root, agentKey)
    try {
      if (!lstatSync(dir).isDirectory()) continue
      for (const name of readdirSync(dir)) {
        if (!SecretName.safeParse(name).success) continue
        const st = lstatSync(join(dir, name))
        if (st.isFile()) out.push({ agentKey, name, at: st.mtime })
      }
    } catch {
      // a folder that cannot be read is not listed
    }
  }
  return out
}

/** A file with no row: shown by its real name and its folder, with the date it was last written. */
function orphanRow(home: string, f: { agentKey: string; name: string; at: Date }): SecretKeyRowT {
  return {
    name: f.name,
    agent: f.agentKey,
    agent_key: f.agentKey,
    label: f.name.slice(0, 40),
    saved_at: f.at.toISOString(),
    path: keyPath(home, f.agentKey, f.name),
  }
}

/** Replaces the index with `rows` (atomically, 0600). A failure is a KeyFileError; the files stay as they are. */
export function writeIndex(home: string, rows: SecretKeyRowT[]): void {
  const path = indexPath(home)
  if (isLink(keysRoot(home)) || isLink(path)) throw new KeyFileError('Talos will not write the list through a link.')
  let tmp = ''
  try {
    makeDir(keysRoot(home))
    tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      writeSync(fd, `${JSON.stringify(rows, null, 2)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
    tmp = ''
  } catch (e) {
    if (tmp) {
      try {
        unlinkSync(tmp)
      } catch {
        // already gone
      }
    }
    if (e instanceof KeyFileError) throw e
    throw new KeyFileError("Your Mac couldn't update the list of saved keys.")
  }
}
