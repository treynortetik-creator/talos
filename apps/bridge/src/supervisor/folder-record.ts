// What earlier starts knew about a thread's folder: the repo roots its `.git` led to then, and the deny and ask rules read there. The
// `.git` in a folder can change between two starts, so what it says now is not all a start goes by: a root an earlier start found
// keeps its rules, and its settings files stay closed to edits. This only ever narrows a session, and it never refuses a start: what
// cannot be read is said in the audit log, and the rules of the last good reading hold.
// A repo that was there at a folder's first start is an ordinary one, whatever repo is around it, and gets nothing from here.
// A folder that is gone takes its findings with it: a path used again later may hold another repo.
// One file for all threads, in the Talos home's `workers`, which no session may write.
import { lstatSync, mkdirSync, rmdirSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { smallText, writeFileAtomic } from '../fsutil.ts'
import { realFileOrNull as realOrNull } from '../real-file.ts'
import { folderNarrowingRules, gitRoots, readProjectCheck, type SettingsFolder } from '../worker/project-settings.ts'
import { absolutize, fenceSafe } from './worker-policy.ts'

type Rules = { deny: string[]; ask: string[] }
/** One finding: from `at` up, the nearest `.git` was in `top` and led to `roots` (`top` first). `rules`: each root's, as last read. */
type Entry = { at: string; top: string; roots: string[]; rules: Array<Rules | null> }
type Audit = ((event: string, fields?: Record<string, string>) => void) | undefined

export const folderRecordPath = (talosHome: string) => join(talosHome, 'workers', '_folders', 'roots.json')
const MAX_BYTES = 16 * 1024 * 1024
/** For one folder this many of the first findings are kept, and as many of the newest. */
const KEEP = 16
/** The Mac app writes the file too, so a change is made under a lock both take: the folder `<file>.lock`. One this old was left by a crash. */
const LOCK_STALE_MS = 2000
const LOCK_WAIT_MS = 3000

const isPath = (p: unknown): p is string => typeof p === 'string' && isAbsolute(p) && normalize(p) === p && fenceSafe(p)
const texts = (l: unknown): l is string[] => Array.isArray(l) && l.every((s) => typeof s === 'string')
const isRules = (r: Partial<Rules> | null) => r === null || (texts(r?.deny) && texts(r?.ask))
const isEntry = (e: Partial<Entry> | null): e is Entry =>
  isPath(e?.at) &&
  isPath(e.top) &&
  Array.isArray(e.roots) &&
  e.roots.length > 0 &&
  e.roots.every(isPath) &&
  Array.isArray(e.rules) &&
  e.rules.length === e.roots.length &&
  e.rules.every(isRules)

const within = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : `${dir}/`)
const same = (a: Entry, b: Entry) => a.at === b.at && a.top === b.top && a.roots.join('\n') === b.roots.join('\n')

/** Each home's findings as this process last read or wrote them: what holds while the file cannot be read. */
const lastGood = new Map<string, string>()

/**
 * The recorded findings, each one that can be read. `unread`: the file is there, cannot be read, and what it held is not known either
 * (never written over); `stale`: it does not hold these findings as they are, so it is written again.
 */
function readEntries(talosHome: string, audit: Audit): { entries: Entry[]; unread: boolean; stale: boolean } {
  const damaged = (why: string): Entry[] => {
    audit?.('worker_folder_record_unreadable', { why })
    return JSON.parse(lastGood.get(talosHome) ?? '[]') as Entry[]
  }
  let text: string | null
  try {
    text = smallText(folderRecordPath(talosHome), MAX_BYTES, true)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? 'unknown'
    // gone since this process last read or wrote it: that is damage too, and what it held is written again
    if (code === 'ENOENT') {
      const lost = (lastGood.get(talosHome) ?? '[]') !== '[]'
      return { entries: lost ? damaged('missing') : [], unread: false, stale: lost }
    }
    return { entries: damaged(code), unread: true, stale: true }
  }
  try {
    const list = (JSON.parse(text ?? '') as { entries?: unknown } | null)?.entries
    if (!Array.isArray(list)) throw new Error('no list')
    const entries = list.filter(isEntry)
    if (entries.length < list.length)
      entries.push(...damaged('an entry').filter((o) => !entries.some((e) => same(e, o))))
    lastGood.set(talosHome, JSON.stringify(entries))
    return { entries, unread: false, stale: list.some((e) => !isEntry(e)) }
  } catch {
    return { entries: damaged('the file'), unread: !lastGood.has(talosHome), stale: true }
  }
}

/** The finding the thread's last start left in its project check (all there is from a Talos before this record), or none. */
function lastStart(talosHome: string, threadId: string | null): Entry[] {
  const [at, ...rest] = (threadId && readProjectCheck(talosHome, threadId)?.folders.map((f) => f.folder)) || []
  if (!at || !rest[0] || ![at, ...rest].every(isPath)) return []
  // a worktree's own folder is followed by its main checkout and that one's `.git`; any other list begins with the root above the folder
  const roots = within(at, rest[0]) && rest.length !== 2 ? rest : [at, ...rest]
  return [{ at, top: roots[0] as string, roots, rules: roots.map(() => null) }]
}

/**
 * Whether a finding still counts for `folder`. It told of every folder from `at` up to `top`, so it counts in `top` and below it, but
 * not under a repo (`nearest`, the nearest `.git` now) that begins below all of those: that is an ordinary repo inside this one.
 */
function counts(e: Entry, folder: string, nearest: string | null): boolean {
  if (!within(folder, e.top)) return false
  let shared = folder
  while (!within(e.at, shared)) shared = dirname(shared)
  return nearest === null || nearest === shared || !within(nearest, shared)
}

type Read = ReturnType<typeof folderNarrowingRules>

export type KnownFolders = Rules & {
  /** The rules of the folders the session loads now. `refused`: a file there cannot be read and no earlier start recorded its rules. */
  own: Read
  /** The roots of earlier starts that the session's `.git` no longer leads to. */
  folders: SettingsFolder[]
  /** Writes down what this start found. Never throws. */
  save: () => void
}

/**
 * What earlier starts knew about `folder` (a real path) besides `loaded`, what its `.git` leads to now (sessionSettingsFolders).
 * `configured`: the folder as the thread names it. `threadId`: the thread the folder is of; null when not known.
 */
export function knownFolders(
  talosHome: string,
  threadId: string | null,
  folder: string,
  configured: string,
  loaded: readonly SettingsFolder[],
  audit: Audit,
): KnownFolders {
  const { entries } = readEntries(talosHome, audit)
  for (const e of lastStart(talosHome, threadId)) if (!entries.some((o) => o.at === e.at)) entries.push(e)
  const git = gitRoots(folder)
  const roots = 'roots' in git ? git.roots : []
  const top = roots[0]
  // the place the thread names, when that is a link now and was a folder at an earlier start
  const path = resolve(configured)
  const place = join(realOrNull(dirname(path)) ?? dirname(path), basename(path))
  const found = entries.filter((e) => counts(e, folder, top ?? null) || (e.at === place && place !== folder))
  if (top !== undefined && (top !== folder || roots.length > 1)) {
    const now: Entry = { at: folder, top, roots, rules: roots.map(() => null) }
    if (!found.some((e) => same(e, now))) found.push(now)
  }
  const key = (f: SettingsFolder) => `${f.folder}\n${f.also_at ?? ''}`
  const reads = new Map<string, Read>()
  const readOnce = (f: SettingsFolder): Read => {
    const read = reads.get(key(f)) ?? folderNarrowingRules([f], absolutize)
    reads.set(key(f), read)
    return read
  }
  const known = new Set(loaded.map(key))
  const held = new Map<string, Rules[]>()
  const folders = new Map<string, SettingsFolder>()
  const deny = new Set<string>()
  const ask = new Set<string>()
  for (const e of found)
    e.roots.forEach((root, n) => {
      const f: SettingsFolder = { folder: root, agent_folder: false, ...(n > 0 ? { also_at: e.top } : {}) }
      const read = readOnce(f)
      const last = e.rules[n]
      if (read.refused === null) e.rules[n] = { deny: read.deny, ask: read.ask }
      if (known.has(key(f))) {
        if (read.refused !== null && last) held.set(key(f), [...(held.get(key(f)) ?? []), last])
        return
      }
      folders.set(key(f), f)
      if (read.refused !== null) audit?.('worker_folder_rules_kept', { thread: threadId ?? '', why: read.refused })
      for (const r of [...read.deny, ...(read.refused === null ? [] : (last?.deny ?? []))]) deny.add(r)
      for (const r of [...read.ask, ...(read.refused === null ? [] : (last?.ask ?? []))]) ask.add(r)
    })
  if (folders.size > 0)
    audit?.('worker_folder_roots_kept', {
      thread: threadId ?? '',
      folders: [...new Set([...folders.values()].map((f) => f.folder))].join(', '),
    })
  const own: Read = { deny: [], ask: [], refused: null }
  for (const f of loaded) {
    const read = readOnce(f)
    const last = held.get(key(f))
    for (const r of [read, ...(last ?? [])]) {
      own.deny.push(...r.deny)
      own.ask.push(...r.ask)
    }
    if (read.refused === null) continue
    if (last) audit?.('worker_folder_rules_kept', { thread: threadId ?? '', why: read.refused })
    else own.refused ??= read.refused
  }
  return {
    own,
    folders: [...folders.values()],
    deny: [...deny],
    ask: [...ask],
    save: () => save(talosHome, found, audit),
  }
}

/** Whether nothing is at `p` any more. One that cannot be looked at is not gone. */
function gone(p: string): boolean {
  try {
    return !lstatSync(p, { throwIfNoEntry: false })
  } catch {
    return false
  }
}

/** Runs `write` with the file's lock held. Throws, having run nothing, when it cannot be had. */
function locked(file: string, write: () => void): void {
  const lock = `${file}.lock`
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  for (const end = performance.now() + LOCK_WAIT_MS; ; ) {
    try {
      mkdirSync(lock, { mode: 0o700 })
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || performance.now() >= end) throw e
      const made = lstatSync(lock, { throwIfNoEntry: false })?.mtimeMs
      if (made !== undefined && Math.abs(Date.now() - made) > LOCK_STALE_MS) unlock(lock)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
  try {
    write()
  } finally {
    unlock(lock)
  }
}

function unlock(lock: string): void {
  try {
    rmdirSync(lock)
  } catch {} // already gone
}

/** The findings with `found` added to the file as it is now (other threads may have started since it was read), or null: nothing to write. */
function merged(talosHome: string, found: readonly Entry[]): Entry[] | null {
  const { entries, unread, stale } = readEntries(talosHome, undefined)
  if (unread) return null
  const before = JSON.stringify(entries)
  for (const e of found) {
    const n = entries.findIndex((o) => same(o, e))
    if (n >= 0) entries[n] = e
    else entries.push(e)
  }
  const there = entries.filter((e) => !gone(e.at))
  const kept = there.filter((e) => {
    const own = there.filter((o) => o.at === e.at)
    return own.length <= 2 * KEEP || own.indexOf(e) < KEEP || own.indexOf(e) >= own.length - KEEP
  })
  return !stale && JSON.stringify(kept) === before ? null : kept
}

function save(talosHome: string, found: readonly Entry[], audit: Audit): void {
  try {
    if (merged(talosHome, found) === null) return
    const file = folderRecordPath(talosHome)
    locked(file, () => {
      const kept = merged(talosHome, found)
      if (kept === null) return
      lastGood.set(talosHome, JSON.stringify(kept))
      const text = `${JSON.stringify({ v: 1, entries: kept })}\n`
      if (Buffer.byteLength(text) > MAX_BYTES) throw Object.assign(new Error('too big'), { code: 'too_big' })
      writeFileAtomic(file, text, 0o600, { durable: true })
    })
  } catch (e) {
    audit?.('worker_folder_record_failed', { why: (e as NodeJS.ErrnoException).code ?? 'unknown' })
  }
}
