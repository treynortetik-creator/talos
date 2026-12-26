// The small files `talos-app relay ...` and the bridge's auto-update keep in the Talos home (shapes: packages/protocol/src/relay-redeploy.ts):
//   relay-connect.json            how this install may redeploy its relay (no token in it, ever)
//                                 `credential_ref` names the key store item of its token (`relay:<ref>`), written before the file; a file
//                                 without one is from before refs, and its token is the fixed item `relay`. Only the bridge reads it.
//   relay-auto.json               when the bridge last looked, and the one redeploy attempt it is following
//   relay-redeploy-request.json   (via "app") what the bridge asks the Mac app to do
//   relay-redeploy-result.json    (via "app") what the Mac app answers
// Every write is atomic and 0600, and refused when the file is a symlink; every read refuses to follow one.
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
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
import { diskSync, fileMode, removeFile, writeJsonAtomic } from '../fsutil.ts'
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

/** The file's text, or undefined when it is missing, too big or a symlink. */
function readTextNoFollow(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    if (fstatSync(fd).size > MAX_FILE_BYTES) return undefined
    return readFileSync(fd, 'utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** The file's JSON, or undefined when it is missing, too big, not JSON or a symlink. */
function readNoFollow(path: string): unknown {
  const text = readTextNoFollow(path)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Writes `value` as a 0600 file, refusing when something that is a symlink is already there. */
export function writeOwnFile(path: string, value: unknown, mode = 0o600): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`${path} is a symlink, so nothing is written there.`)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  writeJsonAtomic(path, value, mode)
}

export type Connection = { file: RelayConnectFileT; raw: Record<string, unknown> }

/** The connection, or undefined when there is none (or the file is unreadable: then nothing is redeployed). A `credential_ref` that is
 *  there but not of the shape connect writes makes the file unreadable too, so a reader never guesses another item for it. */
export function readConnection(home: string): Connection | undefined {
  return parseConnection(readNoFollow(connectPath(home)))
}

function parseConnection(raw: unknown): Connection | undefined {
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

/** True only when the configured relay address is the host this connection was made for (`relay_host`, or `domain` in a file from
 *  before that field). A record that names neither has nothing to compare, so it does NOT match: a redeploy for another address
 *  would hit the wrong relay, and a missing comparison must refuse. */
export function relayMatchesConnection(conn: RelayConnectFileT, relayUrl: string): boolean {
  const expected = conn.relay_host ?? conn.domain
  if (!expected) return false
  try {
    return new URL(relayUrl).hostname.toLowerCase() === expected.toLowerCase()
  } catch {
    return false
  }
}

/** The lower-case host of a relay address, or undefined when there is none or it does not parse. */
export const relayHostOf = (url: string | undefined): string | undefined => {
  try {
    return url ? new URL(url).hostname.toLowerCase() : undefined
  } catch {
    return undefined
  }
}

/** The relay host a pin may record: the configured address's host, only when the connection file may carry it (the same Hostname
 *  rule as the file's schema). Undefined for no address, one that does not parse, and a host the file would refuse (a trailing dot,
 *  an underscore, an IPv6 address). The pin and `relay status` both ask this, so status never promises a pin that cannot be made. */
export function pinnableRelayHost(relayUrl: string | undefined): string | undefined {
  const host = relayHostOf(relayUrl)
  return host && RelayConnectFile.safeParse({ ...PIN_PROBE, relay_host: host }).success ? host : undefined
}
const PIN_PROBE = {
  v: 1,
  via: 'app',
  project_id: 'probe-project',
  environment_id: 'probe-environment',
  service_id: 'probe-service',
  auto_update: false,
}

/** What is said, once, when an app-made connection gets its relay address recorded (never the address itself). */
export const PINNED_LINE = 'relay: recorded the relay address for the app-made connection'

/** The Talos app writes its connection (`via: "app"`) without `relay_host`. The first read that needs the host check records the
 *  configured relay host in the file, once; from then on the host guard holds as for any other connection. A token connection that
 *  names no host is never pinned (it is refused until a reconnect), and neither is one with no valid configured host.
 *  "done": nothing to do (or nothing that may be done: the guard decides); "pinned": the file was rewritten; "failed": it could not be;
 *  "skipped": the file changed while the pin was being made (a connect landed), so nothing was replaced and the next run tries again.
 *  The new copy is written to a temp file first; only then is the file read again and its raw bytes compared with the first read,
 *  immediately before the rename. That narrows the window in which a connect landing at the same moment could be overwritten to the
 *  gap between that compare and the rename; closing it needs one lock taken by both (docs/FOLLOWUPS.md, "Relay pin").
 *  `afterTemp` is a test seam: it runs once the temp file is written, before the compare. */
export function pinAppRelayHost(
  home: string,
  relayUrl: string | undefined,
  say: (line: string) => void,
  afterTemp?: () => void,
): 'done' | 'pinned' | 'failed' | 'skipped' {
  const host = pinnableRelayHost(relayUrl)
  const path = connectPath(home)
  const text = readTextNoFollow(path)
  let json: unknown
  try {
    json = text === undefined ? undefined : JSON.parse(text)
  } catch {
    json = undefined
  }
  const cur = parseConnection(json)
  if (!host || !text || !cur || cur.file.via !== 'app' || cur.file.relay_host || cur.file.domain) return 'done'
  const mode = fileMode(path) ?? 0o600
  const tmp = join(home, `.${Math.random().toString(36).slice(2)}.tmp`)
  try {
    try {
      const fd = openSync(tmp, 'wx', mode)
      try {
        const bytes = Buffer.from(`${JSON.stringify({ ...cur.raw, relay_host: host }, null, 2)}\n`)
        for (let done = 0; done < bytes.length; ) {
          const n = diskSync.write(fd, bytes, done)
          if (!(n > 0)) throw new Error(`short write: ${done} of ${bytes.length} bytes written`)
          done += n
        }
        diskSync.fsync(fd)
      } finally {
        closeSync(fd)
      }
      chmodSync(tmp, mode)
      afterTemp?.()
      // read again right before the rename: a connect that landed since the first read is never replaced by this older copy
      if (readTextNoFollow(path) !== text) {
        removeFile(tmp)
        return 'skipped'
      }
      renameSync(tmp, path)
    } catch (e) {
      removeFile(tmp)
      throw e
    }
  } catch {
    return 'failed'
  }
  say(PINNED_LINE)
  return 'pinned'
}

/** What is said when the host guard refuses (never the host itself). */
export const RELAY_PAUSED_TEXT =
  'Automatic relay updates are paused: the relay address changed. Run `talos-app relay connect` again.'

/** True when any file is at the connection path (a connected home, an old-format file included). */
export function connectFileExists(home: string): boolean {
  try {
    lstatSync(connectPath(home))
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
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

export const writeConnection = (
  home: string,
  value: RelayConnectFileT | Record<string, unknown>,
  mode?: number,
): void => writeOwnFile(connectPath(home), value, mode)

/** Removes the four files; a missing one counts as removed. Returns the paths that could not be removed. */
export const removeConnectionFiles = (home: string): string[] => {
  const failed: string[] = []
  for (const p of [connectPath(home), statePath(home), requestPath(home), resultPath(home)]) {
    try {
      unlinkSync(p)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(p)
    }
  }
  return failed
}

/** A connection to a different project, environment or service is a different relay: what was tried for the old one is forgotten.
 *  Returns the paths that could not be removed (a missing file counts as removed). */
export function forgetAttemptsIfTargetChanged(
  home: string,
  before: RelayConnectFileT | undefined,
  after: RelayConnectFileT,
): string[] {
  if (
    before &&
    before.project_id === after.project_id &&
    before.environment_id === after.environment_id &&
    before.service_id === after.service_id
  )
    return []
  const failed: string[] = []
  for (const p of [statePath(home), requestPath(home), resultPath(home)]) {
    try {
      unlinkSync(p)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(p)
    }
  }
  return failed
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
  /** A failed attempt: the relay had not come back when it ended, so the bridge never sends this release again by itself. */
  took_down?: true
  /** via "app": the app's own short text for a failure, shown by `relay status` only. */
  detail?: string
  /** The last time a look at the relay was made for it (the bridge looks at most every 20 s). */
  polled_at?: number
}
/** A notice the bridge could not post yet: kept with its message id so a later try is the same message, never a second one. */
export type PendingNotice = { id: string; text: string }
const MAX_PENDING = 5
/** `paused`: the "updates are paused" notice for the current host mismatch is already queued (cleared when the host matches again). */
export type AutoState = { v: 1; checked_at?: number; attempt?: Attempt; pending?: PendingNotice[]; paused?: true }

const SEMVER_X = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/

export function readState(home: string): AutoState {
  const s = readNoFollow(statePath(home)) as Partial<AutoState> | undefined
  const out: AutoState = { v: 1 }
  if (typeof s?.checked_at === 'number') out.checked_at = s.checked_at
  if (s?.paused === true) out.paused = true
  if (Array.isArray(s?.pending)) {
    const pending = (s.pending as Array<Partial<PendingNotice> | null>)
      .filter(
        (n): n is PendingNotice =>
          typeof n?.id === 'string' && n.id.length <= 64 && typeof n.text === 'string' && n.text.length <= 400,
      )
      .map((n) => ({ id: n.id, text: n.text }))
      .slice(-MAX_PENDING)
    if (pending.length) out.pending = pending
  }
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
      ...(a.took_down === true ? { took_down: true } : {}),
      ...(typeof a.detail === 'string' ? { detail: a.detail.slice(0, 120) } : {}),
      ...(typeof a.polled_at === 'number' ? { polled_at: a.polled_at } : {}),
    }
  return out
}
/** A write that does not name `pending` keeps the notices already waiting (the many state writes of an attempt must not drop them). */
export function writeState(home: string, s: AutoState): void {
  const pending = 'pending' in s ? s.pending : readState(home).pending
  const { pending: _own, ...rest } = s
  writeOwnFile(statePath(home), pending?.length ? { ...rest, pending } : rest)
}

export function addPending(home: string, n: PendingNotice): void {
  const cur = readState(home)
  writeState(home, { ...cur, pending: [...(cur.pending ?? []), n].slice(-MAX_PENDING) })
}

export function removePending(home: string, id: string): void {
  const cur = readState(home)
  const pending = (cur.pending ?? []).filter((n) => n.id !== id)
  writeState(home, { ...cur, pending })
}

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
