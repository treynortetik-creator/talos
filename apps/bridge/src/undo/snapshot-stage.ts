// The folder as a git tree for an undo point, built here instead of by `git add` (#2107).
//
// `git add` and `git update-index --refresh` run the clean filters, `process` filters and attribute-driven conversions that
// .git/config, .gitattributes and .git/info/attributes name. A sandboxed turn can write all three, and the bridge (which is
// not sandboxed) would then run the turn's command at the next undo point. So nothing of the repository's picks a command
// here: the folder is read and hashed here, and each object is written here as a loose object (git's own format) from
// the bytes read through the open file, never by a path git would open again. Git only lists names (`ls-files`, which
// runs nothing), and the temporary index is updated with `update-index --index-info`.
import { createHash, randomBytes } from 'node:crypto'
import { type BigIntStats, constants as fsc, readlinkSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { lstat, mkdir, open, readlink, realpath, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createDeflate } from 'node:zlib'
import type { AsyncRunResult } from '../run-command.ts'
import { isSameOneNameFile } from '../safe-open.ts'
import { fsPath } from './names.ts'

export type StageOpts = {
  /** git with the quiet settings, the temp index and the repository's folder as cwd. */
  git: (args: string[], input?: string) => Promise<AsyncRunResult>
  /** git on the empty index the point is built in (the one the tree is written from). */
  build: (args: string[], input?: string) => Promise<AsyncRunResult>
  /** git with the quiet settings, and no temp index, in this folder (a repo inside the repo: its HEAD). */
  gitIn: (folder: string, ...args: string[]) => Promise<AsyncRunResult>
  root: string
  indexFile: string
  /** Untracked, not ignored paths (a repo inside the repo ends in `/`). */
  untracked: string[]
  /** A name a point never keeps (a restore's probe or temp file), by its last part. */
  leftOut: (name: string) => boolean
  /** True when these paths hold more than the cap allows. */
  overCap: (names: string[]) => Promise<boolean>
  signal?: AbortSignal
  /** Tests only: runs after a file was looked at and before it is opened, the moment a turn could swap it. */
  beforeRead?: (path: string) => void | Promise<void>
  /** Tests only: where a descriptor points (default: /proc on Linux; macOS needs none, its open refuses any link). */
  fdPath?: (fd: number) => string | undefined
  /** Tests only: the platform and open the file reads go through. */
  openSeams?: OpenSeams
}

/** `tooLarge`, a reason it could not be done, or neither: the temp index now holds the folder. */
export type StageResult = {
  tooLarge?: true
  why?: string
  /** `why` is a reason the owner is told (it is kept on the point and shown on the card). */
  show?: true
  /** Files left out of the point (a second name, or a file that failed the read checks), by path from the root. */
  linked?: string[]
}

type Entry = { mode: string; sha: string; stage: number; skip: boolean; stat?: { c: bigint; m: bigint; size: bigint } }
type Todo = { path: string; was?: Entry }
type Read = { t: 'gone' } | { t: 'other' } | { t: 'linked' } | { t: 'file' | 'link'; mode: string; id: string } // id: '' when the file changed under a hash-only read

const NS = 1_000_000_000n
const MODE_FILE = '100644'
const MODE_EXEC = '100755'
const MODE_LINK = '120000'
const MODE_GITLINK = '160000'

/** Parses `ls-files -z -s -t --debug`: each entry, then the five lines of its stat data. */
function parseListing(out: string): Map<string, Entry[]> {
  const entries = new Map<string, Entry[]>()
  const parts = out.split('\0')
  let head = parts[0] ?? ''
  for (let i = 1; i <= parts.length; i++) {
    const m = /^(\S) (\d+) ([0-9a-f]+) (\d)\t([\s\S]*)$/.exec(head)
    const debug = parts[i] ?? ''
    // the stat block is five lines, and what follows it is the next entry
    let cut = 0
    for (let k = 0; k < 5 && cut >= 0; k++) cut = debug.indexOf('\n', cut) < 0 ? -1 : debug.indexOf('\n', cut) + 1
    const block = cut >= 0 ? debug.slice(0, cut) : debug
    if (m) {
      const [, tag, mode, sha, stage, path] = m as unknown as string[]
      const s = /ctime: (\d+):(\d+)\n\s*mtime: (\d+):(\d+)\n[\s\S]*?size: (\d+)/.exec(block)
      const e: Entry = {
        mode: mode as string,
        sha: sha as string,
        stage: Number(stage),
        skip: tag === 'S',
        ...(s
          ? { stat: { c: BigInt(s[1]) * NS + BigInt(s[2]), m: BigInt(s[3]) * NS + BigInt(s[4]), size: BigInt(s[5]) } }
          : {}),
      }
      const list = entries.get(path as string)
      if (list) list.push(e)
      else entries.set(path as string, [e])
    }
    head = cut >= 0 ? debug.slice(cut) : ''
  }
  return entries
}

type TypeOf = (st: BigIntStats, was?: Entry) => { kind: 'file' | 'link'; mode: string } | undefined

/** True when every folder above `rel` is a real folder now (a link in its place is not one). */
async function parentsAreFolders(root: string, rel: string): Promise<boolean> {
  const parts = rel.split('/').slice(0, -1)
  let at = root
  for (const part of parts) {
    at = join(at, part)
    if (!(await lstat(fsPath(at)).catch(() => undefined))?.isDirectory()) return false
  }
  return true
}

/** The point cannot be made safely here: the whole point is not saved, with this as the reason. */
class Refused extends Error {}

/** Where an open descriptor really points, as the kernel says (Linux /proc), or undefined when it cannot be asked. */
export function fdPathOf(fd: number): string | undefined {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`)
  } catch {
    return undefined
  }
}

/** A loose object (git's format: zlib of "<type> <size>\0" and the bytes) written from what is handed to it, never read back by path. */
async function looseWriter(objDir: string, algo: string, size: number) {
  const tmp = join(objDir, `tmp_obj_${randomBytes(8).toString('hex')}`)
  // O_EXCL and O_NOFOLLOW: never a file someone placed there, never through a link
  const fh = await open(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), 0o444)
  const hash = createHash(algo)
  const z = createDeflate()
  let chain: Promise<unknown> = Promise.resolve()
  let failed: unknown
  const ended = new Promise<void>((ok) => z.once('end', ok))
  const fail = (e: unknown) => {
    failed ??= e
  }
  z.on('data', (c: Buffer) => {
    chain = chain.then(() => fh.write(c)).catch(fail)
  })
  z.on('error', fail)
  const put = (c: Buffer) => new Promise<void>((ok, bad) => z.write(c, (e) => (e ? bad(e) : ok())))
  const head = Buffer.from(`blob ${size}\0`)
  hash.update(head)
  await put(head)
  const abort = async () => {
    z.destroy()
    await chain
    await fh.close().catch(() => undefined)
    await unlink(tmp).catch(() => undefined)
  }
  return {
    write: async (c: Buffer) => {
      hash.update(c)
      await put(c)
    },
    abort,
    /** Puts the object where git looks for it; an object already there is kept. Returns its id. */
    finish: async () => {
      z.end()
      await ended
      await chain
      await fh.close()
      if (failed) {
        await unlink(tmp).catch(() => undefined)
        throw failed
      }
      const id = hash.digest('hex')
      const dir = join(objDir, id.slice(0, 2))
      const final = join(dir, id.slice(2))
      if (await lstat(final).catch(() => undefined)) {
        await unlink(tmp).catch(() => undefined)
        return id
      }
      await mkdir(dir, { recursive: true, mode: 0o755 })
      // a turn can replace objects/<xx> with a link to another folder: the bridge then never writes there
      const d = await lstat(dir)
      if (d.isSymbolicLink() || !d.isDirectory()) {
        await unlink(tmp).catch(() => undefined)
        throw new Error(`the object folder ${id.slice(0, 2)} is not a plain folder`)
      }
      await rename(tmp, final)
      return id
    },
  }
}

const NOFOLLOW = (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0) // a swapped link is refused, a swapped pipe cannot hang
/** macOS 11+: open fails with ELOOP when ANY part of the path is a link, not only the last one (the app needs macOS 14). */
export const O_NOFOLLOW_ANY = 0x20000000

/** What the open depends on, so a test can stand in for another system. */
export type OpenSeams = { platform: NodeJS.Platform; open: (path: string, flags: number) => Promise<FileHandle> }
const realSeams: OpenSeams = { platform: process.platform, open: (p, f) => open(fsPath(p), f) }

/**
 * Opens a file for reading, never through a link. macOS: O_NOFOLLOW_ANY, so the kernel itself refuses a path with a link
 * anywhere in it (no window, nothing to check afterwards). Linux: O_NOFOLLOW, and the caller checks /proc afterwards
 * (`checkFd`). Anywhere else, or a macOS that does not know the flag (EINVAL), the point is not saved. `fh` is undefined
 * when the path is a link or gone: the caller looks again. `path` must have no link in it when nothing is swapped (the
 * real path of the folder), or macOS would refuse every file.
 */
export async function openNoLinks(
  path: string,
  seams: OpenSeams = realSeams,
): Promise<{ fh?: FileHandle; checkFd: boolean }> {
  const base = fsc.O_RDONLY | NOFOLLOW
  if (seams.platform === 'darwin') {
    try {
      // macOS refuses O_NOFOLLOW together with O_NOFOLLOW_ANY (EINVAL): the latter alone covers the last name too
      return { fh: await seams.open(path, (base & ~(fsc.O_NOFOLLOW ?? 0)) | O_NOFOLLOW_ANY), checkFd: false }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EINVAL')
        throw new Refused('cannot check where a file is read from on this system')
      return { checkFd: false }
    }
  }
  if (seams.platform !== 'linux') throw new Refused('cannot check where a file is read from on this system')
  return { fh: await seams.open(path, base).catch(() => undefined), checkFd: true }
}

/**
 * A file's bytes, read once and never through a link. The file is looked at (lstat), then opened with O_NOFOLLOW, and the
 * opened thing must be the same regular file (device and inode) with its folders still folders before and after, and
 * where the kernel says the descriptor points (fdPath), inside the root. A turn that swaps the file, or a folder above it,
 * for a link to a file outside gets a second look or an error, never that file's bytes. With `store` (the objects folder)
 * the bytes read are written as a loose object there, so nothing is ever opened a second time by name; without it only
 * the blob id is worked out.
 */
async function readOnce(
  o: {
    root: string
    realRoot: string
    algo: string
    typeOf: TypeOf
    fdPath: (fd: number) => string | undefined
    seams?: OpenSeams
    signal?: AbortSignal
    beforeRead?: StageOpts['beforeRead']
  },
  rel: string,
  was: Entry | undefined,
  store?: string,
): Promise<Read> {
  const full = join(o.root, rel)
  let doubted = false // a try read nothing because the file changed: should the name then go, it is still named
  const gone = (): Read => (doubted ? { t: 'linked' } : { t: 'gone' })
  for (let attempt = 0; attempt < 3; attempt++) {
    if (o.signal?.aborted) throw new Error('stopped')
    if (!(await parentsAreFolders(o.root, rel))) return gone()
    const st = await lstat(fsPath(full), { bigint: true }).catch(() => undefined)
    if (!st || st.isDirectory()) return gone()
    if (st.isSymbolicLink()) {
      const bytes = await readlink(fsPath(full), { encoding: 'buffer' }).catch(() => undefined)
      if (!bytes) continue // swapped while looked at: look again
      if (!store) return { t: 'link', mode: MODE_LINK, id: blobIdOfBytes(bytes, o.algo) }
      const w = await looseWriter(store, o.algo, bytes.length)
      try {
        await w.write(bytes)
      } catch (e) {
        await w.abort()
        throw e
      }
      return { t: 'link', mode: MODE_LINK, id: await w.finish() }
    }
    if (!st.isFile() || !o.typeOf(st, was)) return { t: 'other' } // a socket or a pipe: git stores none
    await o.beforeRead?.(rel)
    // looked at again right before the open (isSameOneNameFile): more than one name is left out at once
    const look = await lstat(fsPath(full), { bigint: true }).catch(() => undefined)
    if (!look) continue
    if (look.isFile() && look.nlink !== 1n) return { t: 'linked' }
    const { fh, checkFd } = await openNoLinks(join(o.realRoot, rel), o.seams) // a link, or gone: look again
    if (!fh) continue
    try {
      const fst = await fh.stat({ bigint: true })
      const ty = fst.isFile() ? o.typeOf(fst, was) : undefined
      if (!ty || fst.dev !== st.dev || fst.ino !== st.ino) continue // not the file that was looked at
      if (checkFd) {
        const where = o.fdPath(fh.fd) // where the descriptor really is
        if (where === undefined) throw new Refused('cannot check where a file is read from on this system')
        const base = o.realRoot.endsWith('/') ? o.realRoot : `${o.realRoot}/`
        if (!where.startsWith(base)) continue
      }
      // A second name may make this a file the turn is not allowed to read, linked into its folder (#2111, #2118). Nothing is
      // read from it, so its bytes are never stored: the file is left out of the point.
      if (fst.nlink !== 1n) return { t: 'linked' }
      if (!isSameOneNameFile(look, fst)) {
        doubted = true
        continue
      }
      const w = store ? await looseWriter(store, o.algo, Number(fst.size)) : undefined
      const h = store ? undefined : createHash(o.algo).update(`blob ${fst.size}\0`)
      let n = 0n
      try {
        const buf = Buffer.allocUnsafe(1024 * 1024)
        for (;;) {
          if (o.signal?.aborted) throw new Error('stopped')
          const { bytesRead } = await fh.read(buf, 0, buf.length, null)
          if (bytesRead === 0) break
          n += BigInt(bytesRead)
          const chunk = buf.subarray(0, bytesRead)
          h?.update(chunk)
          if (w) await w.write(Buffer.from(chunk)) // a copy: the next read reuses buf
        }
      } catch (e) {
        await w?.abort()
        throw e
      }
      const torn = (await fh.stat({ bigint: true })).ctimeNs !== fst.ctimeNs // written to while it was read
      if (w && (torn || n !== fst.size || !(await parentsAreFolders(o.root, rel)))) {
        await w.abort() // changed under the read, or its folders were swapped: look again
        continue
      }
      if (!w && !(await parentsAreFolders(o.root, rel))) continue
      // a hash-only read of a file that changed under it has no id: it is stored again
      return {
        t: 'file',
        mode: ty.mode,
        id: w ? await w.finish() : h && !torn && n === fst.size ? h.digest('hex') : '',
      }
    } finally {
      await fh.close()
    }
  }
  // never opened as the file looked at, unchanged and inside the root, in three tries (a turn swapping names, or a file
  // written all the time): left out and named, never read
  return { t: 'linked' }
}

const blobIdOfBytes = (b: Buffer, algo: string) => createHash(algo).update(`blob ${b.length}\0`).update(b).digest('hex')

async function eachChunk<T, R>(items: T[], size: number, signal: AbortSignal | undefined, f: (x: T) => Promise<R>) {
  const out: R[] = []
  for (let i = 0; i < items.length; i += size) {
    if (signal?.aborted) throw new Error('stopped')
    out.push(...(await Promise.all(items.slice(i, i + size).map(f))))
  }
  return out
}

/**
 * Brings the temp index (a copy of the real one) to what `git add -A --sparse` would have stored, without running anything
 * the repository names: every file in the folder that is tracked or untracked and not ignored, a deleted one removed, a
 * repo inside the repo as its HEAD commit, a file a sparse checkout left out as the index has it.
 */
export async function stageFolder(o: StageOpts): Promise<StageResult> {
  try {
    return await stageFolderInner(o)
  } catch (e) {
    if (e instanceof Refused) return { why: e.message, show: true }
    throw e
  }
}

async function stageFolderInner(o: StageOpts): Promise<StageResult> {
  const { git, root, signal } = o
  const stop = () => {
    if (signal?.aborted) throw new Error('stopped')
  }
  const listing = await git(['ls-files', '-z', '-s', '-t', '--debug'])
  if (listing.code !== 0) return { why: listing.stderr || 'git ls-files failed' }
  const cfg = await git(['config', '-z', '--get-regexp', '^core\\.(filemode|symlinks)$'])
  const flag = (name: string) => {
    let v = true
    for (const kv of cfg.stdout.split('\0')) {
      const nl = kv.indexOf('\n')
      if (nl > 0 && kv.slice(0, nl).toLowerCase() === name) v = !/^(false|no|off|0)$/i.test(kv.slice(nl + 1).trim())
    }
    return v
  }
  const fileMode = flag('core.filemode')
  const symlinks = flag('core.symlinks')
  const index = parseListing(listing.stdout)
  const first = [...index.values()][0]?.[0]
  const sample = first?.sha ?? ''
  const fmt = await git(['rev-parse', '--show-object-format'])
  const algo = fmt.code === 0 && /^sha(1|256)$/.test(fmt.stdout) ? fmt.stdout : sample.length === 64 ? 'sha256' : 'sha1'
  const indexAt = (await lstat(join(o.indexFile), { bigint: true }).catch(() => undefined))?.mtimeNs ?? 0n

  const remove = new Set<string>()
  const linked = new Set<string>() // left out: a second name, or failed the read checks
  const todo: Todo[] = [] // new or changed: to store
  const dirOk = new Map<string, Promise<boolean>>()
  const underFolders = (rel: string): Promise<boolean> => {
    const cut = rel.lastIndexOf('/')
    if (cut < 0) return Promise.resolve(true)
    const dir = rel.slice(0, cut)
    let r = dirOk.get(dir)
    if (!r) {
      r = underFolders(dir).then(
        async (up) => up && (await lstat(fsPath(join(root, dir))).catch(() => undefined))?.isDirectory() === true,
      )
      dirOk.set(dir, r)
    }
    return r
  }
  const typeOf = (st: BigIntStats, was?: Entry): { kind: 'file' | 'link'; mode: string } | undefined => {
    if (st.isSymbolicLink()) return { kind: 'link', mode: MODE_LINK }
    if (!st.isFile()) return undefined
    if (was?.mode === MODE_LINK && !symlinks) return { kind: 'file', mode: MODE_LINK }
    if (fileMode) return { kind: 'file', mode: Number(st.mode) & 0o100 ? MODE_EXEC : MODE_FILE }
    return { kind: 'file', mode: was && (was.mode === MODE_FILE || was.mode === MODE_EXEC) ? was.mode : MODE_FILE }
  }

  const realRoot = await realpath(root)
  const rd = {
    root,
    realRoot,
    algo,
    typeOf,
    fdPath: o.fdPath ?? fdPathOf,
    ...(o.openSeams ? { seams: o.openSeams } : {}),
    ...(signal ? { signal } : {}),
    ...(o.beforeRead ? { beforeRead: o.beforeRead } : {}),
  }
  const moved = new Map<string, string>() // a repo inside the repo that now has another HEAD

  // tracked files: gone ones leave the index, changed ones are stored again
  const tracked = [...index.entries()].filter(([p]) => !o.leftOut(p.split('/').pop() ?? ''))
  await eachChunk(tracked, 256, signal, async ([path, list]) => {
    const was = list[0] as Entry
    if (list.some((e) => e.skip)) {
      // a sparse checkout's: as the index has it. One that is here all the same, and differs, is not saved
      const r = await readOnce(rd, path, was)
      if (r.t === 'linked' || (r.t !== 'gone' && r.t !== 'other' && r.id !== was.sha)) linked.add(path)
      return
    }
    const conflicted = list.length > 1 || was.stage !== 0
    if (was.mode === MODE_GITLINK && conflicted) return
    const st = (await underFolders(path))
      ? await lstat(fsPath(join(root, path)), { bigint: true }).catch(() => undefined)
      : undefined
    if (!st) {
      // not there is a deletion; anything else (no permission) is a file the point misses
      const why = await lstat(fsPath(join(root, path))).then(
        () => undefined,
        (e: NodeJS.ErrnoException) => e.code,
      )
      if (why && why !== 'ENOENT' && why !== 'ENOTDIR') linked.add(path)
      return void remove.add(path)
    }
    if (was.mode === MODE_GITLINK && st.isDirectory()) {
      // a repo inside the repo: its HEAD now, as `git add -A` records it; no repo or no commit there keeps the index entry
      if (!(await lstat(fsPath(join(root, path, '.git'))).catch(() => undefined))) return
      const h = await o.gitIn(join(root, path), 'rev-parse', '-q', '--verify', 'HEAD^{commit}')
      if (h.code === 0 && h.stdout && h.stdout !== was.sha) moved.set(path, h.stdout)
      return
    }
    if (st.isDirectory()) return void remove.add(path)
    const t = typeOf(st, was)
    if (!t) return // a socket or a pipe: git stores none
    if (
      !conflicted &&
      was.stat &&
      st.size === was.stat.size &&
      st.mtimeNs === was.stat.m &&
      st.ctimeNs === was.stat.c &&
      st.mtimeNs < indexAt &&
      t.mode === was.mode
    )
      return // untouched since the index was written
    if (conflicted) remove.add(path)
    const r = await readOnce(rd, path, was)
    if (r.t === 'gone') {
      linked.add(path) // there a moment ago: moved or removed while the point was taken
      return void remove.add(path)
    }
    if (r.t === 'other') return
    if (r.t === 'linked') return void linked.add(path) // keeps its index entry
    if (!conflicted && r.id === was.sha && r.mode === was.mode) return // only touched
    todo.push({ path, was })
  })

  // untracked files that are not ignored
  const repos: string[] = []
  await eachChunk(
    o.untracked.filter((p) => p && !o.leftOut(p.replace(/\/$/, '').split('/').pop() ?? '') && !index.has(p)),
    256,
    signal,
    async (p) => {
      if (p.endsWith('/')) return void repos.push(p.slice(0, -1))
      const st = await lstat(fsPath(join(root, p)), { bigint: true }).catch(() => undefined)
      if (!st)
        linked.add(p) // listed, then gone or not to be looked at
      else if (typeOf(st)) todo.push({ path: p })
    },
  )
  stop()

  // the cap counts what would be stored: untracked and changed files, as before
  if (await o.overCap([...todo.map((t) => t.path), ...repos.map((r) => `${r}/`)])) return { tooLarge: true }

  // A repo inside the repo that has no commit cannot be recorded, and leaving it out would hide it: no point (as `git add` failed).
  const heads = new Map<string, string>()
  for (const r of repos) {
    stop()
    const h = await o.gitIn(join(root, r), 'rev-parse', '-q', '--verify', 'HEAD^{commit}')
    if (h.code !== 0 || !h.stdout)
      return { why: `a folder inside is a git repository with no commit: ${r}`, show: true }
    heads.set(r, h.stdout)
  }

  // Store the bytes: each file is read once here, never through a link (readOnce), and the loose object is written from
  // exactly those bytes into the repository's objects folder. Git never opens a file of ours or of the folder to store it.
  // --git-path objects resolves a linked objects folder to where it points; the common git dir does not, so the folder
  // is named here and checked below (a linked worktree's objects live in its common dir)
  const where = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (where.code !== 0 || !where.stdout) return { why: where.stderr || 'git rev-parse --git-common-dir failed' }
  const objDir = join(resolve(root, where.stdout), 'objects')
  // the same for the objects folder itself: a link there would send the bridge's writes elsewhere
  const od = await lstat(objDir).catch(() => undefined)
  if (!od || od.isSymbolicLink() || !od.isDirectory())
    return { why: 'the repository objects folder is not a plain folder', show: true }
  const stored = new Map<string, { mode: string; sha: string }>()
  for (let i = 0; i < todo.length; i += 500) {
    stop()
    const part = todo.slice(i, i + 500)
    const reads = await eachChunk(part, 16, signal, async (t) => ({ t, r: await readOnce(rd, t.path, t.was, objDir) }))
    for (const x of reads) {
      if (x.r.t === 'gone') {
        if (x.t.was) remove.add(x.t.path)
        linked.add(x.t.path)
      }
      if (x.r.t === 'linked') linked.add(x.t.path) // a tracked file keeps its index entry, an untracked one has none
      if (x.r.t === 'file' || x.r.t === 'link') stored.set(x.t.path, { mode: x.r.mode, sha: x.r.id })
    }
  }
  // The index is built whole into an empty one, entry by entry, with no stat data: a copy of the real index would hold
  // entries git thinks are racily clean, and writing it makes git read those files through their filters to compare them.
  const final = new Map<string, { mode: string; sha: string }>()
  for (const [path, list] of index) {
    const e = list.find((x) => x.stage === 0)
    if (e && list.length === 1 && !remove.has(path)) final.set(path, { mode: e.mode, sha: e.sha })
  }
  for (const p of remove) final.delete(p)
  for (const [p, sha] of moved) if (final.has(p)) final.set(p, { mode: MODE_GITLINK, sha })
  for (const [p, e] of stored) final.set(p, e)
  for (const [r, sha] of heads) final.set(r, { mode: MODE_GITLINK, sha })
  const lines = [...final].map(([p, e]) => `${e.mode} ${e.sha}\t${p}`)
  if (lines.length) {
    const u = await o.build(['update-index', '-z', '--index-info'], `${lines.join('\0')}\0`)
    if (u.code !== 0) return { why: u.stderr || 'git update-index failed' }
  }
  return linked.size ? { linked: [...linked].sort() } : {}
}
