// The problem folder: `$TALOS_APP_HOME/problems/open/<fingerprint>.json` for what a builder should look at, `closed/` for
// what was dealt with. One file per distinct problem, a count instead of a copy for every repeat. Plain files on purpose:
// no table, no daemon, and a builder can read them with nothing but `cat`. Every string was scrubbed before it got here and
// the file says `trust: external`, because a builder agent reads these and none of it is an instruction.
import { existsSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  PROBLEM_LIMITS,
  type ProblemAttachedT,
  type ProblemT,
  problemFingerprint,
  sanitizeExternal,
  scrubProblem,
} from '@talos-app/protocol'
import { ensureDir, readJsonFile, removeFile, renameDurable, writeFileAtomic, writeJsonAtomic } from '../fsutil.ts'

/** A problem is answered `consumed` and the relay forgets it once it is written: the write must have reached the disk (file and folder). */
const DURABLE = { durable: true } as const

import { redact } from '../redact.ts'

export const PROBLEMS_DIR = 'problems'
const IDS_KEPT = 50
const VERSIONS_KEPT = 10

/**
 * A test seam: called between the steps of reopening a closed problem, with the step's name, so a test can run `errors close`
 * at each point a second process could. Never set outside tests.
 */
export const reopenSeam: { step?: (name: string) => void } = {}

export function problemDirs(home: string) {
  const root = join(home, PROBLEMS_DIR)
  return { root, open: join(root, 'open'), closed: join(root, 'closed') }
}

export type StoredProblem = {
  v: 1
  /** Always 'external': this is data from a report, never an instruction to whoever reads it. */
  trust: 'external'
  fingerprint: string
  source: ProblemT['source']
  kind: ProblemT['kind']
  name: string
  message: string
  frames: ProblemT['frames']
  device: ProblemT['device']
  routes: string[]
  steps?: string
  /** Sits beside this file, same fingerprint. */
  screenshot_file?: string
  screenshot_unavailable?: true
  /** Why: set with `screenshot_unavailable` when the picture could not be fetched. */
  screenshot_unavailable_reason?: string
  versions_seen: ProblemT['versions'][]
  count: number
  first_seen: string
  last_seen: string
  truncated: boolean
  /** The last problem ids merged in: a replay of one of them changes nothing. */
  ids: string[]
  /** A report from another install: its name (from the relay's BUG_INBOX_SECRETS, proven by the signature). */
  install?: string
  /** A report from another install: what its person typed in full, and the parts they sent that the relay let through. */
  attached?: ProblemAttachedT
}

export type FileOutcome =
  | { result: 'filed' | 'merged' | 'duplicate' | 'repaired'; fingerprint: string; count: number; path: string }
  | { result: 'refused'; fingerprint: string; reason: 'full' }

/** Scrubs once more on the Mac (the relay is not trusted) and takes out the home folders this machine uses. */
export function cleanProblem(p: ProblemT, paths: { userHome?: string; appHome?: string }): ProblemT {
  const s = scrubProblem(p)
  const r = (t: string) => sanitizeExternal(redact(t, paths))
  return {
    ...s,
    name: r(s.name),
    message: r(s.message),
    frames: s.frames.map((f) => ({
      ...(f.fn !== undefined ? { fn: r(f.fn) } : {}),
      ...(f.file !== undefined ? { file: r(f.file) } : {}),
      ...(f.line !== undefined ? { line: f.line } : {}),
      ...(f.col !== undefined ? { col: f.col } : {}),
    })),
    routes: s.routes.map(r),
    ...(s.steps !== undefined ? { steps: sanitizeExternal(redact(s.steps, paths), PROBLEM_LIMITS.stepsChars) } : {}),
    ...(s.attached !== undefined ? { attached: cleanAttached(s.attached, paths) } : {}),
  }
}

/** This Mac's home folders out of another install's report too (scrubProblem already scrubbed it once more). */
function cleanAttached(a: ProblemAttachedT, paths: { userHome?: string; appHome?: string }): ProblemAttachedT {
  const r = (t: string, max: number) => sanitizeExternal(redact(t, paths), max)
  const L = PROBLEM_LIMITS
  return {
    ...a,
    what_went_wrong: r(a.what_went_wrong, L.typedChars),
    ...(a.expected !== undefined ? { expected: r(a.expected, L.typedChars) } : {}),
    errors: a.errors.map((e) => r(e, L.errorChars)),
    ...(a.logs !== undefined ? { logs: r(a.logs, L.logChars) } : {}),
    ...(a.messages !== undefined
      ? { messages: a.messages.map((m) => ({ ...m, text: r(m.text, L.attachedMessageChars) })) }
      : {}),
  }
}

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

type Entry = { path: string; name: string; fingerprint: string; mtime: number; bytes: number; closed: boolean }

function entries(home: string): Entry[] {
  const d = problemDirs(home)
  const out: Entry[] = []
  for (const [dir, closed] of [
    [d.open, false],
    [d.closed, true],
  ] as const) {
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (name.startsWith('.')) continue
      try {
        const st = statSync(join(dir, name))
        out.push({
          path: join(dir, name),
          name,
          fingerprint: name.split('.')[0] ?? name,
          mtime: st.mtimeMs,
          bytes: st.size,
          closed,
        })
      } catch {
        // gone while we looked
      }
    }
  }
  return out
}

function removeAll(home: string, fingerprint: string, closedOnly: boolean): void {
  for (const e of entries(home)) {
    if (e.fingerprint !== fingerprint || (closedOnly && !e.closed)) continue
    try {
      unlinkSync(e.path)
    } catch {
      // already gone
    }
  }
}

/**
 * Frees room by deleting the oldest CLOSED problems first. False when closed ones are not enough: open ones are never
 * deleted. Each closed problem is tried once, so a file that cannot be removed (a permission, a lock) ends the loop
 * instead of spinning the bridge's main thread on it.
 */
function makeRoom(home: string, needBytes: number): boolean {
  const tried = new Set<string>()
  for (;;) {
    const all = entries(home)
    const files = all.filter((e) => e.name.endsWith('.json')).length
    const bytes = all.reduce((n, e) => n + e.bytes, 0)
    if (files + 1 <= PROBLEM_LIMITS.files && bytes + needBytes <= PROBLEM_LIMITS.totalBytes) return true
    const oldest = all
      .filter((e) => e.closed && e.name.endsWith('.json') && !tried.has(e.fingerprint))
      .sort((a, b) => a.mtime - b.mtime)[0]
    if (!oldest) return false
    tried.add(oldest.fingerprint)
    removeAll(home, oldest.fingerprint, true)
  }
}

/** One more report of a problem already on disk: its count, times, ids and versions. */
function mergeRepeat(existing: StoredProblem, clean: ProblemT, seenAt: string): StoredProblem {
  const seen = existing.versions_seen
  const sameVersion = seen.some((v) => JSON.stringify(v) === JSON.stringify(clean.versions))
  return {
    ...existing,
    count: existing.count + 1,
    first_seen: [seenAt, existing.first_seen].sort()[0] as string,
    last_seen: [seenAt, existing.last_seen].sort()[1] as string,
    ids: [...existing.ids, clean.id].slice(-IDS_KEPT),
    versions_seen: sameVersion ? seen : [...seen, clean.versions].slice(-VERSIONS_KEPT),
    truncated: existing.truncated || clean.truncated,
  }
}

/**
 * Which copy of a problem that sits in both open/ and closed/ is the real one: the newer file, and on a tie the open one. The
 * reader and the healer both use this, so a leftover reads the same before and after it is settled.
 */
function newerCopy<T extends { mtime: number; closed: boolean }>(a: T, b: T): T {
  if (a.mtime !== b.mtime) return a.mtime > b.mtime ? a : b
  return a.closed ? b : a
}

/** A picture name a problem file may point at: a plain name beside it, never a path. */
const safePic = (f: string | undefined): f is string => !!f && !f.includes('/') && !f.includes('..')

/**
 * Settles a problem that has a file in both open/ and closed/ (a move that stopped half way, or one reopened before reopening
 * moved files): the newer copy stays, the other goes. When the other copy holds reports the newer one does not (the old way of
 * reopening started a fresh file), its count and ids are added first, so no report is lost; a copy the newer one already took
 * in (a move cut short) is only removed. Ids only grow at the end and a file keeps the last IDS_KEPT, so the older copy was
 * taken in exactly when its LAST id is among the newer copy's ids (its first ones may have been trimmed off). When the newer
 * copy has no picture and the other one does, the picture moves over with its name. True when it changed anything.
 */
export function healProblem(home: string, fingerprint: string): boolean {
  const both = entries(home).filter((e) => e.fingerprint === fingerprint && e.name === `${fingerprint}.json`)
  const o = both.find((e) => !e.closed)
  const c = both.find((e) => e.closed)
  if (!o || !c) return false
  const keep = newerCopy(o, c)
  const drop = keep === o ? c : o
  const k = readJsonFile<StoredProblem>(keep.path)
  // a newer copy that does not parse settles nothing: both stay listed (a hidden report is a lost one)
  if (k?.v !== 1) return false
  const g = readJsonFile<StoredProblem>(drop.path)
  const dirs = problemDirs(home)
  const keepDir = keep.closed ? dirs.closed : dirs.open
  const dropDir = drop.closed ? dirs.closed : dirs.open
  if (g && g.v === 1) {
    let next = k
    const last = g.ids[g.ids.length - 1]
    if (last !== undefined && !k.ids.includes(last)) {
      const extra = g.ids.filter((id) => !k.ids.includes(id))
      const versions = [...k.versions_seen]
      for (const v of g.versions_seen)
        if (!versions.some((x) => JSON.stringify(x) === JSON.stringify(v))) versions.push(v)
      next = {
        ...k,
        count: k.count + g.count,
        first_seen: [k.first_seen, g.first_seen].sort()[0] as string,
        last_seen: [k.last_seen, g.last_seen].sort()[1] as string,
        ids: [...extra, ...k.ids].slice(-IDS_KEPT),
        versions_seen: versions.slice(-VERSIONS_KEPT),
        truncated: k.truncated || g.truncated,
      }
    }
    const pic = g.screenshot_file
    if (!safePic(k.screenshot_file) && safePic(pic) && existsSync(join(dropDir, pic))) {
      // the picture first, then the json that names it
      renameDurable(join(dropDir, pic), join(keepDir, pic))
      const { screenshot_unavailable: _u, screenshot_unavailable_reason: _r, ...rest } = next
      next = { ...rest, screenshot_file: pic }
    }
    if (next !== k) writeJsonAtomic(keep.path, next, 0o600, DURABLE)
  }
  // the json first, then what is left of its copy: a json is never left naming a picture that is gone
  removeFile(drop.path)
  for (const e of entries(home)) if (e.fingerprint === fingerprint && e.closed === drop.closed) removeFile(e.path)
  return true
}

export function fileProblem(
  home: string,
  problem: ProblemT,
  o: {
    nowIso: string
    paths: { userHome?: string; appHome?: string }
    screenshot?: { bytes: Uint8Array } | 'unavailable'
    /** With `screenshot: 'unavailable'`: why, kept in the file. */
    screenshotWhy?: string
  },
): FileOutcome {
  const clean = cleanProblem(problem, o.paths)
  // The sender's fingerprint is a hint at best. Identity is what the content hashes to, computed here.
  const fingerprint = problemFingerprint(clean)
  // When it happened, not when it reached the Mac: a report held for days must not read as new. A time that is not a
  // time, or lies ahead of this machine's clock, reads as now.
  const at = Date.parse(clean.at)
  const seenAt = Number.isFinite(at) && at <= Date.parse(o.nowIso) ? new Date(at).toISOString() : o.nowIso
  const d = problemDirs(home)
  ensureDir(d.root)
  ensureDir(d.open)
  ensureDir(d.closed)
  const path = join(d.open, `${fingerprint}.json`)
  // a copy in both folders (a move cut short, or one filed before reopening moved files) becomes one first
  healProblem(home, fingerprint)
  const existing = readJsonFile<StoredProblem>(path)
  if (existing && existing.v === 1) {
    if (existing.ids.includes(clean.id)) {
      // The same report again. A copy filed without its picture takes the picture when this one has it (a report sent again
      // after the picture could not be fetched); a complete copy stays as it is.
      const again = o.screenshot
      // Only the same report: an owner fingerprint is a hash of the id alone, so the words must match too.
      const sameReport =
        existing.message === clean.message && existing.steps === clean.steps && existing.source === clean.source
      if (existing.screenshot_unavailable && sameReport && again && again !== 'unavailable') {
        const file = `${fingerprint}.${EXT[clean.screenshot?.mime ?? ''] ?? 'img'}`
        // The picture goes first: a report that names a file must never be on disk without it.
        writeFileAtomic(join(d.open, file), again.bytes, 0o600, DURABLE)
        const { screenshot_unavailable: _u, screenshot_unavailable_reason: _r, ...rest } = existing
        writeJsonAtomic(path, { ...rest, screenshot_file: file }, 0o600, DURABLE)
        return { result: 'repaired', fingerprint, count: existing.count, path }
      }
      return { result: 'duplicate', fingerprint, count: existing.count, path }
    }
    const next = mergeRepeat(existing, clean, seenAt)
    writeJsonAtomic(path, next, 0o600, DURABLE)
    return { result: 'merged', fingerprint, count: next.count, path }
  }
  const closedPath = join(d.closed, `${fingerprint}.json`)
  const closed = readJsonFile<StoredProblem>(closedPath)
  // A closed report that comes again is still that report: the relay sends an owner's one again after a deploy, an operator
  // requeues one, and the Mac's own seen-id memory only reaches back 8 days. It is answered as a duplicate, never opened again.
  if (closed && closed.v === 1 && closed.ids.includes(clean.id))
    return { result: 'duplicate', fingerprint, count: closed.count, path: closedPath }
  if (closed && closed.v === 1) {
    // A new repeat of a closed problem opens it again: the file MOVES back to open/ with its count and history, so the problem
    // lives in one place (`errors show` and `close` never meet two copies). The merged record is written over the closed copy
    // (atomically), then the picture and then the json are renamed into open/. Nothing here unlinks a closed file: an
    // `errors close` running meanwhile (another process) only renames open files to closed/, so at every point the problem is
    // whole in one folder or the other, and the next write or close finds it there.
    let next = mergeRepeat(closed, clean, seenAt)
    let pic = safePic(closed.screenshot_file) ? closed.screenshot_file : undefined
    if (!closed.screenshot_file && o.screenshot && o.screenshot !== 'unavailable') {
      // the closed file had no picture and this report has one: it is kept, as a first report's would be. The picture goes
      // first, beside the json that will name it: a report that names a file must never be on disk without it.
      pic = `${fingerprint}.${EXT[clean.screenshot?.mime ?? ''] ?? 'img'}`
      writeFileAtomic(join(d.closed, pic), o.screenshot.bytes, 0o600, DURABLE)
      const { screenshot_unavailable: _u, screenshot_unavailable_reason: _r, ...rest } = next
      next = { ...rest, screenshot_file: pic }
    }
    writeJsonAtomic(closedPath, next, 0o600, DURABLE)
    reopenSeam.step?.('closed-written')
    if (pic && existsSync(join(d.closed, pic))) {
      renameDurable(join(d.closed, pic), join(d.open, pic))
      reopenSeam.step?.('picture-moved')
    }
    renameDurable(closedPath, path)
    reopenSeam.step?.('json-moved')
    // a close that ran between the two renames took the picture back to closed/ without its json: it follows the json
    if (pic && existsSync(path) && !existsSync(join(d.open, pic)) && existsSync(join(d.closed, pic)))
      renameDurable(join(d.closed, pic), join(d.open, pic))
    return { result: 'filed', fingerprint, count: next.count, path }
  }
  const shot = o.screenshot
  const shotBytes = shot && shot !== 'unavailable' ? shot.bytes.length : 0
  // An owner report is never refused for room: the app already told them it was sent, and the relay has dropped its copy.
  // It makes what room it can (closed problems go first) and is filed either way. A report from another install is not the
  // owner's: past the cap it is refused like an automatic one, so other people cannot fill this Mac's disk.
  if (!makeRoom(home, shotBytes + 4096) && (clean.kind !== 'owner' || clean.source === 'install'))
    return { result: 'refused', fingerprint, reason: 'full' }
  const rec: StoredProblem = {
    v: 1,
    trust: 'external',
    fingerprint,
    source: clean.source,
    kind: clean.kind,
    name: clean.name,
    message: clean.message,
    frames: clean.frames,
    device: clean.device,
    routes: clean.routes,
    ...(clean.steps !== undefined ? { steps: clean.steps } : {}),
    versions_seen: [clean.versions],
    count: 1,
    first_seen: seenAt,
    last_seen: seenAt,
    truncated: clean.truncated,
    ids: [clean.id],
    ...(clean.install !== undefined ? { install: clean.install } : {}),
    ...(clean.attached !== undefined ? { attached: clean.attached } : {}),
  }
  if (shot === 'unavailable') {
    rec.screenshot_unavailable = true
    if (o.screenshotWhy) rec.screenshot_unavailable_reason = o.screenshotWhy
  } else if (shot) {
    const ext = EXT[clean.screenshot?.mime ?? ''] ?? 'img'
    const file = `${fingerprint}.${ext}`
    // The picture goes first: a report that names a file must never be on disk without it.
    writeFileAtomic(join(d.open, file), shot.bytes, 0o600, DURABLE)
    rec.screenshot_file = file
  }
  writeJsonAtomic(path, rec, 0o600, DURABLE)
  return { result: 'filed', fingerprint, count: 1, path }
}

export type ListedProblem = { fingerprint: string; closed: boolean; problem: StoredProblem | null; path: string }

export function listProblems(home: string, which: 'open' | 'closed' | 'all' = 'open'): ListedProblem[] {
  // One row per problem: a leftover copy in the other folder is not a second problem. The newer copy is the one that counts.
  const real = new Map<string, Entry>()
  for (const e of entries(home)) {
    if (!e.name.endsWith('.json')) continue
    const had = real.get(e.fingerprint)
    real.set(e.fingerprint, had ? newerCopy(had, e) : e)
  }
  return [...real.values()]
    .filter((e) => which === 'all' || (which === 'closed') === e.closed)
    .sort((a, b) => b.mtime - a.mtime)
    .map((e) => {
      const p = readJsonFile<StoredProblem>(e.path)
      return { fingerprint: e.fingerprint, closed: e.closed, path: e.path, problem: p && p.v === 1 ? p : null }
    })
}

/** Finds one problem by the start of its fingerprint. A prefix that matches two is refused, never guessed. */
export function findProblem(home: string, prefix: string): ListedProblem | 'none' | 'ambiguous' {
  if (!/^[0-9a-f]{4,32}$/.test(prefix)) return 'none'
  const hits = listProblems(home, 'all').filter((l) => l.fingerprint.startsWith(prefix))
  if (hits.length === 0) return 'none'
  if (hits.length > 1) return 'ambiguous'
  return hits[0] as ListedProblem
}

/** Moves a problem and its picture from open/ to closed/. A repeat after this moves it back, count and all. */
export function closeProblem(home: string, fingerprint: string): boolean {
  const d = problemDirs(home)
  ensureDir(d.closed)
  healProblem(home, fingerprint)
  let moved = false
  for (const e of entries(home)) {
    if (e.closed || e.fingerprint !== fingerprint) continue
    renameSync(e.path, join(d.closed, e.name))
    moved = true
  }
  return moved
}

export function screenshotPath(home: string, l: ListedProblem): string | undefined {
  const f = l.problem?.screenshot_file
  if (!f || f.includes('/') || f.includes('..')) return undefined
  const p = join(l.closed ? problemDirs(home).closed : problemDirs(home).open, f)
  return existsSync(p) ? p : undefined
}
