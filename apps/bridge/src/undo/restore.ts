// Restore: put a folder back the way its undo point saw it (snapshot.ts). Only the files: the conversation keeps going.
//
// planRestore says what would change. `rewrite`: files the point has that now differ. `recreate`: files the point has
// that are gone. `extra`: files that are new since the point; they are only listed (the card shows them), and
// applyRestore deletes just the ones the owner approved, by exact path. `blocked`: files that cannot come back because
// something new is in their way (a folder where the file was, a file or a link where its folder was); nothing in the
// way is ever cleared, so they are listed instead. Ignored files (like .env) are neither restored nor listed: a git
// point never held them. A git point is of the whole repo, so a restore undoes the repo, not only the session's
// subfolder.
//
// A git point is checked out through a temporary index (a copy of the real one, moved to the point's tree with
// read-tree -m, so unchanged files are not read again), and checkout-index writes only the paths that changed. HEAD, the
// branch, the real index, the stash and the reflog never move. Files outside a sparse checkout stay out. A folder in
// the middle of a rebase, merge, cherry-pick, revert or bisect is refused: the owner finishes or aborts that first. A
// copy point is copied back file by file, its mode included. Nothing is ever written or deleted through a link to a
// folder. applyRestore plans again itself, so what it does is judged on the folder as it is now, not as the card saw it.
import { randomBytes } from 'node:crypto'
import { existsSync, constants as fsConstants } from 'node:fs'
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { IN_PROGRESS } from '../git-in-progress.ts'
import { type AsyncRunResult, type RunAsync, runCommandAsync, withBytes } from '../run-command.ts'
import { hasRealGit } from '../talos-python.ts'
import { fsTypeOf, PROVEN_FS } from './fs-type.ts'
import { compareToRecord, digestKey, type IgnoredStat, newBudget } from './ignored-digest.ts'
import { bytesToName, fsPath } from './names.ts'
import type { NotHeld } from './not-undone.ts'
import { readIgnored, type UndoPointRow } from './points.ts'
import {
  cleanEnv,
  copyIndex,
  isRestoreTmpName,
  leftOutOfPoint,
  newProbeName,
  QUIET,
  RESTORE_TMP_BYTES,
  RESTORE_TMP_PREFIX,
  realpathOrAncestor,
} from './snapshot.ts'

export type RestoreOpts = {
  undoDir: string
  env?: Record<string, string | undefined>
  run?: RunAsync
} & RestoreSeams

/**
 * Test seams: a file's birth time (ms), a path's device, the probe of one folder, and the memory of failed probe answers per
 * device (default the bridge's own, and Date.now).
 */
export type RestoreSeams = {
  birthOf?: (path: string) => Promise<number | undefined>
  devOf?: (path: string) => Promise<number>
  probe?: (dir: string) => Promise<boolean>
  /** The name of the file system holding a folder (fs-type.ts); undefined when it cannot be told. */
  fsTypeOf?: (path: string) => Promise<string | undefined>
  trustCache?: TrustCache
  now?: () => number
}

/**
 * The one switch for deleting files in an undo. Off: no undo removes a file or a folder, whatever the plan, the card or the
 * owner's list says, because a point can miss a file without knowing it and nothing keeps what is deleted (#2182). It goes
 * back on when a deleted file is kept somewhere first (#2186). Only tests set it.
 */
export const UNDO_DELETES = { on: false }

export type RestorePlan =
  | {
      ok: true
      kind: 'git' | 'copy'
      root: string
      rewrite: string[]
      recreate: string[]
      /** New since the point: the only files ever offered for deletion. */
      extra: string[]
      blocked: string[]
      /**
       * Folders (a copy point only) that cannot be read now, so nothing under them can be compared, written or deleted: each
       * is left as it is, and the card and the result name them. Never offered for deletion.
       */
      unreadable: string[]
      /** Not tracked and not ignored now, but there before (git ignored them then) or not provably new: never deleted. */
      leftInPlace: string[]
      /** Files the point never saved because they have a second name: never rewritten, recreated or offered for deletion. */
      notSaved?: string[]
      /**
       * Repos of their own inside the repo (a git point only): kept as their commit id, or not at all (cloned since, or ignored),
       * so no change in one is seen or put back. `nestedUnknown`: git could not list them all.
       */
      nested?: string[]
      nestedUnknown?: true
      /**
       * Why nothing is offered for deletion, when nothing is: no record of what was ignored then; an ignored file from
       * then is gone now (its content may be in a new file); or this folder keeps no birth times Talos can trust.
       */
      noDeletes?:
        | { why: 'no_record' }
        | { why: 'incomplete' }
        | { why: 'ignored_gone'; example: string }
        | { why: 'unprovable' }
        | { why: 'fs_unproven'; fs: string }
        | { why: 'not_saved_all' }
        | { why: 'old_point' }
        | { why: 'off' }
      /**
       * Set when the point's record of ignored files was past its cap (more files or bytes than a point keeps): the new files
       * offered are still those whose birth time proves them new, but Talos could not rule out that one is an ignored file's
       * copy, so the owner is warned. Any other incomplete record (a repo inside the repo, an older form) still offers none.
       */
      warning?: { why: 'incomplete' }
    }
  | { ok: false; why: string }

export type RestoreDone =
  | {
      ok: true
      rewritten: string[]
      recreated: string[]
      deleted: string[]
      kept: string[]
      blocked: string[]
      /** Folders that could not be read (see the plan): left as they are. */
      unreadable: string[]
      /** Files a copy could not put back: each is untouched, as it was. */
      failed: string[]
      /** Approved new files that could not be deleted: they stay. */
      notDeleted: string[]
      /** What the point never held, from the plan: left as it is, and named with the result. */
      nested?: string[]
      nestedUnknown?: true
      notSaved?: string[]
    }
  /** `partial`: some files may already have been written (the owner checks the folder): `mayHaveChanged` lists them. */
  | { ok: false; why: string; partial?: true; mayHaveChanged?: string[] }

/** A git call can be slow on a big repo; a restore the owner is waiting on still gets an end. */
const GIT_TIMEOUT_MS = 60_000

type Point = Pick<
  UndoPointRow,
  'kind' | 'root' | 'ref' | 'commit_id' | 'path' | 'state' | 'thread_id' | 'turn' | 'ignored_json' | 'created_at'
> & { linked_json?: string | null; omits_recorded?: number | null }
type Plan = Extract<RestorePlan, { ok: true }>

const FOLDER_MOVED = 'The folder now leads to another place than when this undo point was made.'

/**
 * Is the point's folder, or a folder above it, a link now? A point names its folder by its real path, so none was then, and
 * what is at the other end was never saved: nothing is written there. Asked of each folder on the way instead of comparing
 * real paths as text, which a volume that folds case can spell another way.
 */
async function elsewhere(row: Point): Promise<boolean> {
  for (let p = row.root; p !== dirname(p); p = dirname(p)) if ((await lstat(fsPath(p))).isSymbolicLink()) return true
  return false
}

export async function planRestore(row: Point, o: RestoreOpts): Promise<RestorePlan> {
  try {
    if (row.state !== 'ready') return { ok: false, why: 'This message has no undo point.' }
    if (!existsSync(row.root)) return { ok: false, why: 'The folder is not there any more.' }
    if (await elsewhere(row)) return { ok: false, why: FOLDER_MOVED }
    return row.kind === 'git'
      ? await withGit(row, o, (g) => gitPlan(g, ignoredThen(row), row.created_at, o, linkedOf(row), keepAll(row)))
      : await copyPlan(row, o)
  } catch (e) {
    return { ok: false, why: (e as Error).message }
  }
}

export async function applyRestore(row: Point, o: RestoreOpts & { deletes: readonly string[] }): Promise<RestoreDone> {
  try {
    if (row.state !== 'ready') return { ok: false, why: 'This message has no undo point.' }
    if (!existsSync(row.root)) return { ok: false, why: 'The folder is not there any more.' }
    if (await elsewhere(row)) return { ok: false, why: FOLDER_MOVED }
    if (row.kind === 'git')
      return await withGit(row, o, async (g): Promise<RestoreDone> => {
        const busy = await inProgress(g)
        if (busy) return { ok: false, why: `The folder is in the middle of ${busy}. Finish or abort it first.` }
        const plan = await gitPlan(g, ignoredThen(row), row.created_at, o, linkedOf(row), keepAll(row))
        if (!plan.ok) return plan
        const paths = [...plan.rewrite, ...plan.recreate]
        if (paths.length) {
          const r = await g.git(['checkout-index', '-f', '-z', '--stdin'], `${paths.join('\0')}\0`)
          // it writes as it goes: a failure may come after some files are already back
          if (r.code !== 0)
            return {
              ok: false,
              partial: true,
              mayHaveChanged: paths,
              why: `The restore stopped partway: check the folder. (${(r.stderr || 'git checkout-index failed').slice(0, 200)})`,
            }
        }
        // the files are already rewritten: anything that throws from here on is a partial restore
        const removed = await removeApproved(plan, o.deletes, paths).catch(() => undefined)
        if (!removed)
          return {
            ok: false,
            partial: true,
            mayHaveChanged: paths,
            why: 'The restore stopped partway: check the folder.',
          }
        return {
          ok: true,
          rewritten: plan.rewrite,
          recreated: plan.recreate,
          blocked: plan.blocked,
          unreadable: plan.unreadable,
          ...removed,
          ...notHeld(plan),
          failed: [], // a git checkout writes all its files or fails as a whole
        }
      })
    const plan = await copyPlan(row, o)
    if (!plan.ok) return plan
    const copy = await realpathOrAncestor(row.path as string)
    const failed: string[] = []
    const put: string[] = []
    // folders the point had that are gone now: copyBack makes them again (with the umask's mode), so each gets its saved
    // mode once the files are in. A folder that is still there is never touched.
    const missingDirs = await goneDirs(copy, plan.root)
    // folders the point had: an approved delete never takes one of them, even when it leaves it empty. Read before
    // anything is written, so a failure here is a clean refusal, not a partial restore.
    const savedDirs = new Set((await listTree(copy)).dirs.keys())
    // names that were one file in the point (hard links, which the copy keeps): the first of a group is copied back, the
    // others of it that this plan restores are linked to that one, so they are one file again
    const ids = await linkIds(copy)
    const first = new Map<string, string>()
    for (const p of [...plan.rewrite, ...plan.recreate]) {
      try {
        const id = ids.get(p)
        const anchor = id === undefined ? undefined : first.get(id)
        if (anchor === undefined || !(await linkBack(plan.root, anchor, p))) {
          await copyBack(join(copy, p), plan.root, p)
          if (id !== undefined) first.set(id, p)
        }
        put.push(p)
      } catch {
        failed.push(p) // the others still come back: a half-done restore says exactly what it did
      }
    }
    await restoreDirModes(plan.root, missingDirs)
    // the files are already copied back: anything that throws from here on is a partial restore
    const removed = await removeApproved(plan, o.deletes, put, savedDirs).catch(() => undefined)
    if (!removed)
      return { ok: false, partial: true, mayHaveChanged: put, why: 'The restore stopped partway: check the folder.' }
    return {
      ok: true,
      rewritten: plan.rewrite.filter((p) => put.includes(p)),
      recreated: plan.recreate.filter((p) => put.includes(p)),
      blocked: plan.blocked,
      unreadable: plan.unreadable,
      ...removed,
      ...notHeld(plan),
      failed,
    }
  } catch (e) {
    return { ok: false, why: (e as Error).message }
  }
}

/** What the plan says its point never held, for the result. */
const notHeld = (p: Plan): NotHeld => ({
  ...(p.nested ? { nested: p.nested } : {}),
  ...(p.nestedUnknown ? { nestedUnknown: p.nestedUnknown } : {}),
  ...(p.notSaved ? { notSaved: p.notSaved } : {}),
})

// ---- what is in the way ------------------------------------------------------------------------------------------

/**
 * Whether `rel` can be written under `root` without clearing anything: every folder on the way is a real folder (not a
 * link, not a file), and the path itself, if there, is not a folder.
 */
async function writable(root: string, rel: string): Promise<boolean> {
  const parts = rel.split('/')
  let at = root
  for (const part of parts.slice(0, -1)) {
    at = join(at, part)
    const st = await lstat(fsPath(at)).catch(() => undefined)
    if (!st) return true // the rest is missing: mkdir makes real folders
    if (!st.isDirectory()) return false
  }
  const st = await lstat(fsPath(join(root, rel))).catch(() => undefined)
  return !st?.isDirectory()
}

async function splitBlocked(root: string, paths: string[]): Promise<{ ok: string[]; blocked: string[] }> {
  const ok: string[] = []
  const blocked: string[] = []
  for (const p of paths) ((await writable(root, p)) ? ok : blocked).push(p)
  return { ok, blocked }
}

// ---- git -----------------------------------------------------------------------------------------------------

type Git = {
  root: string
  git(args: string[], input?: string): Promise<AsyncRunResult & { timedOut: boolean }>
  /** git on the REAL index, read-only (ls-files). */
  gitReal(args: string[]): Promise<AsyncRunResult>
}

/** Runs `fn` with git aimed at a temporary index that holds the point's tree. The real index is only read. */
async function withGit<T extends { ok: boolean }>(
  row: Point,
  o: RestoreOpts,
  fn: (g: Git) => Promise<T | { ok: false; why: string }>,
): Promise<T | { ok: false; why: string }> {
  if (!row.commit_id) return { ok: false, why: 'This undo point has no commit.' }
  const commit = row.commit_id
  const run = withBytes(o.run ?? runCommandAsync) // names as bytes (names.ts)
  if (!hasRealGit(o.env ?? process.env))
    return { ok: false, why: 'git is not available here, so this undo point cannot be restored.' }
  const tmp = await mkdtemp(join(tmpdir(), 'talos-restore-'))
  try {
    const base = { ...cleanEnv(o.env ?? process.env), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
    const env = { ...base, GIT_INDEX_FILE: join(tmp, 'index') }
    const g: Git = {
      root: row.root,
      git: async (args, input) => {
        const signal = AbortSignal.timeout(GIT_TIMEOUT_MS)
        const r = await run(['git', ...QUIET, ...args], row.root, {
          env,
          signal,
          ...(input === undefined ? {} : { input }),
        })
        return { ...r, timedOut: signal.aborted }
      },
      gitReal: (args) =>
        run(['git', ...QUIET, ...args], row.root, { env: base, signal: AbortSignal.timeout(GIT_TIMEOUT_MS) }),
    }
    const ok = await g.git(['cat-file', '-e', `${commit}^{commit}`])
    if (ok.code !== 0) return { ok: false, why: 'The undo point is gone from the repository.' }
    // start from the real index so files that did not change keep their stat info and are not read again
    const real = await g.gitReal(['rev-parse', '--path-format=absolute', '--git-path', 'index'])
    if (real.code === 0 && existsSync(real.stdout))
      await copyIndex(real.stdout, join(tmp, 'index')).catch(() => undefined)
    let read = await g.git(['read-tree', '-m', commit])
    if (read.code !== 0) {
      // an index git cannot merge from (a conflict in it): the point's tree alone, every file read once
      await rm(join(tmp, 'index'), { force: true })
      read = await g.git(['read-tree', commit])
    }
    if (read.code !== 0) return { ok: false, why: read.stderr || 'git read-tree failed' }
    return await fn(g)
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Every file git ignored when the point was taken, each with its [size, digest] then; null when the point kept none. */
function ignoredThen(row: Point): Then | null {
  const rec = readIgnored(row.ignored_json)
  if (!rec) return null
  return {
    paths: new Set(rec.paths),
    stats: rec.stats,
    ...(rec.incomplete ? { incomplete: true as const } : {}),
    ...(rec.skipped?.length ? { skipped: rec.skipped } : {}),
  }
}

type Then = { paths: Set<string>; stats: Record<string, IgnoredStat>; incomplete?: true; skipped?: string[] }

/** The files the point left out for having a second name (snapshot.ts): a restore leaves each as it is and says so. */
function linkedOf(row: Point): Set<string> {
  try {
    const v = JSON.parse(row.linked_json ?? 'null')
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

/**
 * Why no new file of this point may be deleted, when none may: a file the point does not hold could have been copied into
 * any of them. Only a row that says its omissions were recorded, and lists none, allows a deletion. A row from before that
 * mark says nothing by naming none, and a list that cannot be read is no list.
 */
function keepAll(row: Point): NonNullable<Plan['noDeletes']> | undefined {
  if (row.omits_recorded !== 1) return { why: 'old_point' }
  if (row.linked_json == null) return undefined
  try {
    const v: unknown = JSON.parse(row.linked_json)
    if (Array.isArray(v) && v.every((x) => typeof x === 'string'))
      return v.length ? { why: 'not_saved_all' } : undefined
  } catch {}
  return { why: 'no_record' }
}

async function gitPlan(
  g: Git,
  then: Then | null,
  takenAt: number,
  o: RestoreOpts,
  linked: Set<string> = new Set(),
  keep?: NonNullable<Plan['noDeletes']>,
): Promise<RestorePlan> {
  // stat info for the temporary index, so unchanged files read as unchanged (only that index is written). It exits 1
  // when files differ, which is the point; only a timeout is a failure.
  const refresh = await g.git(['update-index', '-q', '--refresh'])
  if (refresh.timedOut) return { ok: false, why: 'Comparing the folder took too long.' }
  const diff = await g.git(['diff-files', '--raw', '-z', '--no-renames'])
  if (diff.code !== 0) return { ok: false, why: diff.stderr || 'git diff-files failed' }
  // a sparse checkout: what is outside it stays out (the real index marks those paths S)
  const sparse = new Set<string>()
  const tags = await g.gitReal(['ls-files', '-t', '-z'])
  if (tags.code === 0) for (const e of tags.stdout.split('\0')) if (e.startsWith('S ')) sparse.add(e.slice(2))
  const rewrite: string[] = []
  const recreate: string[] = []
  const parts = diff.stdout.split('\0')
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i] as string
    const path = parts[i + 1] as string
    const [srcMode, , , , status] = meta.replace(/^:/, '').split(' ')
    if (srcMode === '160000' || sparse.has(path) || linked.has(path)) continue // a repo inside the repo: only its commit was kept
    if (status === 'D') recreate.push(path)
    else rewrite.push(path)
  }
  const extra = await g.git(['ls-files', '-z', '--others', '--exclude-standard', '--no-directory'])
  if (extra.code !== 0) return { ok: false, why: extra.stderr || 'git ls-files failed' }
  const rw = await splitBlocked(g.root, rewrite)
  const rc = await splitBlocked(g.root, recreate)
  const others = extra.stdout.split('\0')
  const kept = await gitlinks(g)
  const ignored = await ignoredRepos(g)
  const nested = [...new Set([...(kept ?? []), ...reposIn(others), ...(ignored ?? [])])]
  // one that appeared while the point was taken is in its left-out list as `dir/`: named once, as a repo
  const notSaved = [...linked].filter((p) => !p.endsWith('/') || !nested.includes(p.slice(0, -1)))
  return {
    ok: true,
    kind: 'git',
    root: g.root,
    rewrite: rw.ok,
    recreate: rc.ok,
    ...(await newSince(
      g.root,
      // a folder ending in / is a repo of its own inside this one: never offered for deletion
      others.filter(
        (p) =>
          p && !p.endsWith('/') && !linked.has(p) && !leftOutOfPoint(basename(p)) && !isRestoreTmpName(basename(p)),
      ),
      // a repo inside the repo was kept as its commit only: its own untracked and ignored files are in no record
      kept === undefined || kept.length ? null : then,
      takenAt,
      o,
      await gitDirOf(g),
      keep,
    )),
    blocked: [...rw.blocked, ...rc.blocked],
    unreadable: [],
    ...(notSaved.length ? { notSaved } : {}),
    ...(nested.length ? { nested } : {}),
    ...(kept && ignored ? {} : { nestedUnknown: true as const }),
  }
}

/**
 * Splits the files that are untracked and not ignored now into the provably new ones and the rest. A file git ignored
 * when the point was taken (the turn may have un-ignored it: an .env) was there before; with no record of that, none
 * is provably new, so none is offered for deletion. A file must also have been born after the point: a rename keeps the
 * birth time, so an ignored file the turn renamed (its content never saved) is not new either. A file system that does
 * not keep birth times proves nothing: such a file is left in place.
 */
async function newSince(
  root: string,
  now: string[],
  then: Then | null,
  takenAt: number,
  o: RestoreOpts,
  gitDir: string,
  keep?: NonNullable<Plan['noDeletes']>,
): Promise<{
  extra: string[]
  leftInPlace: string[]
  noDeletes?: NonNullable<Plan['noDeletes']>
  warning?: NonNullable<Plan['warning']>
}> {
  const none = (noDeletes: NonNullable<Plan['noDeletes']>) => ({ extra: [], leftInPlace: now, noDeletes })
  if (!UNDO_DELETES.on && now.length) return none({ why: 'off' })
  if (keep && now.length) return none(keep)
  if (!then) return none({ why: 'no_record' })
  // more ignored files than the point kept: any of the rest may be gone or copied. That is a warning, not a refusal: the
  // new files are still those the birth times prove new, and the card says the record was not whole
  if (then.incomplete) return none({ why: 'incomplete' })
  const warning = then.skipped?.length ? { why: 'incomplete' as const } : undefined
  // an ignored file from then that is gone or changed now: its old content may be in one of the new files (cp .env x;
  // rm .env, a move out of the folder, or cp .env .env.bak then an edit), and undo never restores ignored files, so no
  // new file is offered at all
  // changed or gone is decided by content (ignored-digest.ts), never by mtime; a file that cannot be checked (an older
  // record, no key, over a bound) is no record, so nothing is offered.
  const key = await digestKey(o.undoDir, false)
  const budget = newBudget()
  let unchecked = false
  for (const p of then.paths) {
    const was = then.stats[p]
    if (!was) return none({ why: 'no_record' }) // an older record, with no stats: nothing to compare
    const verdict = await compareToRecord(key, join(root, p), was, budget)
    if (verdict === 'changed') return none({ why: 'ignored_gone', example: p })
    if (verdict === 'unknown') unchecked = true
  }
  if (unchecked) return none({ why: 'no_record' })
  // birth times are trusted only on the folder's own device, only on a file system proven to keep them (PROVEN_FS),
  // and only when the probe agrees there
  const devOf = o.devOf ?? (async (p: string) => (await lstat(fsPath(p))).dev)
  const trust = now.length ? await trustedDevice(root, gitDir, o) : undefined
  if (trust && 'why' in trust) return none(trust)
  const dev = trust?.dev
  if (now.length && dev === undefined) return none({ why: 'unprovable' })
  const birthOf =
    o.birthOf ??
    (async (p: string) => {
      const st = await lstat(fsPath(p)).catch(() => undefined)
      return st?.birthtimeMs
    })
  const extra: string[] = []
  const leftInPlace: string[] = []
  let unprovable = false
  for (const p of now) {
    // inside a folder the record left out: its files were never recorded, so none is proved new
    if (then.paths.has(p) || then.skipped?.some((dir) => p.startsWith(dir))) {
      leftInPlace.push(p)
      continue
    }
    const birth = await birthOf(join(root, p))
    // no birth time (0 or none) proves nothing. A birth time equal to the change time is no doubt here: a new file has
    // just that, on Linux too (btrfs, ext4), and a file system that reports the change time instead fails the probe.
    // A file on another device (a mount inside the folder) was never probed: no proof either
    const onDev = (await devOf(join(root, p)).catch(() => undefined)) === dev
    if (birth === undefined || !(birth > 0) || !onDev) unprovable = true
    else (birth >= takenAt ? extra : leftInPlace).push(p)
  }
  // all or nothing: one file that cannot be proved new means none is offered, so the card never says "none" while
  // its Delete box holds names
  if (unprovable) return none({ why: 'unprovable' })
  return { extra, leftInPlace, ...(warning ? { warning } : {}) }
}

/** Devices (st_dev) whose file system failed the probe, and when: they are asked again a day on. */
export type TrustCache = Map<number, number>
const TRUST_CACHE: TrustCache = new Map()
/** A device that failed the probe is asked again after this long (and after a restart: the memory is the process's). */
export const TRUST_TTL_MS = 24 * 60 * 60 * 1000

/**
 * The device holding `root` when its file system keeps birth times; why not, when it is a file system not proven to
 * (any not in PROVEN_FS, or one that cannot be told: fs-type.ts); undefined when the probe says no. The probe runs
 * on that same device: in the repo's git dir when it is there, else in the folder itself. Only a failed answer is
 * remembered: a device number is reused once a volume is unmounted, so a trusted one is asked again each plan.
 */
async function trustedDevice(
  root: string,
  gitDir: string,
  o: RestoreSeams,
): Promise<{ dev: number } | { why: 'fs_unproven'; fs: string } | undefined> {
  const devOf = o.devOf ?? (async (p: string) => (await lstat(fsPath(p))).dev)
  const dev = await devOf(root).catch(() => undefined)
  if (dev === undefined) return undefined
  // the file system first: one not proven to keep birth times is never asked, whatever a probe would say there
  const unproven = await unprovenFs(root, o)
  if (unproven) return unproven
  const cache = o.trustCache ?? TRUST_CACHE
  const now = (o.now ?? Date.now)()
  const failedAt = cache.get(dev)
  if (failedAt !== undefined && now - failedAt < TRUST_TTL_MS) return undefined
  const dir = (await devOf(gitDir).catch(() => undefined)) === dev ? gitDir : root
  if (await (o.probe ?? probeBirthTimes)(dir)) {
    cache.delete(dev)
    return { dev }
  }
  cache.set(dev, now)
  return undefined
}

/** Why not, when the folder is on a file system not proven to keep birth times (fs-type.ts), or one that cannot be told. */
async function unprovenFs(root: string, o: RestoreSeams): Promise<{ why: 'fs_unproven'; fs: string } | undefined> {
  const fs = await (o.fsTypeOf ?? ((p: string) => fsTypeOf(p)))(root).catch(() => undefined)
  return fs !== undefined && PROVEN_FS.has(fs) ? undefined : { why: 'fs_unproven', fs: fs ?? 'unknown' }
}

type ProbeStat = { birthtimeMs: number; ctimeMs: number }

/**
 * Does this folder's file system keep birth times? A hidden file made here, then renamed a little later, must report
 * a birth time that is real (above 0), unchanged by the rename, and apart from the change time the rename moved. A
 * volume that reports the change time instead (some exFAT, SMB or NFS mounts), or none, fails, and then no new file is
 * offered for deletion. On a coarse clock (1 s on HFS+ and FAT) birth and the moved change time can share a tick: then
 * it is tried once more, a second apart. Not caught: a server that makes up a birth time from the file's other times
 * (the earliest of them); it is wrong only for a file there before that the turn both moved and rewrote. The file is
 * always removed; one a kill leaves behind is empty and named like newProbeName()'s (snapshot.ts).
 */
export async function probeBirthTimes(
  dir: string,
  t: { stat?: (p: string) => Promise<ProbeStat>; waitMs?: number[] } = {},
): Promise<boolean> {
  const stat = t.stat ?? lstat
  for (const wait of t.waitMs ?? [50, 1100]) {
    const a = join(dir, newProbeName())
    const b = `${a}-moved`
    try {
      await writeFile(a, '', { flag: 'wx' })
      const before = (await stat(a)).birthtimeMs
      await new Promise((r) => setTimeout(r, wait))
      await rename(a, b)
      const after = await stat(b)
      if (!(before > 0) || after.birthtimeMs !== before) return false
      if (after.birthtimeMs !== after.ctimeMs) return true
      // the same tick: no answer yet, so once more with a longer wait
    } catch {
      return false
    } finally {
      await unlink(a).catch(() => undefined)
      await unlink(b).catch(() => undefined)
    }
  }
  return false
}

/** The repos of their own (gitlinks) in the point's tree, read from the temporary index; undefined when git can't list them. */
async function gitlinks(g: Git): Promise<string[] | undefined> {
  const r = await g.git(['ls-files', '-s', '-z'])
  if (r.code !== 0) return undefined
  return r.stdout
    .split('\0')
    .filter((e) => e.startsWith('160000 '))
    .map((e) => e.slice(e.indexOf('\t') + 1))
}

/** The repos of their own in a listing of untracked files: with --no-directory only those end in / . */
const reposIn = (listed: string[]) => listed.filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1))

/** The repos git ignores, at any depth; undefined when git can't list them. */
async function ignoredRepos(g: Git): Promise<string[] | undefined> {
  const r = await g.git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--no-directory'])
  return r.code === 0 ? reposIn(r.stdout.split('\0')) : undefined
}

/** The repo's own git dir (the probe goes there, out of the files a restore puts back). */
async function gitDirOf(g: Git): Promise<string> {
  const d = await g.git(['rev-parse', '--absolute-git-dir'])
  return d.code === 0 && d.stdout ? d.stdout : join(g.root, '.git')
}

/** What git is in the middle of, as rollback.ts names it, or undefined. */
async function inProgress(g: Git): Promise<string | undefined> {
  const dir = await g.git(['rev-parse', '--absolute-git-dir'])
  if (dir.code !== 0) return 'something git cannot tell'
  return IN_PROGRESS.find(([name]) => existsSync(join(dir.stdout, name)))?.[1]
}

// ---- copy ----------------------------------------------------------------------------------------------------

type Entry = { kind: 'file' | 'link'; size: number; mode: number; id?: string }

type Tree = { entries: Map<string, Entry>; unreadable: string[]; dirs: Map<string, number> }

/**
 * Every file and link under `dir`, by path relative to it. Links are never followed. With `tolerate`, a folder that
 * cannot be read (below the top) is listed in `unreadable` and contributes no entries, so one such folder never stops the
 * rest from being compared; what is under it is simply not known. The top folder always has to be readable.
 */
async function listTree(dir: string, tolerate = false): Promise<Tree> {
  const entries = new Map<string, Entry>()
  const unreadable: string[] = []
  const dirs = new Map<string, number>() // each readable folder (not the top) and its mode
  const walk = async (rel: string) => {
    const found = new Map<string, Entry>()
    const subs: string[] = []
    try {
      // names as bytes, each looked at for its kind: a name that is not valid UTF-8 must reach lstat exactly (names.ts)
      for (const raw of await readdir(fsPath(join(dir, rel)), { encoding: 'buffer' })) {
        const p = rel ? `${rel}/${bytesToName(Buffer.from(raw))}` : bytesToName(Buffer.from(raw))
        const st = await lstat(fsPath(join(dir, p))).catch(() => undefined)
        if (!st) continue // gone since the folder was read
        if (st.isDirectory()) subs.push(p)
        else if (st.isSymbolicLink()) found.set(p, { kind: 'link', size: 0, mode: 0 })
        else if (st.isFile()) {
          found.set(p, {
            kind: 'file',
            size: st.size,
            mode: st.mode & 0o777,
            ...(st.nlink > 1 ? { id: `${st.dev}:${st.ino}` } : {}),
          })
        }
      }
    } catch (e) {
      if (!tolerate || !rel) throw e
      unreadable.push(rel) // its files are not known: not even the ones read before the failure are kept
      return
    }
    for (const [p, e] of found) entries.set(p, e)
    for (const p of subs) {
      dirs.set(p, (await lstat(fsPath(join(dir, p))).catch(() => undefined))?.mode ?? 0)
      await walk(p)
    }
  }
  await walk('')
  return { entries, unreadable, dirs }
}

async function same(a: string, b: string, ea: Entry, eb: Entry): Promise<boolean> {
  if (ea.kind !== eb.kind) return false
  if (ea.kind === 'link')
    return Buffer.from(await readlink(fsPath(a), { encoding: 'buffer' })).equals(
      Buffer.from(await readlink(fsPath(b), { encoding: 'buffer' })),
    )
  if (ea.size !== eb.size || ea.mode !== eb.mode) return false
  return (await readFile(fsPath(a))).equals(await readFile(fsPath(b)))
}

async function copyPlan(row: Point, o: RestoreOpts): Promise<RestorePlan> {
  const copy = row.path
  if (!copy || !existsSync(copy)) return { ok: false, why: 'The saved copy is gone.' }
  // only the copy this store made for this point: <store>/<thread>/<turn>
  const store = await realpathOrAncestor(o.undoDir)
  const real = await realpathOrAncestor(copy)
  if (dirname(dirname(real)) !== store || basename(real) !== row.turn)
    return { ok: false, why: 'The saved copy is not where Talos keeps them.' }
  const root = await realpathOrAncestor(row.root)
  const [savedTree, nowTree] = await Promise.all([listTree(real), listTree(root, true)])
  const saved = savedTree.entries
  const now = nowTree.entries
  const rewrite: string[] = []
  const recreate: string[] = []
  // a saved file under a folder that cannot be read now: its state is not known and nothing can be written there, so it is
  // never rewritten or recreated, and nothing under that folder is offered for deletion. The folder itself is in the plan's
  // `unreadable`, so a plan whose only news is such a folder is never "nothing to undo".
  const unreadableNow = (p: string) => nowTree.unreadable.some((u) => p.startsWith(`${u}/`))
  const linkedNow = linkedOf(row) // not saved whole: never written over, and not new
  for (const [p, e] of saved) {
    if (linkedNow.has(p)) continue // the copy may hold a mix of two versions: the file is left as it is
    const cur = now.get(p)
    if (!cur) {
      if (!unreadableNow(p)) recreate.push(p)
    } else if (!(await same(join(real, p), join(root, p), e, cur))) rewrite.push(p)
  }
  const added = [...now.keys()].filter(
    (p) => !saved.has(p) && !linkedNow.has(p) && !isRestoreTmpName(basename(p)) && !leftOutOfPoint(basename(p)),
  )
  const rw = await splitBlocked(root, rewrite)
  const rc = await splitBlocked(root, recreate)
  // what the copy lacks is new only if it was born after the point, the same proof a git folder asks for. A copy holds no
  // ignored files, so there is no record to compare
  const fresh = await newSince(root, added, { paths: new Set(), stats: {} }, row.created_at, o, root, keepAll(row))
  return {
    ok: true,
    kind: 'copy',
    root,
    rewrite: rw.ok,
    recreate: rc.ok,
    ...fresh,
    blocked: [...rw.blocked, ...rc.blocked],
    unreadable: nowTree.unreadable,
    ...(linkedNow.size ? { notSaved: [...linkedNow] } : {}),
  }
}

/** The saved copy's folders (path, mode) that do not exist under `root` right now. */
async function goneDirs(copy: string, root: string): Promise<Array<[string, number]>> {
  const out: Array<[string, number]> = []
  for (const [d, mode] of (await listTree(copy)).dirs)
    if (!(await lstat(fsPath(join(root, d))).catch(() => undefined))) out.push([d, mode & 0o7777])
  return out
}

/**
 * Gives the folders this restore made again their saved modes, the deepest first (a parent's mode may stop a walk to its
 * children). Only a folder that did not exist before the restore and is a real folder now: nothing else is changed. A mode
 * that cannot be set leaves the folder as it was made.
 */
export async function restoreDirModes(root: string, dirs: Array<[string, number]>): Promise<void> {
  // the root is a folder; one that has gone since the files were written leaves every mode as it was made, never a throw
  const realRoot = await realpath(root).catch(() => undefined)
  if (realRoot === undefined) return
  for (const [d, mode] of dirs.sort((a, b) => b[0].split('/').length - a[0].split('/').length)) {
    // a real folder, with no link anywhere on the way: its real path is exactly where it should be under the real root
    const at = join(root, d)
    const st = await lstat(fsPath(at)).catch(() => undefined)
    const real = await realpath(fsPath(at), { encoding: 'buffer' }).catch(() => undefined)
    if (!st?.isDirectory() || real === undefined || bytesToName(Buffer.from(real)) !== join(realRoot, d)) continue
    await chmod(fsPath(at), mode).catch(() => undefined)
  }
}

/** The saved copy's regular files that had other names in the folder (hard links), each with the id of its group. */
async function linkIds(copy: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const [p, e] of (await listTree(copy)).entries) if (e.id !== undefined) out.set(p, e.id)
  return out
}

/**
 * Makes `rel` another name of `anchor`, a file this restore just put back, in place of what is there now. Only for a
 * path the plan already means to overwrite; the same checks as copyBack, and any failure (another device, a file system
 * without links) is false, so the caller copies the file instead.
 */
export async function linkBack(root: string, anchor: string, rel: string): Promise<boolean> {
  // the parents of the anchor too: a folder swapped for a link since the restore began must not let link() reach a file outside
  if (!(await writable(root, rel)) || !(await writable(root, anchor))) return false
  const from = join(root, anchor)
  const to = join(root, rel)
  const tmp = join(dirname(to), `${RESTORE_TMP_PREFIX}${randomBytes(RESTORE_TMP_BYTES).toString('hex')}`)
  try {
    if (!(await lstat(fsPath(from))).isFile()) return false
    await mkdir(fsPath(dirname(to)), { recursive: true })
    await link(fsPath(from), fsPath(tmp))
    await rename(fsPath(tmp), fsPath(to))
    return true
  } catch {
    return false
  } finally {
    await rm(fsPath(tmp), { force: true }).catch(() => undefined) // gone after a rename; left if both names were already one file
  }
}

/** Puts one saved file back. The plan checked nothing is in the way; it is checked again right before the write. */
async function copyBack(from: string, root: string, rel: string): Promise<void> {
  if (!(await writable(root, rel))) throw new Error(`something is in the way of ${rel}`)
  const to = join(root, rel)
  await mkdir(fsPath(dirname(to)), { recursive: true })
  const st = await lstat(fsPath(from))
  // written next to the target, then renamed over it: a copy that fails leaves the file as it is, never lost or half written
  const tmp = join(dirname(to), `${RESTORE_TMP_PREFIX}${randomBytes(RESTORE_TMP_BYTES).toString('hex')}`)
  try {
    if (st.isSymbolicLink()) await symlink(await readlink(fsPath(from), { encoding: 'buffer' }), fsPath(tmp))
    else {
      await copyFile(fsPath(from), fsPath(tmp), fsConstants.COPYFILE_EXCL) // never over a file that is already there
      await chmod(fsPath(tmp), st.mode & 0o777)
    }
    await rename(fsPath(tmp), fsPath(to))
  } catch (e) {
    await rm(fsPath(tmp), { force: true }).catch(() => undefined)
    throw e
  }
}

// ---- deletes ---------------------------------------------------------------------------------------------------

/**
 * Does the folder's own volume fold case? Asked of the folder itself, not its ancestors (foldsCase answers true when any ancestor folds, so a
 * case-sensitive volume mounted under /Volumes would look folding): a probe file with lower-case letters is made inside `root`, and the same
 * name with its case swapped is looked up; the same dev and ino means the volume folds. The probe file is removed again. A root that cannot be
 * written (or where the probe fails) answers false, the old exact-name match. `twin` is the look-up, a test swaps it.
 */
export async function rootFoldsCase(
  root: string,
  twin: (p: string) => Promise<{ dev: number; ino: number } | undefined> = (p) =>
    lstat(p).then(
      (st) => ({ dev: st.dev, ino: st.ino }),
      () => undefined,
    ),
): Promise<boolean> {
  const name = `.talos-case-probe-${randomBytes(4).toString('hex')}`
  const file = join(root, name)
  let made = false // remove only a probe this call created: an EEXIST means the name is someone else's file
  try {
    await writeFile(file, '', { flag: 'wx' })
    made = true
    const own = await lstat(file)
    const other = await twin(join(root, name.toUpperCase()))
    return other !== undefined && other.dev === own.dev && other.ino === own.ino
  } catch {
    return false
  } finally {
    if (made) await rm(file, { force: true }).catch(() => undefined)
  }
}

/**
 * Deletes the approved paths that are new files right now, and the folders that leaves empty, unless the saved copy had that folder. Nothing else: never a
 * folder, never through a link to a folder, never the file just restored under another case of the same name.
 */
async function removeApproved(
  plan: Plan,
  approved: readonly string[],
  restored: readonly string[],
  savedDirs: ReadonlySet<string> = new Set(), // folders the saved copy had: they stay, even when emptied
): Promise<{ deleted: string[]; kept: string[]; notDeleted: string[] }> {
  if (!UNDO_DELETES.on) return { deleted: [], kept: plan.extra, notDeleted: [] }
  const extra = new Set(plan.extra)
  // A volume that folds case (APFS by default, NTFS, casefold ext4) answers `incoming` to a saved `Incoming`: a turn that only renamed
  // the folder's case still has the saved folder. Probed once per restore on the root's own volume, never by platform. The fold is toLowerCase plus NFC on both
  // sides: it does not cover special folds (Turkish dotless i, German sharp s) or the volume's own Unicode table version.
  const folds = savedDirs.size > 0 && (await rootFoldsCase(plan.root))
  const dirKey = (rel: string) => (folds ? rel.normalize('NFC').toLowerCase() : rel)
  const saved = folds ? new Set([...savedDirs].map(dirKey)) : savedDirs
  const keep = new Set<string>()
  for (const p of restored) {
    const st = await lstat(fsPath(join(plan.root, p))).catch(() => undefined)
    if (st) keep.add(`${st.dev}:${st.ino}`)
  }
  const deleted: string[] = []
  const notDeleted: string[] = []
  for (const p of new Set(approved)) {
    if (!extra.has(p) || isAbsolute(p) || normalize(p) !== p || p.split('/').includes('..')) continue
    const abs = join(plan.root, p)
    if (!abs.startsWith(plan.root + sep) || !(await writable(plan.root, p))) continue
    const st = await lstat(fsPath(abs)).catch(() => undefined)
    if (!st || st.isDirectory() || keep.has(`${st.dev}:${st.ino}`)) continue
    try {
      await unlink(fsPath(abs))
    } catch {
      notDeleted.push(p) // the restore already ran: say which new file stayed, never "nothing was changed"
      continue
    }
    deleted.push(p)
    for (let d = dirname(abs); d !== plan.root && d.startsWith(plan.root + sep); d = dirname(d)) {
      if (saved.has(dirKey(relative(plan.root, d).split(sep).join('/')))) break // it existed before the turn
      try {
        await rmdir(fsPath(d)) // only when empty
      } catch {
        break
      }
    }
  }
  return { deleted, kept: plan.extra.filter((p) => !deleted.includes(p)), notDeleted }
}
