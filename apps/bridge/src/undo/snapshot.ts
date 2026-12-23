// Undo points: what a folder looked like just before a turn ran, so the owner can put the files back later.
//
// A git folder gets a commit under refs/talos/undo/<thread>/<turn> (a fresh point: <turn>-r<hex>), built from a temporary index (GIT_INDEX_FILE): every
// file git would see, untracked ones included and ignored ones left out. Nothing the owner works with moves: HEAD, the
// branch, the real index, the stash and the reflog stay byte for byte as they were. A repo inside the repo (a submodule or
// an embedded clone) is kept as its commit id only, and an LFS file as its bytes (no filter of the repository ever runs).
//
// The refs are ordinary refs: `git push --mirror` (or a fetch of refs/*) carries them, and `git log --all` lists their
// commits. Both are accepted: the refs are what keep the saved files alive, so they cannot be hidden.
//
// A folder git ignores (it, or a folder above it, matches .gitignore, .git/info/exclude or core.excludesFile) would make
// a commit holding none of its files, so it is copied instead, like a folder outside git.
//
// Any other folder, or any folder when git is not on PATH, is copied under the undo store in the Talos home by snapshot-copy.ts
// (plain reads and writes from checked descriptors: a file with a second name is left out). A folder over the cap is not copied.
import { randomBytes } from 'node:crypto'
import { chmod, copyFile, lstat, mkdtemp, readdir, realpath, rename, rm, rmdir, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ensureDir } from '../fsutil.ts'
import { type AsyncRunResult, type RunAsync, runCommandAsync, withBytes } from '../run-command.ts'
import { gitDirAbove, hasRealGit } from '../talos-python.ts'
import { digestKey, type IgnoredStat, type Key, newBudget, statOf } from './ignored-digest.ts'
import { bytesToName, fsPath } from './names.ts'
import { type CopyResult, CopyStop, copyFolder, unlockTree } from './snapshot-copy.ts'
import { stageFolder } from './snapshot-stage.ts'

export type UndoState = 'ready' | 'not_saved' | 'too_large'
export type Snapshot =
  /**
   * `ignored`: every file git ignored in the folder when the point was taken, so a restore never takes such a file for a
   * new one. Undefined when git could not list them: then a restore offers no deletions.
   */
  | {
      state: 'ready'
      kind: 'git'
      root: string
      ref: string
      commit: string
      ignored?: string[]
      /** Each ignored file's [size, keyed content digest] then (ignored-digest.ts): one changed since may have left its old content in a new file. */
      ignoredStats?: Record<string, IgnoredStat>
      /** More ignored files than a point keeps, or a larger record: it is incomplete, so a restore offers no deletions. */
      ignoredIncomplete?: true
      /** Whole ignored folders the record left out to fit (no stats for their files): a restore warns, and never offers their files. */
      ignoredSkipped?: string[]
      /** Files left out because they have a second name or failed the read checks, by path from `root`. */
      linked?: string[]
    }
  | { state: 'ready'; kind: 'copy'; root: string; path: string; linked?: string[] }
  | { state: 'too_large'; kind: 'git' | 'copy'; root: string }
  | { state: 'not_saved'; kind: 'git' | 'copy'; root: string; why: string; show?: true }

/**
 * The ignored record a point keeps is at most this large in history.sqlite (about 2,000 files at this repo's ~130 bytes
 * each), with at most this many files: past either it keeps none and says so (incomplete), and offers no deletions.
 * Up to 50 points are kept per thread, so a thread's records stay under ~13 MB.
 */
export const IGNORED_MAX_BYTES = 256 * 1024
export const IGNORED_MAX_PATHS = 5_000
/** The one full listing a cap hit is grouped from: past this the record is incomplete (the old extreme case). */
const IGNORED_LIST_MAX_PATHS = 200_000
const IGNORED_LIST_MAX_BYTES = 64 * 1024 * 1024

/**
 * The ignored record as history.sqlite stores it (points.ts). Past the size cap, counted in UTF-8 bytes as stored, it
 * keeps no file and says so: never stored whole.
 */
export function ignoredJson(stats: Record<string, IgnoredStat>, incomplete: boolean, skipped: string[] = []): string {
  const whole = JSON.stringify({
    stats,
    ...(incomplete ? { incomplete: true } : {}),
    ...(skipped.length ? { skipped } : {}),
  })
  return Buffer.byteLength(whole) > IGNORED_MAX_BYTES ? JSON.stringify({ stats: {}, incomplete: true }) : whole
}

/** A copy is skipped when the folder holds more than this, and a git point when its new and changed files do. */
export const COPY_LIMITS = { bytes: 200 * 1024 * 1024, files: 20_000 }

export type SnapshotOpts = {
  folder: string
  thread: string
  turn: string
  /** A point of its own (a git ref `<turn>-r<hex>`, a copy folder `<thread>.r-<hex>`), so no earlier point of this turn (maybe still named by another message) is overwritten. */
  fresh?: boolean
  /** Where copies go: `paths(home).undo`. */
  undoDir: string
  /** The environment the commands run with (default the bridge's own). Its GIT_* variables are never passed on. */
  env?: Record<string, string | undefined>
  /** Kills the running command; the result is then not_saved. */
  signal?: AbortSignal
  limits?: Partial<typeof COPY_LIMITS>
  run?: RunAsync
  /** Tests only: runs after a file was looked at and before it is read (see snapshot-stage.ts). */
  beforeRead?: (path: string) => void | Promise<void>
  /** Tests only: where a descriptor points (default: the kernel's answer, see snapshot-stage.ts). */
  fdPath?: (fd: number) => string | undefined
  /** Tests only: the platform and open the file reads go through (see snapshot-stage.ts). */
  openSeams?: import('./snapshot-stage.ts').OpenSeams
  /** Tests only: the platform and descriptor lookup the copy's open checks use (snapshot-copy.ts). */
  platform?: NodeJS.Platform
  /** Tests only: the open of a file a copy point reads (snapshot-copy.ts openSrc). */
  copyOpen?: typeof import('node:fs/promises').open
  copyFdPath?: (fd: number) => Buffer | undefined
  /** Tests only: the clone call of a copy point (snapshot-copy.ts). */
  clone?: (fd: number, dest: Buffer) => void
  /** Tests only: the CPU a copy point decides clones by (snapshot-copy.ts arch). */
  arch?: string
  /** Tests only: loads the macOS clone call (snapshot-copy.ts cloneLoader). */
  cloneLoader?: () => ((fd: number, dest: Buffer) => void) | null
  /** Tests only: makes a copy with clones removable (snapshot-copy.ts unlock). */
  unlock?: (dir: Buffer) => Promise<void>
  /** Tests only: runs after the copy is written and before its names are compared (a point of kind copy). */
  afterCopy?: (part: string) => void | Promise<void>
  /** Tests only: runs after a file was looked at and before the copy opens it. */
  beforeOpen?: (path: Buffer) => void | Promise<void>
  /** Tests: their own memory of roots past the ignored cap, and clock (default the bridge's, and Date.now). */
  ignoredCache?: IgnoredCache
  /** Where trouble with the digest key is said (the bridge's log); default nowhere. */
  warn?: (msg: string, fields?: Record<string, unknown>) => void
  now?: () => number
}

/** Thread and message ids already fit a ref name; anything else is refused rather than escaped. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/

/** Never throws: anything that goes wrong is a not_saved point, so a turn is never held up by its undo point. */
export async function snapshotFolder(o: SnapshotOpts): Promise<Snapshot> {
  const root = resolve(o.folder)
  try {
    if (!SAFE_ID.test(o.thread) || !SAFE_ID.test(o.turn))
      return { state: 'not_saved', kind: 'copy', root, why: 'bad thread or turn id' }
    const run = o.run ?? runCommandAsync
    const env = cleanEnv(o.env ?? process.env)
    const top = await snapshotGitRoot(root, env, o.signal, run)
    if (o.signal?.aborted) return { state: 'not_saved', kind: 'copy', root, why: 'stopped' }
    if (top) return await gitSnapshot({ ...o, run: withBytes(run), env, top }) // names as bytes (names.ts)
    return await copySnapshot(o, root)
  } catch (e) {
    return { state: 'not_saved', kind: 'copy', root, why: (e as Error).message }
  }
}

const sig = (signal?: AbortSignal) => (signal ? { signal } : {})

/** The repository a snapshot would save, or undefined when the folder needs its own copy. */
export async function snapshotGitRoot(
  folder: string,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
  run: RunAsync = runCommandAsync,
): Promise<string | undefined> {
  const root = resolve(folder)
  // Avoid Apple's git stub (it opens an install dialog) and skip git entirely outside a working tree.
  if (!hasRealGit(env) || !gitDirAbove(root)) return undefined
  const top = await run(['git', 'rev-parse', '--show-toplevel'], root, { env, ...sig(signal) })
  if (signal?.aborted || top.code !== 0 || !top.stdout) return undefined
  return (await ignoredByGit(run, top.stdout, root, env, signal)) ? undefined : top.stdout
}

/** True when git ignores `folder` (inside the repo at `top`), itself or through a folder above it. */
async function ignoredByGit(
  run: RunAsync,
  top: string,
  folder: string,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<boolean> {
  const real = await realpath(folder)
  if (real === top) return false
  const rel = relative(top, real)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  // the trailing slash: a directory pattern (`sub/`) matches only a path git knows is a directory
  // ./ first: a folder named ":sub" is that name, never pathspec magic (check-ignore takes no --literal-pathspecs)
  const r = await run(['git', ...QUIET, 'check-ignore', '-q', '--', `./${rel}/`], top, { env, ...sig(signal) })
  return r.code === 0
}

/** The bridge's environment without GIT_* (a GIT_DIR or GIT_INDEX_FILE from whoever started the bridge would aim git elsewhere). */
export function cleanEnv(base: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(base)) if (!k.startsWith('GIT_')) out[k] = v
  return out
}

/**
 * Settings that would otherwise write outside the temporary index or run the owner's code: a split index makes
 * shared-index files in .git, a file system monitor starts a daemon, auto gc repacks, logAllRefUpdates=always gives our
 * ref a reflog, and hooks (post-index-change, reference-transaction) are the owner's scripts. No filter runs either: a
 * turn can write .git/config and .gitattributes, so nothing they name may become a command of the bridge. A point is made
 * by stageFolder (snapshot-stage.ts), which reads and hashes the folder itself and has git only store the bytes
 * (`hash-object --no-filters`), so a Git LFS file is stored as its bytes, not its pointer, and .git/lfs/objects is not
 * filled; a restore writes the bytes back as they were. No remote is ever used (protocol.allow=never, GIT_NO_LAZY_FETCH).
 */
export const QUIET = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.splitIndex=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'gc.auto=0',
  '-c',
  'core.logAllRefUpdates=false',
]

async function gitSnapshot(
  o: SnapshotOpts & { run: RunAsync; env: Record<string, string | undefined>; top: string },
): Promise<Snapshot> {
  const root = o.top
  const ref = `refs/talos/undo/${o.thread}/${o.turn}${o.fresh ? `-r${randomBytes(4).toString('hex')}` : ''}`
  const notSaved = (why: string): Snapshot => ({ state: 'not_saved', kind: 'git', root, why })
  let tmp: string | undefined
  const listing = new AbortController()
  const stopListing = () => listing.abort()
  if (o.signal?.aborted) listing.abort()
  o.signal?.addEventListener('abort', stopListing, { once: true })
  let ignoredP: Promise<IgnoredRecord | undefined> | undefined
  try {
    tmp = await mkdtemp(join(tmpdir(), 'talos-undo-'))
    const indexFile = join(tmp, 'index')
    const builtIndex = join(tmp, 'built') // what the point is built in: it starts empty, see stageFolder
    const env = {
      ...o.env,
      GIT_INDEX_FILE: indexFile,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1',
      GIT_AUTHOR_NAME: 'Talos',
      GIT_AUTHOR_EMAIL: 'talos@localhost',
      GIT_COMMITTER_NAME: 'Talos',
      GIT_COMMITTER_EMAIL: 'talos@localhost',
    }
    const git = async (...args: string[]): Promise<AsyncRunResult> => {
      if (o.signal?.aborted) return { code: 130, stdout: '', stderr: 'stopped' }
      return o.run(['git', ...QUIET, ...args], root, { env, ...sig(o.signal) })
    }
    // Start from a copy of the real index (asked for without GIT_INDEX_FILE, which --git-path would echo back): it keeps
    // tracked files that a .gitignore now matches, and unchanged files are not hashed again. The real one is only read.
    const realIndex = await o.run(
      ['git', ...QUIET, 'rev-parse', '--path-format=absolute', '--git-path', 'index'],
      root,
      {
        env: o.env,
        ...sig(o.signal),
      },
    )
    if (realIndex.code !== 0 || !realIndex.stdout) return notSaved(realIndex.stderr || 'git rev-parse failed')
    try {
      await copyIndex(realIndex.stdout, indexFile)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e // no index yet: start empty
    }
    // the ignored listing runs beside the steps below: it reads the temp index, which they only replace whole (git
    // writes an index to a lock file and renames it), and add stores no ignored file, so each version lists the same
    ignoredP = listIgnored(o, root, env, listing.signal).catch(() => undefined) // undefined: no record
    // The same cap as a copy, on what would newly be stored: untracked files that are not ignored, and tracked files whose
    // content or mode changed (a touched file with the same bytes counts for nothing, a deleted one adds no content). It is
    // measured before anything is written, so a point that is too large writes no object and no ref, and its temp index is
    // removed. Nothing here lets the repository pick a command (stageFolder): git only lists names and stores bytes.
    // in English, so a folder git could not open is read from its warning (it exits 0 and lists nothing under it)
    const listOthers = () =>
      o.run(['git', ...QUIET, 'ls-files', '-z', '--others', '--exclude-standard', '--no-directory'], root, {
        env: { ...env, LC_ALL: 'C' },
        ...sig(o.signal),
      })
    const untracked = await listOthers()
    if (untracked.code !== 0) return notSaved(untracked.stderr || 'git ls-files failed')
    const limits = { ...COPY_LIMITS, ...o.limits }
    const staged = await stageFolder({
      git: async (args, input) => {
        if (o.signal?.aborted) return { code: 130, stdout: '', stderr: 'stopped' }
        return o.run(['git', ...QUIET, ...args], root, {
          env,
          ...(input === undefined ? {} : { input }),
          ...sig(o.signal),
        })
      },
      build: async (args, input) => {
        if (o.signal?.aborted) return { code: 130, stdout: '', stderr: 'stopped' }
        return o.run(['git', ...QUIET, ...args], root, {
          env: { ...env, GIT_INDEX_FILE: builtIndex },
          ...(input === undefined ? {} : { input }),
          ...sig(o.signal),
        })
      },
      gitIn: (folder, ...args) =>
        o.run(['git', ...QUIET, ...args], folder, { env: { ...env, GIT_INDEX_FILE: undefined }, ...sig(o.signal) }),
      root,
      indexFile,
      untracked: untracked.stdout.split('\0').filter(Boolean),
      leftOut: (name) => leftOutOfPoint(name) || isRestoreTmpName(name),
      overCap: (names) => overCap(root, names, limits, o.signal),
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.beforeRead ? { beforeRead: o.beforeRead } : {}),
      ...(o.fdPath ? { fdPath: o.fdPath } : {}),
      ...(o.openSeams ? { openSeams: o.openSeams } : {}),
    })
    if (staged.tooLarge) return { state: 'too_large', kind: 'git', root }
    if (staged.why)
      return { state: 'not_saved', kind: 'git', root, why: staged.why, ...(staged.show ? { show: true as const } : {}) }
    // what appeared, or was renamed, while the point was taken is not in it; nor is anything in a folder git cannot open
    const again = await listOthers()
    if (again.code !== 0) return notSaved(again.stderr || 'git ls-files failed')
    const first = new Set(untracked.stdout.split('\0'))
    const left = [
      ...new Set([
        ...(staged.linked ?? []),
        ...again.stdout.split('\0').filter((p) => ownNames(p) && !first.has(p)),
        ...[...`${untracked.stderr}\n${again.stderr}`.matchAll(UNOPENED)].map((m) => m[1] as string),
      ]),
    ].sort()
    const tree = await o.run(['git', ...QUIET, 'write-tree'], root, {
      env: { ...env, GIT_INDEX_FILE: builtIndex },
      ...sig(o.signal),
    })
    if (tree.code !== 0) return notSaved(tree.stderr || 'git write-tree failed')
    const head = await git('rev-parse', '-q', '--verify', 'HEAD^{commit}')
    const parent = head.code === 0 && head.stdout ? ['-p', head.stdout] : [] // no commit yet: a commit with no parent
    const commit = await git('commit-tree', '--no-gpg-sign', ...parent, '-m', `Talos undo point ${o.turn}`, tree.stdout)
    if (commit.code !== 0) return notSaved(commit.stderr || 'git commit-tree failed')
    const rec = await ignoredP
    const keepIgnored = rec && !rec.incomplete ? rec : undefined
    const upd = await git('update-ref', ref, commit.stdout)
    if (upd.code !== 0) return notSaved(upd.stderr || 'git update-ref failed')
    return {
      state: 'ready',
      kind: 'git',
      root,
      ref,
      commit: commit.stdout,
      ...(left.length ? { linked: left } : {}),
      ...(keepIgnored
        ? {
            ignored: keepIgnored.paths,
            ignoredStats: keepIgnored.stats,
            ...(keepIgnored.skipped?.length ? { ignoredSkipped: keepIgnored.skipped } : {}),
          }
        : {}),
      ...(rec?.incomplete ? { ignored: [], ignoredStats: {}, ignoredIncomplete: true as const } : {}),
    }
  } catch (e) {
    return notSaved((e as Error).message)
  } finally {
    // a point that ended early stops its listing, which reads the temp index, before that index is removed
    listing.abort()
    o.signal?.removeEventListener('abort', stopListing)
    await ignoredP?.catch(() => undefined)
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** git's warning for a folder it could not list (ls-files still exits 0). */
const UNOPENED = /could not open directory '(.*)'/g

/** Roots whose last listing ran past either cap, with when and their top ignored folders' mtimes then. */
export type IgnoredCache = Map<string, { at: number; dirs: Record<string, number> }>
const IGNORED_CACHE: IgnoredCache = new Map()
/** A root marked incomplete from memory is listed again after this long, in case it shrank under the cap. */
export const IGNORED_RELIST_MS = 60 * 60 * 1000

type IgnoredRecord = {
  paths: string[]
  stats: Record<string, IgnoredStat>
  incomplete: boolean
  /** Whole ignored folders left out of the record because it would not fit (their files have no stats). */
  skipped?: string[]
}

/** The names a listing is about: a restore's own probe and temp files are nobody's. */
const ownNames = (p: string) => {
  const name = p.split('/').pop() ?? ''
  return !!p && !leftOutOfPoint(name) && !isRestoreTmpName(name)
}

/** [size, digest] of each file now (the digest only within ignored-digest.ts's bounds). `gone`: one was gone while listed, so its state then is not known. */
async function statAll(root: string, paths: string[], signal: AbortSignal, key: Key | undefined) {
  const stats: Record<string, IgnoredStat> = Object.create(null) // a file named __proto__ is a key too
  const budget = newBudget()
  let gone = false
  for (let i = 0; i < paths.length && !gone; i += 256)
    await Promise.all(
      paths.slice(i, i + 256).map(async (p) => {
        const st = await lstat(fsPath(join(root, p))).catch(() => undefined)
        if (st) stats[p] = await statOf(key, join(root, p), st, budget)
        else gone = true
      }),
    )
  return { stats, gone: gone || signal.aborted }
}

const recordBytes = (stats: Record<string, IgnoredStat>, skipped: string[]) =>
  Buffer.byteLength(JSON.stringify({ stats, skipped }))

/**
 * Every file git ignores here now (.env, build/sub/secret), one by one, with its mtime and size: a later restore must
 * never take one of these for a new file, even when the turn un-ignored, renamed or copied it, at any depth, and an
 * ignored file changed since may have left its old content in a new one (cp .env .env.bak, then an edit). Past a cap
 * the record drops whole ignored folders, the biggest first, until the rest fits (`skipped`): every other ignored file
 * keeps its stats, so the same checks still run on them. Only when even that does not fit, or git lists an ignored repo
 * inside the repo as one folder (`dir/`), is the record incomplete and no new file is offered. A root that was past the
 * caps last time, whose top ignored folders have not changed, is incomplete again without listing (at most an hour).
 * Undefined when git could not list them.
 */
async function listIgnored(
  o: SnapshotOpts & { run: RunAsync },
  root: string,
  env: Record<string, string | undefined>,
  signal: AbortSignal,
): Promise<IgnoredRecord | undefined> {
  const cache = o.ignoredCache ?? IGNORED_CACHE
  const now = (o.now ?? Date.now)()
  const incomplete: IgnoredRecord = { paths: [], stats: {}, incomplete: true }
  const known = cache.get(root)
  if (known && now - known.at < IGNORED_RELIST_MS && (await sameTimes(root, known.dirs))) return incomplete
  const remember = async (names: string[]) => {
    cache.set(root, { at: now, dirs: await topTimes(root, names) })
    return incomplete
  }
  const ign = await o.run(
    ['git', ...QUIET, 'ls-files', '-z', '--others', '-i', '--exclude-standard', '--no-directory'],
    root,
    {
      env: { ...env, LC_ALL: 'C' },
      signal,
      stopAt: { nuls: IGNORED_MAX_PATHS, bytes: IGNORED_MAX_BYTES },
    },
  )
  // an ignored folder git cannot open holds files no record names: no record
  if (ign.code !== 0 || signal.aborted || ign.stderr.match(UNOPENED)) return undefined
  const listed = ign.stdout.split('\0').filter(ownNames)
  if (ign.stopped || listed.length > IGNORED_MAX_PATHS || ign.stdout.length > IGNORED_MAX_BYTES)
    return await pastCap(o, root, env, signal, remember, listed)
  cache.delete(root)
  if (listed.some((p) => p.endsWith('/'))) return incomplete
  const { stats, gone } = await statAll(root, listed, signal, await digestKey(o.undoDir, true, o.warn))
  if (signal.aborted) return undefined
  if (gone) return incomplete
  // the record as it is stored: past the size cap, the biggest folders go
  if (recordBytes(stats, []) > IGNORED_MAX_BYTES) return await pastCap(o, root, env, signal, remember, listed)
  return { paths: listed, stats, incomplete: false }
}

/**
 * The record when there are more ignored files than it keeps: git's folder-level listing names the ignored folders
 * whole and every other ignored file; the folders are counted, and the biggest are dropped (`skipped`) until what is
 * left fits. Any trouble here, or still too big, is the incomplete record (remembered, as before).
 */
async function pastCap(
  o: SnapshotOpts & { run: RunAsync },
  root: string,
  env: Record<string, string | undefined>,
  signal: AbortSignal,
  remember: (names: string[]) => Promise<IgnoredRecord>,
  seen: string[],
): Promise<IgnoredRecord | undefined> {
  const stop = { nuls: IGNORED_MAX_PATHS, bytes: IGNORED_MAX_BYTES }
  const base = ['git', ...QUIET, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard']
  const top = await o.run([...base, '--directory'], root, { env, signal, stopAt: stop })
  if (signal.aborted) return undefined
  if (top.code !== 0 || top.stopped) return await remember(seen)
  const entries = top.stdout.split('\0').filter(ownNames)
  const files = entries.filter((p) => !p.endsWith('/'))
  const dirs = entries.filter((p) => p.endsWith('/'))
  const budget = IGNORED_MAX_PATHS - files.length
  if (budget < 0) return await remember(entries)
  // ONE full listing, grouped under the folders in memory: the number of git calls does not grow with the folders. A
  // folder with more files than the budget left, or one that holds a repo of its own, is too big to keep
  const all = await o.run([...base, '--no-directory'], root, {
    env,
    signal,
    stopAt: { nuls: IGNORED_LIST_MAX_PATHS, bytes: IGNORED_LIST_MAX_BYTES },
  })
  if (signal.aborted) return undefined
  if (all.code !== 0 || all.stopped) return await remember(entries)
  const dirSet = new Set(dirs)
  const inside = new Map<string, string[] | undefined>(dirs.map((d) => [d, []]))
  for (const p of all.stdout.split('\0').filter(ownNames)) {
    // the topmost ancestor the folder-level listing named is the folder it belongs to
    for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) {
      const d = p.slice(0, i + 1)
      if (!dirSet.has(d)) continue
      const list = inside.get(d)
      if (list && !p.endsWith('/')) list.push(p)
      else inside.set(d, undefined)
      break
    }
  }
  for (const [d, list] of inside) if (list && list.length > budget) inside.set(d, undefined)
  const skipped: string[] = []
  const kept: string[] = []
  let used = 0
  for (const d of [...dirs].sort((a, b) => (inside.get(a)?.length ?? Infinity) - (inside.get(b)?.length ?? Infinity))) {
    const names = inside.get(d)
    if (names && used + names.length <= budget) {
      kept.push(d)
      used += names.length
    } else skipped.push(d)
  }
  const paths = [...files, ...kept.flatMap((d) => inside.get(d) ?? [])]
  const { stats, gone } = await statAll(root, paths, signal, await digestKey(o.undoDir, true, o.warn))
  if (signal.aborted) return undefined
  if (gone) return await remember(entries)
  // still past the size cap: the biggest kept folder goes too, until it fits
  const bySize = [...kept].sort((a, b) => (inside.get(b)?.length ?? 0) - (inside.get(a)?.length ?? 0))
  while (recordBytes(stats, skipped) > IGNORED_MAX_BYTES && bySize.length) {
    const d = bySize.shift() as string
    for (const p of inside.get(d) ?? []) delete stats[p]
    skipped.push(d)
  }
  if (recordBytes(stats, skipped) > IGNORED_MAX_BYTES) return await remember(entries)
  return { paths: Object.keys(stats), stats, incomplete: false, skipped }
}

/** The mtimes of the root and of the top folders the listed paths sit in (`node_modules` for node_modules/a/b.js). */
async function topTimes(root: string, listed: string[]): Promise<Record<string, number>> {
  // the root itself too ('' ), so files past a cap that sit right in it are seen to change
  const tops = new Set(['', ...listed.filter((p) => p.includes('/')).map((p) => p.slice(0, p.indexOf('/')))])
  const out: Record<string, number> = {}
  for (const d of tops) {
    const st = await lstat(fsPath(join(root, d))).catch(() => undefined)
    if (st) out[d] = st.mtimeMs
  }
  return out
}

async function sameTimes(root: string, dirs: Record<string, number>): Promise<boolean> {
  for (const [d, t] of Object.entries(dirs)) {
    const st = await lstat(fsPath(join(root, d))).catch(() => undefined)
    if (st?.mtimeMs !== t) return false
  }
  return true
}

/** True when the listed files (relative to `root`) hold more than the limits. A file that vanished counts as nothing. */
async function overCap(root: string, names: string[], limits: typeof COPY_LIMITS, signal?: AbortSignal) {
  if (names.length > limits.files) return true
  let bytes = 0
  for (let i = 0; i < names.length; i += 256) {
    if (signal?.aborted) throw new Error('stopped')
    const sizes = await Promise.all(
      names.slice(i, i + 256).map((n) =>
        lstat(fsPath(join(root, n))).then(
          (st) => (st.isFile() ? st.size : 0),
          () => 0,
        ),
      ),
    )
    for (const sz of sizes) bytes += sz
    if (bytes > limits.bytes) return true
  }
  return false
}

// for folders only: a file's real path goes through realFileSync (real-file.ts), as realpath can name a hard-linked file by another of its names
/** The real path of `p`, or of its nearest folder that exists with the rest appended (the store may not exist yet). */
export async function realpathOrAncestor(p: string): Promise<string> {
  const abs = resolve(p)
  try {
    return await realpath(abs)
  } catch {
    const up = dirname(abs)
    return up === abs ? abs : join(await realpathOrAncestor(up), abs.slice(up.length))
  }
}

/**
 * Copies a git index and keeps its modification time. Git trusts an entry whose file is no newer than the index (the
 * racy-git rule): a copy stamped now would make an edit made in the same second as the real index look unchanged.
 */
export async function copyIndex(from: string, to: string): Promise<void> {
  await copyFile(from, to)
  const st = await stat(from)
  await utimes(to, st.atime, st.mtime)
}

/**
 * The name of restore.ts's birth-time probe file. A point never keeps one (it may be caught while it exists, for a few
 * ms), so a later undo never brings one back, and a restore never lists one as a file of the owner's.
 */
export const PROBE_PREFIX = '.talos-undo-probe-'
export const PROBE_BYTES = 8
const PROBE_HEX = '[0-9a-f]'.repeat(PROBE_BYTES * 2)
const PROBE_NAME = new RegExp(`^${PROBE_PREFIX.replaceAll('.', '\\.')}${PROBE_HEX}(-moved)?$`, 'u')
/** A fresh probe name: the prefix and a random token no owner file carries by chance. The probe renames it to `<name>-moved`. */
export const newProbeName = (): string => `${PROBE_PREFIX}${randomBytes(PROBE_BYTES).toString('hex')}`
/**
 * Whether `name` is a probe file Talos made: the exact generated shape, never just the prefix, so an owner's own
 * `.talos-undo-probe-notes.txt` is an ordinary file (kept in a point, never offered for deletion).
 */
export const isProbeName = (name: string): boolean => PROBE_NAME.test(name)
/** A restore's temp file, written next to the file it puts back: one a kill leaves behind is nobody's file. */
export const RESTORE_TMP_PREFIX = '.talos-restore-'
export const RESTORE_TMP_BYTES = 6
const RESTORE_TMP_HEX = '[0-9a-f]'.repeat(RESTORE_TMP_BYTES * 2)
const RESTORE_TMP_SUFFIX = new RegExp(`^${RESTORE_TMP_HEX}$`, 'u')
export const isRestoreTmpName = (name: string): boolean =>
  name.startsWith(RESTORE_TMP_PREFIX) && RESTORE_TMP_SUFFIX.test(name.slice(RESTORE_TMP_PREFIX.length))
/**
 * The probe the first versions wrote: the prefix, the writer's process id in decimal, a dash and 12 hex digits (and `-moved`
 * after its rename). A leftover of that exact shape is no owner's file, so a point does not keep it, and the restore planners
 * leave it out of what they list (leftOutOfPoint). That only narrows a plan: nothing is deleted because of this name.
 */
const OLD_PROBE_NAME = new RegExp(`^${PROBE_PREFIX.replaceAll('.', '\\.')}[0-9]{1,10}-[0-9a-f]{12}(-moved)?$`, 'u')
export const isOldProbeName = (name: string): boolean => OLD_PROBE_NAME.test(name)
/** What a point leaves out at the top of a folder or among the ignored files: a current probe, or a leftover of the old shape. */
export const leftOutOfPoint = (name: string): boolean => isProbeName(name) || isOldProbeName(name)
/** True when `p` is `dir` or anywhere under it. */
export const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep)

/** True when the folder holds more than the limits. Stops counting as soon as it knows. */
async function overLimits(folder: string, limits: typeof COPY_LIMITS, signal?: AbortSignal): Promise<boolean> {
  let files = 0
  let bytes = 0
  const stack = [Buffer.from(folder)]
  while (stack.length) {
    if (signal?.aborted) throw new Error('stopped')
    const dir = stack.pop() as Buffer
    // names as bytes: a name that is not valid text must be looked at as the file system spelled it
    for (const raw of await readdir(dir, { encoding: 'buffer' })) {
      const p = Buffer.concat([dir, Buffer.from('/'), Buffer.from(raw)])
      const st = await lstat(p).catch(() => undefined)
      if (st?.isDirectory()) {
        stack.push(p)
        continue
      }
      files++
      if (st?.isFile()) bytes += st.size
      if (files > limits.files || bytes > limits.bytes) return true
    }
  }
  return false
}

/** Why a copy point was not saved: its copy did not hold exactly the folder's names (card.ts says so). */
export const NAMES_DIFFER = 'names_differ'

/**
 * Every name under `dir`, as the bytes the file system gave, a folder's own entries after it. A link is a name, never
 * followed. A restore's probe file at the top is left out (the copy drops it).
 */
async function namesOf(dir: string): Promise<Set<string>> {
  const out = new Set<string>()
  const walk = async (rel: Buffer) => {
    const at = rel.length ? Buffer.concat([Buffer.from(dir), Buffer.from('/'), rel]) : Buffer.from(dir)
    // names as bytes (Bun gives no Dirent name with a buffer encoding, so each is lstat'd for its kind)
    // (Bun hands back plain Uint8Arrays: made Buffers, so they decode and print as bytes)
    for (const raw of await readdir(at, { encoding: 'buffer' })) {
      const name = Buffer.from(raw)
      const text = name.toString('utf8')
      // a restore's own temp file, left by a crash, is nobody's file at any depth (the copy drops it)
      if ((!rel.length && leftOutOfPoint(text)) || isRestoreTmpName(text)) continue
      const p = rel.length ? Buffer.concat([rel, Buffer.from('/'), name]) : name
      out.add(p.toString('hex'))
      // a name gone since its folder was read is still a name (the compare then fails on it), never a folder to walk
      const st = await lstat(Buffer.concat([at, Buffer.from('/'), name])).catch(() => undefined)
      if (st?.isDirectory()) await walk(p)
    }
  }
  await walk(Buffer.alloc(0))
  return out
}

async function sameNames(a: string, b: string, omit: Set<string> = new Set()): Promise<boolean> {
  const [x, y] = await Promise.all([namesOf(a), namesOf(b)])
  for (const h of omit) x.delete(h) // the names left out of the copy on purpose (a second name elsewhere)
  return x.size === y.size && [...x].every((n) => y.has(n))
}

/** A copy (partial, or expired and validated by the caller) can hold modes that prevent its removal. Only directories inside it change mode, found with lstat, so a link is never followed. */
export async function discardPartialCopy(part: string): Promise<void> {
  try {
    await rm(part, { recursive: true, force: true })
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    // Bun reports a read-only folder it could not empty as ENOTEMPTY, Node as EACCES or EPERM
    if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw e
    // a clone can keep a locked flag or a deny-delete ACL from its file (macOS)
    if (process.platform === 'darwin') await unlockTree(part).catch(() => undefined)
    const makeRemovable = async (path: string): Promise<void> => {
      const info = await lstat(path)
      if (!info.isDirectory()) return
      if ((info.mode & 0o700) !== 0o700) await chmod(path, info.mode | 0o700)
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) await makeRemovable(join(path, entry.name))
      }
    }
    await makeRemovable(part)
    await rm(part, { recursive: true, force: true })
  }
}

/**
 * Clears a finished copy (validated by the caller). It goes off its name first, in one step: a removal cut off half way (a
 * restart, a crash) must never leave a point's name on half a copy, because a restore takes every file the copy lacks for a new
 * one. From then on it has a half-made copy's name, which is never a point, so what cannot be removed now is left to the
 * start-up sweep (points.ts sweepFreshCopies). Throws only when the rename fails: the copy is then whole and still in its place.
 */
export async function discardCopy(copy: string): Promise<void> {
  const going = `${copy}.part-${randomBytes(4).toString('hex')}`
  await rename(copy, going)
  await discardPartialCopy(going).catch(() => undefined)
}

async function copySnapshot(o: SnapshotOpts, folder: string): Promise<Snapshot> {
  // a fresh copy lives in <thread>.r-<hex>/<turn>: still two levels under the store, and the dot keeps it apart from thread ids
  const threadDir = o.fresh ? `${o.thread}.r-${randomBytes(4).toString('hex')}` : o.thread
  const s = await copyInto(o, folder, threadDir)
  // a fresh copy that did not come out leaves no folder of its own behind (rmdir refuses one that holds anything)
  if (o.fresh && s.state !== 'ready') await rmdir(join(o.undoDir, threadDir)).catch(() => undefined)
  return s
}

async function copyInto(o: SnapshotOpts, folder: string, threadDir: string): Promise<Snapshot> {
  let root = folder
  let part: string | undefined
  const notSaved = (why: string): Snapshot => ({ state: 'not_saved', kind: 'copy', root, why })
  try {
    root = await realpath(folder)
    const store = await realpathOrAncestor(o.undoDir)
    if (inside(store, root) || inside(root, store)) return notSaved('the folder holds, or is in, the undo store')
    if (await overLimits(root, { ...COPY_LIMITS, ...o.limits }, o.signal))
      return { state: 'too_large', kind: 'copy', root }
    ensureDir(o.undoDir)
    ensureDir(join(o.undoDir, threadDir))
    const dest = join(o.undoDir, threadDir, o.turn)
    part = `${dest}.part-${randomBytes(4).toString('hex')}`
    let made: CopyResult
    try {
      made = await copyFolder(root, part, {
        ...(o.signal ? { signal: o.signal } : {}),
        limits: { ...COPY_LIMITS, ...o.limits },
        leftOutTop: leftOutOfPoint,
        isTmp: isRestoreTmpName,
        ...(o.beforeOpen ? { beforeOpen: o.beforeOpen } : {}),
        ...(o.copyOpen ? { openSrc: o.copyOpen } : {}),
        ...(o.platform ? { platform: o.platform } : {}),
        ...(o.copyFdPath ? { fdPath: o.copyFdPath } : {}),
        ...(o.clone ? { clone: o.clone } : {}),
        ...(o.unlock ? { unlock: o.unlock } : {}),
        ...(o.cloneLoader ? { cloneLoader: o.cloneLoader } : {}),
        ...(o.arch ? { arch: o.arch } : {}),
        env: o.env ?? process.env,
      })
    } catch (e) {
      await discardPartialCopy(part)
      if (o.signal?.aborted) return notSaved('stopped')
      if (e instanceof CopyStop)
        return e.kind === 'too_large' ? { state: 'too_large', kind: 'copy', root } : notSaved(NAMES_DIFFER)
      throw e
    }
    await o.afterCopy?.(part)
    // the copy must hold exactly the folder's names (less the ones left out on purpose), byte for byte: a case-insensitive
    // undo store keeps one of A.txt and a.txt, and a name made after the walk is not in the copy. Not trusted, so not saved
    const same = await sameNames(root, part, new Set(made.omitted.map((p) => p.toString('hex')))).catch(() => undefined)
    if (same !== true) {
      await discardPartialCopy(part)
      return notSaved(same === false ? NAMES_DIFFER : 'the names could not be compared')
    }
    // an earlier copy of this turn: another message's row may still name it, so it too is there whole or not at all
    if (await lstat(dest).catch(() => undefined)) await discardCopy(dest)
    await rename(part, dest)
    return {
      state: 'ready',
      kind: 'copy',
      root,
      path: dest,
      ...(made.left.length ? { linked: made.left.map((p) => bytesToName(p)).sort() } : {}),
    }
  } catch (e) {
    const why = (e as Error).message
    if (part) {
      try {
        await discardPartialCopy(part)
      } catch (cleanup) {
        return notSaved(`${why}. Could not remove the partial copy: ${(cleanup as Error).message}`)
      }
    }
    return notSaved(why)
  }
}
