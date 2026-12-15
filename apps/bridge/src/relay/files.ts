// The small files `talos-app relay ...` and the bridge's auto-update keep in the Talos home (shapes: packages/protocol/src/relay-redeploy.ts):
//   relay-connect.json            how this install may redeploy its relay (no token in it, ever)
//                                 `credential_ref` names the key store item of its token (`relay:<ref>`), written before the file; a file
//                                 without one is from before refs, and its token is the fixed item `relay`. Only the bridge reads it.
//   relay-auto.json               when the bridge last looked, and the one redeploy attempt it is following
//   relay-redeploy-request.json   (via "app") what the bridge asks the Mac app to do
//   relay-redeploy-result.json    (via "app") what the Mac app answers
// Every write is atomic and 0600, and refused when the file is a symlink; every read refuses to follow one.
import { randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  RELAY_CONNECT_FILE,
  RELAY_REDEPLOY_REQUEST_FILE,
  RELAY_REDEPLOY_RESULT_FILE,
  RelayConnectFile,
  type RelayConnectFileT,
  type RelayRedeployErrorCodeT,
  RelayRedeployRequest,
  RelayRedeployResult,
  type SecretStore,
} from '@talos-app/protocol'
import { removeFile, writeJsonAtomic } from '../fsutil.ts'
import { homeScopedStore } from '../secrets/home-scope.ts'

/** The key store item of the Railway token. A keychain is shared by every Talos home, so the store is always wrapped by
 *  railwayStore: the item lives under `com.talos.app.railway.<h>` (secrets/home-scope.ts), one per home, like the peer secrets. */
export const RAILWAY_SERVICE = 'com.talos.app.railway'
/** The key store account of a token saved before connections named their own: one fixed item per home. Read only when the connection
 *  file has no `credential_ref`, and removed by the next successful connect. */
export const RAILWAY_ACCOUNT = 'relay'
/** A connection's own token ref: random, in `relay-connect.json` as `credential_ref`; its token is the item `relay:<ref>`. */
const TOKEN_REF_SHAPE = /^[A-Za-z0-9_-]{16,40}$/
export const newTokenRef = (): string => randomBytes(15).toString('base64url')
export const refAccount = (ref: string): string => `relay:${ref}`
export const railwayStore = (store: SecretStore, home: string): SecretStore =>
  homeScopedStore(store, home, { kind: 'railway' })

export const connectPath = (home: string): string => join(home, RELAY_CONNECT_FILE)
export const statePath = (home: string): string => join(home, 'relay-auto.json')
export const requestPath = (home: string): string => join(home, RELAY_REDEPLOY_REQUEST_FILE)
export const resultPath = (home: string): string => join(home, RELAY_REDEPLOY_RESULT_FILE)

const MAX_FILE_BYTES = 64 * 1024

/** The file's JSON, or undefined when it is missing, too big, not JSON or a symlink. */
function readNoFollow(path: string): unknown {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    if (fstatSync(fd).size > MAX_FILE_BYTES) return undefined
    return JSON.parse(readFileSync(fd, 'utf8'))
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Writes `value` as a 0600 file, refusing when something that is a symlink is already there. */
export function writeOwnFile(path: string, value: unknown): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`${path} is a symlink, so nothing is written there.`)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  writeJsonAtomic(path, value, 0o600)
}

export type Connection = { file: RelayConnectFileT; raw: Record<string, unknown> }

/** The connection, or undefined when there is none (or the file is unreadable: then nothing is redeployed). A `credential_ref` that is
 *  there but not of the shape connect writes makes the file unreadable too, so a reader never guesses another item for it. */
export function readConnection(home: string): Connection | undefined {
  const raw = readNoFollow(connectPath(home))
  const parsed = RelayConnectFile.safeParse(raw)
  if (!parsed.success) return undefined
  const ref = (raw as Record<string, unknown>).credential_ref
  if (ref !== undefined && !(typeof ref === 'string' && TOKEN_REF_SHAPE.test(ref))) return undefined
  return { file: parsed.data, raw: raw as Record<string, unknown> }
}

/** The key store account that holds THIS connection's token: its own `relay:<ref>`, or (a file written before refs) the old fixed one. */
export function tokenAccountOf(c: Connection | undefined): string {
  const ref = c?.raw.credential_ref
  return typeof ref === 'string' ? refAccount(ref) : RAILWAY_ACCOUNT
}

/** The ref the connection file names, read from the raw file alone (no schema): a file that is damaged but still names its item
 *  is how that item is found to be removed. Undefined when there is no file, no ref, or one not of the shape connect writes. */
export function readRawRef(home: string): string | undefined {
  const ref = (readNoFollow(connectPath(home)) as Record<string, unknown> | undefined)?.credential_ref
  return typeof ref === 'string' && TOKEN_REF_SHAPE.test(ref) ? ref : undefined
}

// ---- refs not yet (or no longer) named by the file -------------------------------------------------------------------------------
// The key store cannot be listed, so a `relay:<ref>` item that no file names (a connect killed between its token and its file, the
// loser of two overlapping connects, a delete the key store refused) could never be found again. Every connect marks its ref here
// BEFORE it stores the token: one small 0600 file per ref in `relay-connect-refs/`, named by the ref. (One file per ref, not one list,
// so two connects never overwrite each other's entry.) State "pending": the connect is still running; "done": it has finished.
// Connect and disconnect delete every marked item the connection file does not name, then remove its mark; a refused delete keeps it.
const refsDir = (home: string): string => join(home, 'relay-connect-refs')
/** A "pending" mark older than this belongs to a connect that died: it is cleaned like a finished one. */
export const PENDING_STALE_MS = 10 * 60_000
export type RefMark = { ref: string; state: 'pending' | 'done'; at: number }

export function markRef(home: string, ref: string, state: RefMark['state']): void {
  const dir = refsDir(home)
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a plain folder, so nothing is written there.`)
  writeOwnFile(join(dir, ref), { v: 1, state })
}

export const unmarkRef = (home: string, ref: string): void => removeFile(join(refsDir(home), ref))

/** Every marked ref (names that are not of the ref shape, and anything that is not a plain file, are ignored). */
export function listRefs(home: string): RefMark[] {
  const dir = refsDir(home)
  const out: RefMark[] = []
  try {
    if (!lstatSync(dir).isDirectory()) return out
    for (const name of readdirSync(dir)) {
      if (!TOKEN_REF_SHAPE.test(name)) continue
      const st = lstatSync(join(dir, name))
      if (!st.isFile()) continue
      const j = readNoFollow(join(dir, name)) as { state?: unknown } | undefined
      out.push({ ref: name, state: j?.state === 'done' ? 'done' : 'pending', at: st.mtimeMs })
    }
  } catch {
    // no folder, or one that cannot be read: nothing is marked
  }
  return out
}

/** True when a file is there that is not a readable connection (so "not connected" is not said about it). */
export function connectionFileBroken(home: string): boolean {
  try {
    lstatSync(connectPath(home))
  } catch {
    return false
  }
  return readConnection(home) === undefined
}

export const writeConnection = (home: string, value: RelayConnectFileT | Record<string, unknown>): void =>
  writeOwnFile(connectPath(home), value)

export const removeConnectionFiles = (home: string): void => {
  for (const p of [connectPath(home), statePath(home), requestPath(home), resultPath(home)]) removeFile(p)
}

// ---- what the bridge is following -------------------------------------------------------------------------------------------------

export type Attempt = {
  release: string
  at: number
  state: 'sent' | 'on' | 'failed'
  /** Who asked: the owner's command, or the bridge's own auto-update (only that one posts rows). */
  by: 'cli' | 'auto'
  via: 'token' | 'app'
  /** via "app": the request this attempt wrote. */
  id?: string
  /** A failed attempt: when the bridge saw it fail (the 24-hour wait counts from here; `at` stays the request time for the ten minutes). */
  failed_at?: number
  /** A failed attempt: the plain reason. */
  reason?: string
  /** via "app": the app's own short text for a failure, shown by `relay status` only. */
  detail?: string
  /** The last time a look at the relay was made for it (the bridge looks at most every 20 s). */
  polled_at?: number
}
export type AutoState = { v: 1; checked_at?: number; attempt?: Attempt }

const SEMVER_X = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/

export function readState(home: string): AutoState {
  const s = readNoFollow(statePath(home)) as Partial<AutoState> | undefined
  const out: AutoState = { v: 1 }
  if (typeof s?.checked_at === 'number') out.checked_at = s.checked_at
  const a = s?.attempt as Partial<Attempt> | undefined
  if (
    a &&
    typeof a.release === 'string' &&
    SEMVER_X.test(a.release) &&
    typeof a.at === 'number' &&
    (a.state === 'sent' || a.state === 'on' || a.state === 'failed') &&
    (a.by === 'cli' || a.by === 'auto') &&
    (a.via === 'token' || a.via === 'app')
  )
    out.attempt = {
      release: a.release,
      at: a.at,
      state: a.state,
      by: a.by,
      via: a.via,
      ...(typeof a.id === 'string' ? { id: a.id } : {}),
      ...(typeof a.failed_at === 'number' ? { failed_at: a.failed_at } : {}),
      ...(typeof a.reason === 'string' ? { reason: a.reason.slice(0, 200) } : {}),
      ...(typeof a.detail === 'string' ? { detail: a.detail.slice(0, 120) } : {}),
      ...(typeof a.polled_at === 'number' ? { polled_at: a.polled_at } : {}),
    }
  return out
}
export const writeState = (home: string, s: AutoState): void => writeOwnFile(statePath(home), s)

// ---- the app's two files ----------------------------------------------------------------------------------------------------------

/** Writes the one request (a new one replaces the old) and returns its id. */
export function writeRequest(home: string, release: string, now: number): string {
  const id = `rq_${randomBytes(15).toString('base64url')}`
  writeOwnFile(requestPath(home), RelayRedeployRequest.parse({ v: 1, id, release, requested_at: now }))
  return id
}

export type AppResult =
  | { state: 'none' }
  | { state: 'ok' }
  | { state: 'failed'; code: RelayRedeployErrorCodeT; detail?: string }

/** The app's answer to THIS request: the same id and the same release, else none (a stale or foreign result is not believed). */
export function readResult(home: string, id: string, release: string): AppResult {
  const r = RelayRedeployResult.safeParse(readNoFollow(resultPath(home)))
  if (!r.success || r.data.id !== id || r.data.release !== release) return { state: 'none' }
  if (r.data.ok) return { state: 'ok' }
  return { state: 'failed', code: r.data.code ?? 'other', ...(r.data.error ? { detail: r.data.error } : {}) }
}
