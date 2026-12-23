// Pending app requests, shared by the live bridge and the hook processes through files (M5.2, M5.5). One schema
// (AppPendingRequest). A claim is an atomic rename into claimed/, so only one process wins it.
import { readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { AppPendingRequest, type AppPendingRequestT, AppRequestId, CaptureId, IsoTs, jcs } from '@talos-app/protocol'
import type { z } from 'zod'
import { ensureDir, writeJsonAtomic } from '../fsutil.ts'
import type { AppPaths } from './paths.ts'

/** A pending file that has been claimed by a PreToolUse call: the request plus the call that took it. */
export const ClaimedRequest = AppPendingRequest.extend({ tool_use_id: CaptureId, claimed_at: IsoTs })
export type ClaimedRequestT = z.infer<typeof ClaimedRequest>

/** Pending timeouts (M5.5). */
export const AUTHORISED_UNCLAIMED_MS = 120_000
export const CLAIM_TO_POST_MS = 120_000
export const CARD_GRACE_MS = 120_000
export const TOMBSTONE_MS = 10 * 60_000

export function ensureAppDirs(p: AppPaths): void {
  for (const d of [p.dir, p.resources, p.captures, p.pending, p.claimed]) ensureDir(d)
}

const fileOf = (dir: string, id: string) => join(dir, `${id}.json`)
/** A request ended while the disk had no room for its tombstone: the old file under this name (see `endPending`). */
const endedName = (id: string) => `${id}.ended.json`

/** The request in one pending file. The name decides when it says "ended": whatever the text still says, it is a tombstone. */
function parsePending(dir: string, name: string): AppPendingRequestT | undefined {
  const f = join(dir, name)
  const r = AppPendingRequest.safeParse(JSON.parse(readFileSync(f, 'utf8')))
  if (!r.success) return undefined
  if (name === `${r.data.request_id}.json`) return r.data
  if (name !== endedName(r.data.request_id)) return undefined
  const until = new Date(Math.round(statSync(f).mtimeMs) + TOMBSTONE_MS).toISOString()
  return { ...r.data, state: 'expired', expires_at: until }
}

export function writePending(p: AppPaths, req: AppPendingRequestT): void {
  const parsed = AppPendingRequest.parse(req)
  ensureDir(p.pending)
  writeJsonAtomic(fileOf(p.pending, parsed.request_id), parsed, 0o600)
}

export function readPending(p: AppPaths, id: string): AppPendingRequestT | undefined {
  if (!AppRequestId.safeParse(id).success) return undefined
  for (const name of [`${id}.json`, endedName(id)]) {
    try {
      const r = parsePending(p.pending, name)
      if (r) return r
    } catch {
      // not there, or not readable
    }
  }
  return undefined
}

/**
 * Ends a request: its file becomes an `expired` tombstone for TOMBSTONE_MS, so the gate refuses a late call. Never throws. The
 * tombstone is a new file and a full disk has no room for one: then the old file is renamed, which needs none, and its name says
 * it ended. Deleting it is the last resort, because the gate knows nothing of a request with no file and lets the call pass.
 */
export function endPending(p: AppPaths, req: AppPendingRequestT, nowMs: number, warn?: Warn): void {
  try {
    writePending(p, { ...req, state: 'expired', expires_at: new Date(nowMs + TOMBSTONE_MS).toISOString() })
  } catch (e) {
    warn?.('app request tombstone not written', { error: (e as Error).message })
    const from = fileOf(p.pending, req.request_id)
    try {
      utimesSync(from, nowMs / 1000, nowMs / 1000) // its 10 minutes start now
      renameSync(from, join(p.pending, endedName(req.request_id)))
    } catch {
      removePending(p, req.request_id)
    }
  }
}

export function removePending(p: AppPaths, id: string): void {
  if (!AppRequestId.safeParse(id).success) return
  for (const f of [fileOf(p.pending, id), join(p.pending, endedName(id)), fileOf(p.claimed, id)]) {
    try {
      unlinkSync(f)
    } catch {
      // already gone
    }
  }
}

export type PendingListing = {
  requests: AppPendingRequestT[]
  /** Files that exist but do not parse, with their age in ms. The gate treats a recent one as an error (fail closed). */
  corrupt: Array<{ file: string; ageMs: number }>
}

export function listPending(p: AppPaths, nowMs: number): PendingListing {
  const out: PendingListing = { requests: [], corrupt: [] }
  let names: string[]
  try {
    names = readdirSync(p.pending)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return out
    throw e
  }
  for (const n of names) {
    if (!n.endsWith('.json') || n.startsWith('.')) continue
    const f = join(p.pending, n)
    try {
      const r = parsePending(p.pending, n)
      if (r) out.requests.push(r)
      else out.corrupt.push({ file: n, ageMs: nowMs - statSync(f).mtimeMs })
    } catch {
      let age = 0
      try {
        age = nowMs - statSync(f).mtimeMs
      } catch {
        continue // vanished between readdir and read: someone claimed it
      }
      out.corrupt.push({ file: n, ageMs: age })
    }
  }
  return out
}

/**
 * The captures still in use: each claimed request linked to a tool call takes its result from one. Every pruner keeps them.
 * Throws when the claimed requests cannot all be read (the folder cannot be listed, or a file cannot be read, or is a recent
 * one that is not a request): then which captures are in use is not known. A file that is not a request and is older than a
 * claim can live is dropped (see `listClaimed`), so it cannot stop pruning for good.
 */
export function linkedCaptureIds(p: AppPaths, nowMs: number, warn?: Warn): Set<string> {
  const keep = new Set<string>()
  for (const c of listClaimed(p, { strict: { nowMs, warn } }))
    if (c.linked) keep.add((c.req as ClaimedRequestT).tool_use_id)
  return keep
}

type Warn = (msg: string, fields: Record<string, unknown>) => void

/**
 * The claimed requests. A file that is half-written, gone or not a request is skipped, and a folder that cannot be listed holds
 * none. With `strict`, a folder or file that is not there is skipped and a read failure throws; a file that reads but is not a
 * request is removed once it is older than `CLAIM_TO_POST_MS` (no call still waits on it), and throws while it is newer.
 */
export function listClaimed(
  p: AppPaths,
  o: { strict?: { nowMs: number; warn?: Warn | undefined } } = {},
): Array<{ req: ClaimedRequestT | AppPendingRequestT; linked: boolean; mtimeMs: number }> {
  const out: Array<{ req: ClaimedRequestT | AppPendingRequestT; linked: boolean; mtimeMs: number }> = []
  const gone = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'
  let names: string[]
  try {
    names = readdirSync(p.claimed)
  } catch (e) {
    if (o.strict && !gone(e)) throw e
    return out
  }
  for (const n of names) {
    if (!n.endsWith('.json') || n.startsWith('.')) continue
    const f = join(p.claimed, n)
    try {
      const text = readFileSync(f, 'utf8')
      const mtimeMs = statSync(f).mtimeMs
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        // stays undefined: not a request
      }
      const linked = ClaimedRequest.safeParse(raw)
      if (linked.success) {
        out.push({ req: linked.data, linked: true, mtimeMs })
        continue
      }
      const bare = AppPendingRequest.safeParse(raw)
      if (bare.success) out.push({ req: bare.data, linked: false, mtimeMs })
      else if (o.strict) {
        if (!(o.strict.nowMs - mtimeMs > CLAIM_TO_POST_MS)) throw new Error(`claimed request ${n} is not a request`)
        unlinkSync(f)
        o.strict.warn?.('dropped a stale claimed file that is not a request', { file: n })
      }
    } catch (e) {
      // half-written or gone
      if (o.strict && !gone(e)) throw e
    }
  }
  return out
}

export function readClaimedByToolUse(p: AppPaths, toolUseId: string): ClaimedRequestT | undefined {
  for (const c of listClaimed(p))
    if (c.linked && (c.req as ClaimedRequestT).tool_use_id === toolUseId) return c.req as ClaimedRequestT
  return undefined
}

/**
 * Takes the request by renaming it into claimed/. Exactly one caller wins: a rename of a file that is already gone throws.
 * Returns false for a loser (or a request that vanished). The winner then links the call that took it.
 */
export function claim(p: AppPaths, req: AppPendingRequestT, toolUseId: string, nowIso: string): boolean {
  ensureDir(p.claimed)
  try {
    renameSync(fileOf(p.pending, req.request_id), fileOf(p.claimed, req.request_id))
  } catch {
    return false
  }
  writeJsonAtomic(
    fileOf(p.claimed, req.request_id),
    ClaimedRequest.parse({ ...req, tool_use_id: toolUseId, claimed_at: nowIso }),
    0o600,
  )
  return true
}

/** JCS equality: `1.0` and `1` are the same number, key order is irrelevant. */
export function sameArguments(a: unknown, b: unknown): boolean {
  try {
    return jcs(a) === jcs(b)
  } catch {
    return false
  }
}

/** The state a request is really in at `nowMs`: a deadline that passed before the bridge swept it counts as a tombstone. */
export function effectiveState(
  req: AppPendingRequestT,
  nowMs: number,
): { state: 'authorised' | 'awaiting_card' | 'expired' | 'gone' } {
  const deadline = Date.parse(req.expires_at)
  if (!Number.isFinite(deadline)) return { state: 'expired' }
  if (req.state === 'expired') return { state: nowMs <= deadline ? 'expired' : 'gone' }
  if (nowMs <= deadline) return { state: req.state }
  return { state: nowMs <= deadline + TOMBSTONE_MS ? 'expired' : 'gone' }
}

export { AppRequestId }
