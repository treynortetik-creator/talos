// `talos-app join --link <text> | --host <h> --code <c> [--replace] [--dev] [--json]`, and `talos-app join --undo [--json]`: join a
// server someone else hosts, with the invite they sent. No Terminal: the Mac app runs it and reads the one JSON line.
//
// `talos-app join --ask --host <h> [--name <n>]` needs no invite: a connected device of the owner lets this Mac in (new-mac-ask.ts).
//
// `--own` with `--link -`: the person set this server up at a host (the app's page "Use Talos on your phone"). The text is its address, the
// code is the one `talos-app own-server code` keeps, and the server is looked at before it is sent that code.
//
// What it guarantees, because an invite comes from someone else:
// - A computer that already works with another server is never repointed without `--replace` (the app passes it after the owner
//   says yes). The refusal comes BEFORE anything is written (not even a lock) and before the new server is contacted:
//   {ok:false, need:"replace", ...}.
// - Joining another server (--replace) uses a FRESH key made for that server; one key is never shared across relays. The old key
//   and URL are kept (bridge.key.replaced, TALOS_APP_RELAY_URL_PREV) so `join --undo` can put them back, until the next successful join.
// - The relay URL is saved only after the relay said ok AND accepted one signed request from the key. A failed join changes nothing
//   that works. A lost answer is safe to retry: the same key and code get ok again.
// - A swap (or an undo) is marked in join.swap, with a phase, and is repaired by the next join or --undo. The marker is only
//   believed when the rest of the state says the same thing (the address kept in bridge.env, the key kept aside, the swap's id):
//   a planted file cannot make a repair point the relay address or the key anywhere.
// - One join at a time (a lock file with the holder's token). Every key file is written by keys.ts `writeKeyFile`: staged in the
//   fully denied join-keys/ folder, flushed, then renamed onto its name, so private-key bytes never sit under a name a session can read.
// The fingerprint is worked out here from the key, never taken from the server.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  bridgeKeyFingerprintFromB64,
  isDevInvite,
  JOIN_CODE_RE,
  parseInvite,
  RELAY_DESCRIPTOR_PATH,
  RelayDescriptorRead,
  signJoinMarker,
  verifyJoinMarker,
} from '@talos-app/protocol'
import type { CliIO } from './cli-main.ts'
import { assertSecureRelayUrl, type BridgeEnv, type BridgePaths, parseEnvFile, paths } from './config.ts'
import { DeviceStore } from './devices.ts'
import { ensureDir, removeFile, writeFileAtomic, writeJsonAtomic } from './fsutil.ts'
import { type Lock, lockTestSeam, takeLock } from './join-lock.ts'
import { joinRequestBody, refusalWhy } from './join-replace.ts'
import { type RestartAsk, type RestartDep, restartNote, withRestart } from './join-restart.ts'
import { restorableKey } from './join-saved-key.ts'
import { linkFromStdin, StdinTimeout } from './join-stdin.ts'
import { JOIN_WHY, OWN_SERVER_WHY, OWN_WHY } from './join-text.ts'
import { readJsonCapped } from './json-capped.ts'
import {
  ensureKeyDirAt,
  type KeyMaterial,
  loadKeyFile,
  newStoredKey,
  plainKeyDirAt,
  storedKeyChecked,
  storedKeyOf,
  writeKeyFile,
} from './keys.ts'
import { blockedWhy, networkFetch, timeLimit } from './mac-network.ts'
import { forgetMovedAway } from './moved-away.ts'
import { askToTakeOver, type NewMacAsk, trustConnected } from './new-mac-ask.ts'
import { ownServerPaths } from './own-server-files.ts'
import { preInviteRelease } from './relay/invite-cli.ts'
import { RelayHttp } from './relay-http.ts'

export { JOIN_WHY }

export type JoinCliDeps = {
  /** Saves the relay URL and makes the config when missing (init, quietly). Throws when it cannot. Called only after the relay accepted the key. */
  init: (relayUrl: string) => Promise<void>
  /** TESTS: the HTTP calls (default `fetch`). */
  fetch?: typeof fetch
  /** TESTS: what `--link -` reads (default: the first line of stdin, at most 4 KiB, within ten seconds). */
  readStdin?: () => Promise<string>
  /** TESTS: the stream and the time limit of the default `--link -` read. */
  stdin?: NodeJS.ReadableStream
  stdinTimeoutMs?: number
  /** True when an agent session, not the app, is running this. */
  fromAgent?: boolean
  /** True when the environment allows a plain-http or loopback server (a developer's own relay, the tests): TALOS_APP_JOIN_DEV=1. */
  devAllowed?: boolean
  /** This Mac works with the server inside its own app (own-server.ts): leaving that one is no change of servers to ask about. */
  leavesOwn?: boolean
} & RestartDep

const REQUEST_MS = 20_000
const WRAPPERS = /^["'“”‘’<(\s]+|["'“”‘’>).,;:!?\s]+$/g
const URL_VAR = 'TALOS_APP_RELAY_URL'
const PREV_VAR = 'TALOS_APP_RELAY_URL_PREV'
const ID_VAR = 'TALOS_APP_RELAY_SWAP'
/** In TALOS_APP_RELAY_URL_PREV: the address before the swap was "none". */
const NONE = '-'

export type JoinResult =
  | { ok: true; host: string; fp: string; restart?: RestartAsk }
  /**
   * `need: 'replace'` (with `current_host`): this computer already works with another server; ask the owner, then run again with --replace.
   * `need: 'discard_unfinished'`: a signed change that cannot be finished is in the way; the app runs `join --discard-unfinished`.
   * `need: 'undo'` / `'rejoin'` (from --discard-unfinished, which has moved the marker aside and changed no key or address): this Mac's
   *   key and its server do not match; with the earlier server kept, the app offers `--undo`, otherwise a new invite.
   */
  | {
      ok: false
      code?: 'relay_too_old'
      release?: string
      why: string
      need?: 'replace' | 'discard_unfinished' | 'undo' | 'rejoin'
      current_host?: string
    }
/** `ask`: no invite. A connected device of the owner is asked instead (new-mac-ask.ts), and `code` is empty. */
export type Invite = { origin: string; host: string; code: string; ask?: NewMacAsk }

/** The invite named by the arguments, or null. `--link` is the whole pasted text; `--host` and `--code` are its two halves. */
export function inviteFrom(a: { link?: string; host?: string; code?: string }): Invite | null {
  if (a.link !== undefined) {
    const p = parseInvite(a.link)
    return p?.code ? { origin: p.origin, host: p.host, code: p.code } : null
  }
  if (a.host === undefined || a.code === undefined) return null
  const p = parseInvite(a.host)
  const code = a.code.replace(WRAPPERS, '')
  if (!p || !JOIN_CODE_RE.test(code)) return null
  return { origin: p.origin, host: p.host, code }
}

/** The host of a relay URL, or undefined (none set, or not a URL). */
function hostOf(url: string | undefined | null): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return undefined
  }
}

const swapPath = (p: BridgePaths) => join(p.home, 'join.swap')

function envLines(p: BridgePaths): string[] {
  try {
    return readFileSync(p.envFile, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l !== '')
  } catch {
    return []
  }
}

const lineIs = (line: string, name: string) => new RegExp(`^\\s*(export\\s+)?${name}\\s*=`).test(line)

/** One variable of bridge.env, read by the parser the bridge itself uses (quotes, `export`, comments), so both see the same value. */
function readEnvVar(p: BridgePaths, name: string): string | undefined {
  try {
    return parseEnvFile(readFileSync(p.envFile, 'utf8'))[name]
  } catch {
    return undefined
  }
}

/** Sets (value) or removes (null) variables of bridge.env, in one write, and keeps every other line. */
function setEnvVars(p: BridgePaths, vars: Record<string, string | null>): void {
  const kept = envLines(p).filter((l) => !Object.keys(vars).some((n) => lineIs(l, n)))
  for (const [n, v] of Object.entries(vars)) if (v !== null) kept.push(`${n}=${v}`)
  writeFileAtomic(p.envFile, kept.length ? `${kept.join('\n')}\n` : '', 0o600)
}

/** What a key file says about itself besides the key: its id and public half, and the host and swap it was made for. Never reads the private half. */
type KeyMeta = { key_id: string; public?: string; for_host?: string; swap_id?: string }
function keyMeta(path: string): KeyMeta | undefined {
  try {
    const r = JSON.parse(readFileSync(path, 'utf8')) as {
      key_id?: unknown
      public?: unknown
      for_host?: unknown
      swap_id?: unknown
    }
    if (typeof r.key_id !== 'string') return undefined
    return {
      key_id: r.key_id,
      ...(typeof r.public === 'string' ? { public: r.public } : {}),
      ...(typeof r.for_host === 'string' ? { for_host: r.for_host } : {}),
      ...(typeof r.swap_id === 'string' ? { swap_id: r.swap_id } : {}),
    }
  } catch {
    return undefined
  }
}

/** Writes `to` as the key in `from`, plus the given notes (for_host, swap_id). 0600, durably, staged in join-keys/ (keys.ts `writeKeyFile`). */
function copyKey(
  from: string,
  to: string,
  notes: { for_host?: string | undefined; swap_id?: string | undefined },
): void {
  writeKeyFile(to, {
    ...storedKeyOf(from),
    ...(notes.for_host !== undefined ? { for_host: notes.for_host } : {}),
    ...(notes.swap_id !== undefined ? { swap_id: notes.swap_id } : {}),
  })
}

/** Records, in bridge.key, the host this key is for (a key without it is not trusted for any other server). */
function stampKeyHost(p: BridgePaths, host: string): void {
  if (keyMeta(p.bridgeKey)?.for_host === undefined) copyKey(p.bridgeKey, p.bridgeKey, { for_host: host })
}

/** TESTS ONLY: the lock and the repair, taken directly. */
export { lockTestSeam }
export const takeJoinLock = takeLock
export const repairJoin = (p: BridgePaths, allowUndo: boolean, lock?: Lock) => repairSwap(p, allowUndo, lock)

/**
 * `rotate` and a join must not run at once (both move bridge.key): rotate takes the join lock, and refuses while a join's change is
 * unfinished (a signed marker that bridge.env backs). Returns the release function; throws with the reason when it must not run.
 */
export async function rotateGuard(p: BridgePaths): Promise<() => void> {
  const lock = takeLock(p)
  if (!lock) throw new Error('a join is running; run rotate again when it has finished')
  try {
    if (existsSync(swapPath(p))) {
      let s = await readSwap(p)
      if (s && envBacks(p, s) && s.kind === 'join' && s.phase === 'saved') {
        await repairSwap(p, false, lock) // a finished swap whose clean-up was cut short: only the leftovers go
        s = existsSync(swapPath(p)) ? await readSwap(p) : undefined
      }
      if (s && envBacks(p, s))
        throw new Error("a change to this Mac's server didn't finish; open Talos to finish it, then run rotate again")
    }
  } catch (e) {
    lock.release()
    throw e
  }
  return lock.release
}

/** Where the key made for joining `host` is kept: one file per server, so a join to another server never touches it. */
export const candidatePath = (p: BridgePaths, host: string) =>
  join(p.bridgeKeyJoinDir, `${createHash('sha256').update(host).digest('hex').slice(0, 16)}.key`)

/** Where the undo state a swap found (the key it was about to replace) is held until that swap is saved. */
export const keptPath = (p: BridgePaths, swapId: string) => join(p.bridgeKeyJoinDir, `kept-${swapId}.key`)

const plainKeyDir = (p: BridgePaths): boolean => plainKeyDirAt(p.bridgeKeyJoinDir)

/** The key made for joining `host` (a join that failed after the relay said ok is retried with the same one, so the relay's ok again reaches it). */
async function candidateKey(p: BridgePaths, host: string): Promise<KeyMaterial | undefined> {
  const path = candidatePath(p, host)
  ensureKeyDirAt(p.bridgeKeyJoinDir) // refuses a link, a file or another user's folder, before anything is read or written there
  try {
    if (keyMeta(path)?.for_host === host) {
      const k = await loadKeyFile(path)
      if (k) return k
    }
  } catch {
    // none, or not readable: a new one
  }
  removeFile(path)
  writeKeyFile(path, { ...(await newStoredKey()), for_host: host }, { exclusive: true })
  return loadKeyFile(path)
}

/** One signed request the relay must accept: proof that the key it just enrolled is the one this computer holds. */
async function relayAcceptsKey(origin: string, key: KeyMaterial, fetchFn: typeof fetch): Promise<boolean> {
  try {
    const http = new RelayHttp(
      origin,
      () => key,
      (i, init) => fetchFn(i, init),
      REQUEST_MS,
    )
    const res = await http.request('GET', `/bridge/digest?since=${encodeURIComponent(new Date().toISOString())}`)
    void res.body?.cancel() // the answer's body is not read: it comes from a server we are only testing
    return res.status === 200
  } catch {
    return false
  }
}

// ---- the swap marker -----------------------------------------------------------------------------------------------------

/**
 * The marker of a swap (a --replace) or an undo in progress: written first, phase `swapping` while the key and address move, `saved`
 * once they have, removed last. A marker is only a CLAIM: ids are not secret and a session can write this file, so a marker is
 * believed only when it is SIGNED, and then only when bridge.env and the key files back it as well:
 * - the signature covers the home folder, kind, phase, swap id, the address, the host, both key ids, the undo state it found and the
 *   signer (and a domain tag), so a real marker cannot be replayed against another swap or another home;
 * - the signer is the key that was in effect BEFORE the change (a join: the key being left; an undo: the key being restored), and only
 *   bridge.key and bridge.key.replaced are trusted to sign: files a session can neither read nor write, whole time. A candidate key
 *   (join-keys/) and bridge.key.undone never sign anything and are never trusted for a signature;
 * - bridge.env must carry the swap's id and the address it left (`-`: there was none).
 * A marker that fails any of this is ignored and left where it is: nothing is deleted, rolled back, finished or cleaned up for it.
 * The first join on a Mac with no key has no "before" key, so it writes no marker at all (a crash simply restarts the join).
 * join: `prev_url` is the address being left, `old_key_id` the key being left, `new_key_id` the key arriving, `held` the undo state
 *   (notes and kept key) of the PREVIOUS swap, which stays untouched in join-keys/kept-<id>.key until this swap is saved, and which a
 *   rollback puts back exactly.
 * undo: `prev_url` is the address being restored, `old_key_id` the key being restored, `new_key_id` the key being set aside.
 */
type Held = { prev: string; id: string; key_id: string }
type Swap = {
  kind: 'join' | 'undo'
  id: string
  phase: 'swapping' | 'saved'
  prev_url: string | null
  host: string
  old_key_id: string | null
  old_key_host?: string
  new_key_id: string
  held: Held | null
}

const realHome = (p: BridgePaths): string => {
  try {
    return realpathSync(p.home)
  } catch {
    return p.home
  }
}

/** Everything the marker's signature covers, in one fixed order. */
function markerBytes(p: BridgePaths, s: Swap, signer: string): string {
  const fields = [realHome(p), s.kind, s.phase, s.id, s.prev_url, s.host, s.old_key_id, s.new_key_id, s.held, signer]
  if (s.old_key_host !== undefined) fields.push(s.old_key_host)
  return JSON.stringify(fields)
}

/** Writes the marker durably, signed by `signKey` (the key in effect before the change). */
async function writeSwap(p: BridgePaths, s: Swap, signKey: KeyMaterial): Promise<void> {
  const sig = await signJoinMarker(signKey.privateKey, markerBytes(p, s, signKey.publicKeyB64))
  writeJsonAtomic(swapPath(p), { ...s, signer: signKey.publicKeyB64, sig }, 0o600, { durable: true })
}

/** The public halves of the only keys whose signature on a marker counts: bridge.key and bridge.key.replaced. */
function signerKeys(p: BridgePaths): string[] {
  return [p.bridgeKey, p.bridgeKeyReplaced].flatMap((f) => {
    const k = keyMeta(f)?.public
    return k ? [k] : []
  })
}

/** The marker in join.swap if it has the right shape AND a valid signature by a trusted key for these exact bytes; otherwise undefined. */
async function readSwap(p: BridgePaths): Promise<Swap | undefined> {
  try {
    const s = JSON.parse(readFileSync(swapPath(p), 'utf8')) as Partial<Swap> & { signer?: unknown; sig?: unknown }
    const h = s.held as Partial<Held> | null | undefined
    const ok =
      (s.kind === 'join' || s.kind === 'undo') &&
      typeof s.id === 'string' &&
      (s.phase === 'swapping' || s.phase === 'saved') &&
      (s.prev_url === null || typeof s.prev_url === 'string') &&
      typeof s.host === 'string' &&
      (s.old_key_host === undefined || typeof s.old_key_host === 'string') &&
      (s.old_key_id === null || typeof s.old_key_id === 'string') &&
      typeof s.new_key_id === 'string' &&
      (h === null ||
        (typeof h === 'object' &&
          typeof h.prev === 'string' &&
          typeof h.id === 'string' &&
          typeof h.key_id === 'string')) &&
      typeof s.signer === 'string' &&
      typeof s.sig === 'string'
    if (!ok || typeof s.signer !== 'string' || typeof s.sig !== 'string') return undefined
    if (!signerKeys(p).includes(s.signer)) return undefined
    const swap = s as Swap
    return (await verifyJoinMarker(s.signer, markerBytes(p, swap, s.signer), s.sig)) ? swap : undefined
  } catch {
    return undefined
  }
}

/** Does bridge.env say what a swap with this marker would have written: its id, and the address it left (or `-`)? Null prev_url is no exception. */
function envBacks(p: BridgePaths, s: Swap): boolean {
  return readEnvVar(p, ID_VAR) === s.id && readEnvVar(p, PREV_VAR) === (s.prev_url ?? NONE)
}

/** A signed, backed undo marker is waiting: only an explicit `--undo` may act on it; a plain join says so and stops. Reads only. */
async function undoPending(p: BridgePaths): Promise<boolean> {
  if (!existsSync(swapPath(p))) return false
  const s = await readSwap(p)
  return s !== undefined && s.kind === 'undo' && envBacks(p, s)
}

type Repair = 'none' | 'junk' | 'stale' | 'repaired' | 'cleaned' | 'dropped' | 'ignored'

/**
 * Puts a half-done swap right: 'repaired' (key and address changed back or forward), 'cleaned' (the swap had finished; only the
 * marker and the spent files went), 'dropped' (an undo that had not moved the key: its marker went, nothing else), 'none' (no marker),
 * 'stale' (a marker WE signed that bridge.env no longer backs: a leftover, safe to write over, left in place), 'junk' (a marker with no
 * valid signature by a trusted key) or 'ignored' (signed and backed, but the key files do not let it be repaired). For 'junk' and
 * 'ignored' nothing at all is changed, and no new marker is ever written over them.
 * `allowUndo` is true only for an explicit --undo: a join never acts on an undo marker.
 */
async function repairSwap(p: BridgePaths, allowUndo: boolean, lock?: Lock): Promise<Repair> {
  if (!existsSync(swapPath(p))) return 'none'
  const s = await readSwap(p)
  if (!s) return 'junk'
  if (!envBacks(p, s)) return 'stale'
  // everything below changes keys, notes or files: only while the lock is still ours (a second holder could be doing the same)
  if (lock && !lock.held()) throw new Error('the join lock was lost; nothing was changed')
  const cur = keyMeta(p.bridgeKey)?.key_id
  if (s.kind === 'undo') return allowUndo ? finishCrashedUndo(p, s, cur) : 'ignored'
  if (!plainKeyDir(p)) return 'ignored'
  const cand = candidatePath(p, s.host)
  if (s.phase === 'saved') {
    // The swap finished; only the clean-up was cut short, at any of its unlinks. It needs nothing but bridge.key being the new key:
    // what is left (the candidate if it still names the new key, the kept undo state of the previous swap, then our own marker) goes.
    if (cur === s.new_key_id) {
      if (keyMeta(cand)?.key_id === s.new_key_id) removeFile(cand)
      removeFile(keptPath(p, s.id))
      removeFile(swapPath(p))
      return 'cleaned'
    }
    // bridge.key is no longer that key, but nothing of the swap is left to clean: a marker of ours that is fully done is just stale
    if (!existsSync(cand) && !existsSync(keptPath(p, s.id))) {
      removeFile(swapPath(p))
      return 'cleaned'
    }
    return 'ignored'
  }
  // the key arriving is kept as the candidate until the swap is saved: it backs a `swapping` marker too
  if (keyMeta(cand)?.key_id !== s.new_key_id) return 'ignored'
  return rollbackJoin(p, s, cur)
}

/**
 * A join that failed or died before `saved`: the old key and address go back, and the undo state the swap found (the previous swap's
 * notes and kept key) is put back exactly. The new key stays as its candidate. Everything is checked before the first write.
 */
function rollbackJoin(p: BridgePaths, s: Swap, cur: string | undefined): 'repaired' | 'ignored' {
  // a key that is neither the old nor the new one was changed by someone else (a rotation): hands off
  if (cur !== s.old_key_id && cur !== s.new_key_id) return 'ignored'
  const aside = keyMeta(p.bridgeKeyReplaced)
  const putKeyBack = cur === s.new_key_id && s.old_key_id !== null
  if (putKeyBack) {
    // the old key must be the one kept aside for THIS swap, and made for the address being left
    if (!aside || aside.key_id !== s.old_key_id || aside.swap_id !== s.id) return 'ignored'
    if (aside.for_host !== undefined && aside.for_host !== (s.old_key_host ?? hostOf(s.prev_url))) return 'ignored'
    try {
      storedKeyChecked(p.bridgeKeyReplaced)
    } catch {
      return 'ignored' // a kept key that cannot be read is no key to put back
    }
  }
  const keptNow = s.held ? keyMeta(keptPath(p, s.id)) : undefined
  if (s.held) {
    if (!keptNow || keptNow.key_id !== s.held.key_id || keptNow.swap_id !== s.held.id) return 'ignored'
    try {
      storedKeyChecked(keptPath(p, s.id))
    } catch {
      return 'ignored'
    }
  }
  if (putKeyBack) copyKey(p.bridgeKeyReplaced, p.bridgeKey, { for_host: aside?.for_host })
  if (s.prev_url !== null) setEnvVars(p, { [URL_VAR]: s.prev_url })
  else if (hostOf(readEnvVar(p, URL_VAR)) === s.host) setEnvVars(p, { [URL_VAR]: null })
  if (s.held) {
    // the previous undo state, exactly as the swap found it
    copyKey(keptPath(p, s.id), p.bridgeKeyReplaced, { for_host: keptNow?.for_host, swap_id: s.held.id })
    setEnvVars(p, { [PREV_VAR]: s.held.prev, [ID_VAR]: s.held.id })
    removeFile(keptPath(p, s.id))
  } else {
    setEnvVars(p, { [PREV_VAR]: null, [ID_VAR]: null })
    if (aside?.swap_id === s.id) removeFile(p.bridgeKeyReplaced)
  }
  removeFile(swapPath(p))
  return 'repaired' // the candidate stays: the relay may already have enrolled it
}

/**
 * An undo that died (the marker is signed and bridge.env backs it). It is finished ONLY when bridge.key is already the restored key
 * (what is left is the address and the notes); when bridge.key is still the key being set aside, the undo never moved it, so it is
 * rolled back by dropping the marker, and the --undo that found it starts again from the state. No key is moved from the marker.
 */
function finishCrashedUndo(p: BridgePaths, s: Swap, cur: string | undefined): 'repaired' | 'dropped' | 'ignored' {
  if (s.prev_url === null || s.old_key_id === null) return 'ignored'
  if (cur === s.old_key_id) {
    setEnvVars(p, { [URL_VAR]: s.prev_url, [PREV_VAR]: null, [ID_VAR]: null })
    removeFile(p.bridgeKeyReplaced)
    removeFile(swapPath(p))
    return 'repaired'
  }
  if (cur === s.new_key_id) {
    removeFile(swapPath(p))
    return 'dropped'
  }
  return 'ignored'
}

/**
 * The undo itself, from the STATE (the notes in bridge.env and the key kept aside), not from a marker found on disk: sets the key that
 * is in bridge.key aside as bridge.key.undone (once), puts the kept key back, restores the address, clears the notes and the marker.
 * Each step can be run again. The kept key is checked all the way BEFORE anything is written, so a bad one cannot leave a half-done undo.
 */
function applyUndo(p: BridgePaths, s: Swap, cur: string | undefined): 'repaired' | 'ignored' {
  if (s.prev_url === null || s.old_key_id === null) return 'ignored'
  const aside = keyMeta(p.bridgeKeyReplaced)
  if (aside?.for_host !== undefined && aside.for_host !== hostOf(s.prev_url)) return 'ignored'
  // the key in bridge.key is the one to set aside only when it differs from the one to restore: when they are the same key the undo had
  // already put it back (it died before bridge.env was rewritten), and what is left is the address and the notes
  if (s.old_key_id !== s.new_key_id && cur === s.new_key_id) {
    if (!aside || aside.key_id !== s.old_key_id || aside.swap_id !== s.id) return 'ignored'
    try {
      storedKeyChecked(p.bridgeKeyReplaced)
    } catch {
      return 'ignored'
    }
    // the key being left is kept (it is the only copy of it); a copy already there of the same key is left as it is
    if (keyMeta(p.bridgeKeyUndone)?.key_id !== s.new_key_id)
      copyKey(p.bridgeKey, p.bridgeKeyUndone, { for_host: s.host })
    copyKey(p.bridgeKeyReplaced, p.bridgeKey, { for_host: aside.for_host })
  } else if (cur !== s.old_key_id) return 'ignored' // neither the key to set aside nor the key to restore: not ours to touch
  setEnvVars(p, { [URL_VAR]: s.prev_url, [PREV_VAR]: null, [ID_VAR]: null })
  removeFile(p.bridgeKeyReplaced)
  removeFile(swapPath(p))
  return 'repaired'
}

/** The key kept aside IS the key in use: an undo that moved the key and died before the address and the notes. */
function keptKeyInUse(p: BridgePaths): boolean {
  const k = keyMeta(p.bridgeKey)
  const aside = keyMeta(p.bridgeKeyReplaced)
  return aside !== undefined && k !== undefined && aside.key_id === k.key_id
}

/** Would `--undo` do something from this state: the notes and the kept key name one swap, the kept key was made for the address it would restore, and that address is a secure URL? */
async function undoPossible(p: BridgePaths): Promise<boolean> {
  const u = undoInputs(p)
  if (!u) return false
  if (u.aside.for_host !== undefined && u.aside.for_host !== hostOf(u.prev)) return false
  try {
    assertSecureRelayUrl(u.prev)
    storedKeyChecked(p.bridgeKey)
    return !!(await restorableKey(p))
  } catch {
    return false
  }
}

/**
 * After an unverifiable marker was moved aside: the key and the address may not belong together (the owner ran `init --relay-url`, or an
 * undo died halfway). Nothing is changed for that: the answer says what the app should offer. `undo` only when `--undo` can do it,
 * otherwise `rejoin` (a new invite always works). Undefined when they match, or when all that is left is a spent kept key.
 */
async function mismatchNeed(p: BridgePaths): Promise<JoinResult | undefined> {
  const mismatch = keyHostMismatch(p)
  if (!mismatch && !keptKeyInUse(p)) return undefined
  if (await undoPossible(p)) return { ok: false, need: 'undo', why: JOIN_WHY.needUndo }
  if (!mismatch) return undefined
  const keyHost = keyMeta(p.bridgeKey)?.for_host ?? ''
  const at = hostOf(readEnvVar(p, URL_VAR)) ?? ''
  return {
    ok: false,
    need: 'rejoin',
    why: `This Mac's key belongs to ${keyHost} but it points at ${at}. Join again with an invite from the server you want.`,
  }
}

/** The key says it is for one server and bridge.env names another: the two do not belong together. */
function keyHostMismatch(p: BridgePaths): boolean {
  const host = keyMeta(p.bridgeKey)?.for_host
  const at = hostOf(readEnvVar(p, URL_VAR))
  return host !== undefined && at !== undefined && host !== at
}

/** Removes every join-keys/kept-* file: only a swap that is not yet saved needs one, and it is done once a swap is saved. */
function sweepKept(p: BridgePaths): void {
  try {
    for (const n of readdirSync(p.bridgeKeyJoinDir)) if (n.startsWith('kept-')) removeFile(join(p.bridgeKeyJoinDir, n))
  } catch {
    // no folder
  }
}

/** The kept old key and address are for `--undo` until the next successful join; then they go. */
function dropUndoNotes(p: BridgePaths): void {
  setEnvVars(p, { [PREV_VAR]: null, [ID_VAR]: null })
  removeFile(p.bridgeKeyReplaced)
}

// ---- join ----------------------------------------------------------------------------------------------------------------

/**
 * `detail` gets the technical reason for a setup failure (stderr); the sentence in the result stays plain. `replace` is the owner's yes
 * to leaving the server this computer already works with.
 */
export async function joinServer(
  env: BridgeEnv,
  invite: Invite,
  deps: JoinCliDeps,
  detail: (line: string) => void = () => {},
  replace = false,
): Promise<JoinResult> {
  const p = paths(env.home)
  const needReplace = (current: string): JoinResult => ({
    ok: false,
    need: 'replace',
    current_host: current,
    why: `This Mac is already connected to ${current}. Switching it to ${invite.host} disconnects it from there.`,
  })
  // An undo that was not finished is the app's to finish (an explicit --undo): a join does not act on it, or write anything.
  if (await undoPending(p)) return { ok: false, why: JOIN_WHY.unfinished }
  // Decided first, before anything is written (not even a lock) and before the new server is contacted at all: an invite must never
  // repoint a computer that works (whoever sent it could answer ok and take the relay address). The same host (a retry) goes on.
  const before = hostOf(env.relayUrl)
  const asks = !replace && !deps.leavesOwn
  if (before !== undefined && before !== invite.host && asks) return needReplace(before)
  let lock: Lock | null
  try {
    lock = takeLock(p)
  } catch (e) {
    detail(`talos-app: ${(e as Error).message}`)
    return { ok: false, why: JOIN_WHY.setup }
  }
  if (!lock) return { ok: false, why: JOIN_WHY.busy }
  try {
    // A swap that died halfway is put right (only where the state backs the marker), and the address is judged again.
    let relayUrl = env.relayUrl
    let marker: Repair
    try {
      marker = await repairSwap(p, false, lock)
      if (marker === 'repaired') relayUrl = readEnvVar(p, URL_VAR)
    } catch (e) {
      detail(`talos-app: ${(e as Error).message}`)
      return { ok: false, why: JOIN_WHY.setup }
    }
    // a signed, backed change that cannot be put right is the app's to look at: no join (and nothing it would overwrite) meanwhile
    if (marker === 'ignored') return { ok: false, need: 'discard_unfinished', why: JOIN_WHY.stuck }
    // key and address of different hosts, and the earlier server is kept: a join from here would stamp the wrong key as the kept one and lose
    // the real one, so the owner's `--undo` comes first (a marker in the way is cleared first: that is the order the app follows)
    if (marker !== 'junk' && keyHostMismatch(p) && (await undoPossible(p)))
      return { ok: false, need: 'undo', why: JOIN_WHY.needUndo }
    const current = hostOf(relayUrl)
    const leaving = current !== undefined && current !== invite.host
    if (leaving && (asks || (!replace && current !== before))) return needReplace(current)
    // a request takes the place of whatever key the server trusts, as --replace does: always a new key, and nothing to undo afterwards
    const at = { leaving, current, marker, replace: replace || invite.ask !== undefined }
    return await withRestart(p, deps, () => joinLocked(p, invite, deps, detail, lock, at))
  } finally {
    lock.release()
  }
}

/** Hands the invite in. Null when the relay said ok; otherwise the answer to give. */
async function redeemInvite(
  p: BridgePaths,
  invite: Invite,
  key: KeyMaterial,
  fetchFn: typeof fetch,
  at: { leaving: boolean; replace: boolean },
  fresh: boolean,
): Promise<JoinResult | null> {
  // --replace on the server this Mac already works with: the key in use vouches for the new one (join-replace.ts)
  const vouch = at.replace && fresh && !at.leaving && existsSync(p.bridgeKey) ? p.bridgeKey : undefined
  const body = await joinRequestBody(invite, key, vouch)
  let res: Response
  let json: unknown
  try {
    res = await fetchFn(`${invite.origin}/bridge/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: timeLimit(REQUEST_MS),
    })
    json = await readJsonCapped(res)
  } catch (e) {
    return { ok: false, why: blockedWhy(e, invite.host) ?? JOIN_WHY.noAnswer } // the candidate stays: the relay may have enrolled it and the answer got lost
  }
  if (res.status === 429) return { ok: false, why: JOIN_WHY.tooMany }
  const r = json as { ok?: unknown; reason?: unknown } | null
  if (!(res.ok && r?.ok === true)) {
    const why =
      !res.ok && r?.ok === false && typeof r.reason === 'string' ? refusalWhy(r.reason, at.replace) : undefined
    if (!why && (res.status === 404 || res.status === 405)) {
      const release = await preInviteRelease(invite.origin, fetchFn)
      if (release) return { ok: false, code: 'relay_too_old', release, why: JOIN_WHY.older(release) }
    }
    // the candidate goes only when the relay says the code is spent, out of time or cancelled: then no retry can reach it
    if (fresh && typeof r?.reason === 'string' && ['used', 'expired', 'revoked'].includes(r.reason))
      removeFile(candidatePath(p, invite.host))
    return { ok: false, why: why ?? JOIN_WHY.unreachable } // else: a web page, a proxy, a relay with no join route
  }
  return null
}

async function joinLocked(
  p: BridgePaths,
  invite: Invite,
  deps: JoinCliDeps,
  detail: (line: string) => void,
  lock: Lock,
  at: { leaving: boolean; current: string | undefined; marker: Repair; replace: boolean },
): Promise<JoinResult> {
  const fail = (e: unknown): JoinResult => {
    detail(`talos-app: ${(e as Error).message}`)
    return { ok: false, why: JOIN_WHY.setup }
  }
  let key: KeyMaterial | undefined
  const meta = existsSync(p.bridgeKey) ? keyMeta(p.bridgeKey) : undefined
  // A key is used for a server only when it was made for that server. Any other case (no key; a key made for another host, or by
  // `init`, for no host in particular; a change of server) uses a key made for this server alone, kept as a candidate until the
  // server has accepted it. Nothing is stamped, made or moved before the server has answered.
  const reuse =
    !at.leaving &&
    !at.replace && // --replace on the same server makes a new key, vouched for by the one in use (join-replace.ts)
    meta !== undefined &&
    (meta.for_host === invite.host || (meta.for_host === undefined && at.current === invite.host))
  const fresh = !reuse
  try {
    ensureDir(p.home)
    if (fresh && meta) {
      // what a swap would have to be consistent with, decided BEFORE the first write
      const prevUrl = readEnvVar(p, URL_VAR)
      if (prevUrl !== undefined && hostOf(prevUrl) === undefined)
        throw new Error('the relay address in bridge.env is not a URL, so a change of server cannot be recorded')
      // a marker nothing can verify is never written over; the app is told how to clear it (`--discard-unfinished`), not left at a dead end
      if (at.marker === 'junk') return { ok: false, need: 'discard_unfinished', why: JOIN_WHY.stuck }
    }
    key = fresh ? await candidateKey(p, invite.host) : await loadKeyFile(p.bridgeKey)
  } catch (e) {
    return fail(e)
  }
  if (!key) return { ok: false, why: JOIN_WHY.setup }
  const fetchFn = deps.fetch ?? networkFetch
  const asked = invite.ask ? await askToTakeOver(invite, key, invite.ask, fetchFn) : { devices: [] }
  if (typeof asked === 'string') return { ok: false, why: asked }
  const no = invite.ask ? null : await redeemInvite(p, invite, key, fetchFn, at, fresh)
  if (no) return no
  // The relay says ok. Believe it only when it also accepts a signed request from this key.
  if (!(await relayAcceptsKey(invite.origin, key, fetchFn))) return { ok: false, why: JOIN_WHY.notAccepted }
  if (!lock.held()) return { ok: false, why: JOIN_WHY.busy } // the lock was taken over while we waited: do not change anything
  try {
    trustConnected(new DeviceStore(p.devicesJson), asked, new Date().toISOString())
    if (fresh) {
      if (!plainKeyDir(p))
        throw new Error(`the key folder ${p.bridgeKeyJoinDir} changed under the join; nothing was changed`)
      // read NOW, not before the wait: `init` may have made a key while the server was answering, and that key is kept, never overwritten
      const oldKey = existsSync(p.bridgeKey) ? await loadKeyFile(p.bridgeKey) : undefined
      if (oldKey) {
        if (existsSync(swapPath(p)) && !(await readSwap(p)))
          return { ok: false, need: 'discard_unfinished', why: JOIN_WHY.stuck }
        const prevUrl = readEnvVar(p, URL_VAR) ?? null // what bridge.env says now: the address being left
        // the undo state a previous swap left (its notes and kept key): kept untouched until this swap is saved
        const heldPrev = readEnvVar(p, PREV_VAR)
        const heldId = readEnvVar(p, ID_VAR)
        const heldKey = keyMeta(p.bridgeKeyReplaced)
        const held: Held | null =
          heldPrev !== undefined && heldId !== undefined && heldKey?.swap_id === heldId
            ? { prev: heldPrev, id: heldId, key_id: heldKey.key_id }
            : null
        const keyHost = keyMeta(p.bridgeKey)?.for_host
        const rejoinHost = keyHost !== undefined && keyHost !== hostOf(prevUrl) ? keyHost : undefined // kept for the host it was made for
        const swap: Swap = {
          kind: 'join',
          id: randomBytes(8).toString('hex'),
          phase: 'swapping',
          prev_url: prevUrl,
          host: invite.host,
          old_key_id: oldKey.keyId,
          ...(rejoinHost === undefined ? {} : { old_key_host: rejoinHost }),
          new_key_id: key.keyId,
          held,
        }
        // marker first, signed with the key being left; then the previous undo state is set aside; then the old address and key are
        // kept for THIS swap, tied to its id; then the key moves; then the address
        await writeSwap(p, swap, oldKey)
        if (held) copyKey(p.bridgeKeyReplaced, keptPath(p, swap.id), { for_host: heldKey?.for_host, swap_id: held.id })
        setEnvVars(p, { [PREV_VAR]: prevUrl ?? NONE, [ID_VAR]: swap.id }) // the swap's id and the address it leaves (a dash: none): what backs the marker
        copyKey(p.bridgeKey, p.bridgeKeyReplaced, { for_host: rejoinHost ?? hostOf(prevUrl), swap_id: swap.id })
        copyKey(candidatePath(p, invite.host), p.bridgeKey, { for_host: invite.host })
        await deps.init(invite.origin) // now, and only now, this computer's relay becomes that server
        await writeSwap(p, { ...swap, phase: 'saved' }, oldKey) // done: a repair now only cleans up
        removeFile(keptPath(p, swap.id)) // the previous swap's undo state is dropped now, and not before
        sweepKept(p) // and any stray kept state: this swap is saved, nothing needs one
        removeFile(candidatePath(p, invite.host))
        removeFile(swapPath(p))
        if (at.replace && !at.leaving) dropUndoNotes(p) // the relay dropped the old key: nothing to go back to, so no undo is offered
      } else {
        // No key before: there is no old state to go back to, so no marker. A crash simply leaves a join to run again.
        copyKey(candidatePath(p, invite.host), p.bridgeKey, { for_host: invite.host })
        await deps.init(invite.origin)
        removeFile(candidatePath(p, invite.host)) // only now that bridge.key is on disk
      }
    } else {
      await deps.init(invite.origin)
      stampKeyHost(p, invite.host)
      dropUndoNotes(p) // the next successful join ends the chance to undo the last replace
    }
    sweepKept(p) // whichever way the join went: it is saved, so no kept undo state is needed any more
    forgetMovedAway(p.home) // the server takes this Mac again, also when its agent had moved to another one
  } catch (e) {
    detail(`talos-app: ${(e as Error).message}`)
    try {
      await repairSwap(p, false, lock) // the old key and address go back; nothing is left half done
    } catch (again) {
      detail(`talos-app: ${(again as Error).message}`) // the marker stays, and the next join or --undo repairs it
    }
    return { ok: false, why: JOIN_WHY.setup }
  }
  return { ok: true, host: invite.host, fp: bridgeKeyFingerprintFromB64(key.publicKeyB64) }
}

// ---- undo ----------------------------------------------------------------------------------------------------------------

/** What the join or undo answers once the state is as it should be: the address and the key in use now. */
async function currentAnswer(p: BridgePaths, none: string): Promise<JoinResult> {
  const url = readEnvVar(p, URL_VAR)
  const key = await loadKeyFile(p.bridgeKey)
  return url && key
    ? { ok: true, host: new URL(url).host, fp: bridgeKeyFingerprintFromB64(key.publicKeyB64) }
    : { ok: false, why: none }
}

/** What an undo is made from: the notes in bridge.env, the key kept aside, and the key in use. Undefined when they do not name one swap. */
function undoInputs(p: BridgePaths) {
  const prev = readEnvVar(p, PREV_VAR)
  const id = readEnvVar(p, ID_VAR)
  const aside = keyMeta(p.bridgeKeyReplaced)
  const cur = keyMeta(p.bridgeKey)
  // the kept key must be the one that went with this address, from the same swap
  if (!prev || prev === NONE || !id || !cur || !aside || aside.swap_id !== id) return undefined
  return { prev, id, aside, cur }
}

/**
 * The undo itself, from the STATE and under the lock: a signed undo marker, then applyUndo. `junk`: a marker nothing can verify is in
 * the way, and is never written over (--discard-unfinished moves it aside first, and then calls this with false).
 */
async function undoFromState(p: BridgePaths, lock: Lock, junk: boolean): Promise<JoinResult> {
  const u = undoInputs(p)
  if (!u) return { ok: false, why: JOIN_WHY.nothingToUndo }
  const { prev, id, aside, cur } = u
  assertSecureRelayUrl(prev)
  // a marker this undo chose to ignore is never written over (a stale one of ours, bridge.env no longer backs, is only a leftover)
  if (junk) return { ok: false, need: 'discard_unfinished', why: JOIN_WHY.stuck }
  // before anything is written: a key that cannot be read is an error to say, not half an undo
  storedKeyChecked(p.bridgeKeyReplaced)
  storedKeyChecked(p.bridgeKey)
  const marker: Swap = {
    kind: 'undo',
    id,
    phase: 'swapping',
    prev_url: prev,
    host: hostOf(readEnvVar(p, URL_VAR)) ?? '',
    old_key_id: aside.key_id,
    new_key_id: cur.key_id,
    held: null,
  }
  // signed with the key being restored: it is in bridge.key.replaced until the undo ends, and in bridge.key from then on
  const restored = await restorableKey(p)
  if (!restored) return { ok: false, why: JOIN_WHY.nothingToUndo }
  if (!lock.held()) throw new Error('the join lock was lost; nothing was changed')
  await writeSwap(p, marker, restored)
  if (applyUndo(p, marker, cur.key_id) !== 'repaired') {
    removeFile(swapPath(p)) // nothing was changed: the marker was ours and the state would not back it
    return { ok: false, why: JOIN_WHY.nothingToUndo }
  }
  return await currentAnswer(p, JOIN_WHY.nothingToUndo)
}

/** Puts back the key and the relay address that the last `--replace` kept (and finishes an undo that died halfway). */
export async function undoJoin(env: BridgeEnv, detail: (line: string) => void = () => {}): Promise<JoinResult> {
  const p = paths(env.home)
  let lock: Lock | null
  try {
    lock = takeLock(p)
  } catch (e) {
    detail(`talos-app: ${(e as Error).message}`)
    return { ok: false, why: JOIN_WHY.setup }
  }
  if (!lock) return { ok: false, why: JOIN_WHY.busy }
  try {
    try {
      // a swap or an undo that died halfway: put right, and that is the answer. A marker that is not signed and backed changes nothing.
      const repaired = await repairSwap(p, true, lock)
      if (repaired === 'repaired') return await currentAnswer(p, JOIN_WHY.nothingToUndo)
      // signed and backed, and not finishable: the app's `--discard-unfinished` is what clears it
      if (repaired === 'ignored') return { ok: false, need: 'discard_unfinished', why: JOIN_WHY.stuck }
      return await undoFromState(p, lock, repaired === 'junk')
    } catch (e) {
      detail(`talos-app: ${(e as Error).message}`)
      return { ok: false, why: JOIN_WHY.undoFailed }
    }
  } finally {
    lock.release()
  }
}

// ---- discard ---------------------------------------------------------------------------------------------------------------

/**
 * `--discard-unfinished` (the app only): what can be put right is put right; a signed, backed marker that CANNOT be put right is moved
 * aside to join-keys/join.swap.discarded-<time> (never deleted), and only after one signed request with the CURRENT bridge.key to the CURRENT
 * relay address succeeds: that proves the state as it is works, so nothing is lost by letting go of the unfinished change. Otherwise it
 * refuses with a plain sentence and changes nothing. An unsigned or unverifiable marker is never acted on: it is moved aside with no server
 * asked and no key or address changed; when the key and the address then do not match, the answer is need `undo` or `rejoin`, not ok.
 */
export async function discardUnfinished(
  env: BridgeEnv,
  deps: JoinCliDeps,
  detail: (line: string) => void = () => {},
): Promise<JoinResult> {
  const p = paths(env.home)
  let lock: Lock | null
  try {
    lock = takeLock(p)
  } catch (e) {
    detail(`talos-app: ${(e as Error).message}`)
    return { ok: false, why: JOIN_WHY.setup }
  }
  if (!lock) return { ok: false, why: JOIN_WHY.busy }
  try {
    try {
      if (!existsSync(swapPath(p))) return { ok: false, why: JOIN_WHY.nothingToDiscard }
      const state = await repairSwap(p, true, lock) // anything that can be put right is put right, not discarded
      const url = readEnvVar(p, URL_VAR) ?? env.relayUrl
      const key = await loadKeyFile(p.bridgeKey)
      const now = (): JoinResult =>
        key && url
          ? { ok: true, host: hostOf(url) ?? '', fp: bridgeKeyFingerprintFromB64(key.publicKeyB64) }
          : { ok: false, why: JOIN_WHY.nothingToDiscard }
      if (state === 'repaired' || state === 'cleaned' || state === 'dropped') return now()
      // no marker, or a stale one of ours (bridge.env no longer backs it): nothing blocks. A signed, backed one that cannot be put right,
      // and one nothing can verify (unsigned, or its signer is in no trusted file), are what this clears.
      if (state !== 'ignored' && state !== 'junk') return { ok: false, why: JOIN_WHY.nothingToDiscard }
      const moveAside = () => {
        if (!lock.held()) throw new Error('the join lock was lost; nothing was changed')
        // moved, not deleted, and into the folder the guards, the sandbox and the media check already deny whole
        ensureKeyDirAt(p.bridgeKeyJoinDir)
        renameSync(swapPath(p), join(p.bridgeKeyJoinDir, `join.swap.discarded-${Date.now()}`))
      }
      const proven = async () => !!key && !!url && (await relayAcceptsKey(url, key, deps.fetch ?? networkFetch))
      if (state === 'junk') {
        // A marker nothing can verify never drives a key or address change: it is only moved aside, no server asked, whatever the state.
        moveAside()
        const need = await mismatchNeed(p)
        if (need) return need
        // the hosts agree and --undo has nothing to do: a kept key that is the key in use is an undo that finished and died before it removed it
        if (keptKeyInUse(p)) removeFile(p.bridgeKeyReplaced)
        return now()
      }
      // signed and backed, and it cannot be put right: let go of it only when the current key works at the current server
      if (!(await proven()) || keyHostMismatch(p)) return { ok: false, why: JOIN_WHY.discardRefused }
      moveAside()
      return now()
    } catch (e) {
      detail(`talos-app: ${(e as Error).message}`)
      return { ok: false, why: JOIN_WHY.setup }
    }
  } finally {
    lock.release()
  }
}

// ---- a server the person set up ---------------------------------------------------------------------------------------------

/** Why the server at `origin` is not to be given the code, or undefined: it answers, it is Talos, and that is its own address. */
async function notReady(origin: string, fetchFn: typeof fetch): Promise<string | undefined> {
  let res: Response
  try {
    res = await fetchFn(`${origin}${RELAY_DESCRIPTOR_PATH}`, { redirect: 'manual', signal: timeLimit(REQUEST_MS) })
  } catch {
    return OWN_SERVER_WHY.silent
  }
  if (res.status >= 500) return OWN_SERVER_WHY.silent // a host's own page while the server starts
  const d = RelayDescriptorRead.safeParse(res.status === 200 ? await readJsonCapped(res).catch(() => null) : null)
  return d.success ? undefined : OWN_SERVER_WHY.other
}

async function joinOwn(env: BridgeEnv, text: string, deps: JoinCliDeps, detail: (line: string) => void, dev: boolean) {
  const at = parseInvite(text)
  if (!at || (isDevInvite(at) && !dev)) return { ok: false, why: OWN_SERVER_WHY.noAddress } as const
  const kept = ownServerPaths(env.home).code
  const code = at.code ?? (existsSync(kept) ? readFileSync(kept, 'utf8').trim() : '')
  if (!JOIN_CODE_RE.test(code)) return { ok: false, why: OWN_SERVER_WHY.code } as const
  const no = await notReady(at.origin, deps.fetch ?? networkFetch)
  if (no) return { ok: false, why: no } as const
  const r = await joinServer(env, { origin: at.origin, host: at.host, code }, deps, detail, true)
  // only a join uses the code up: a wrong address may answer anything. The person makes a new one (`own-server new-code`)
  if (r.ok) removeFile(kept)
  return r.ok ? r : { ...r, why: OWN_WHY[r.why] ?? r.why }
}

// ---- the command ---------------------------------------------------------------------------------------------------------

const USAGE =
  'usage: talos-app join --link <invite text, or - to read it from stdin> [--replace] [--own] [--dev] [--json] | --host <host> --code <code> [--replace] [--dev] [--json] | --ask --host <host> [--name <name>] [--replace] [--dev] [--json] | --undo [--json] | --discard-unfinished [--json]'

export async function cmdJoin(env: BridgeEnv, args: string[], io: CliIO, deps: JoinCliDeps): Promise<number> {
  const wantJson = args.includes('--json')
  let values: {
    link?: string
    host?: string
    code?: string
    json?: boolean
    replace?: boolean
    own?: boolean
    dev?: boolean
    undo?: boolean
    'discard-unfinished'?: boolean
    ask?: boolean
    name?: string
  }
  try {
    values = parseArgs({
      args,
      options: {
        link: { type: 'string' },
        host: { type: 'string' },
        code: { type: 'string' },
        json: { type: 'boolean' },
        replace: { type: 'boolean' },
        own: { type: 'boolean' },
        dev: { type: 'boolean' },
        undo: { type: 'boolean' },
        'discard-unfinished': { type: 'boolean' },
        ask: { type: 'boolean' },
        name: { type: 'string' },
      },
      strict: true,
    }).values
  } catch {
    return usageError(io, wantJson, USAGE)
  }
  if (
    values['discard-unfinished'] &&
    (values.undo ||
      values.replace ||
      values.link !== undefined ||
      values.host !== undefined ||
      values.code !== undefined)
  )
    return usageError(io, wantJson, JOIN_WHY.usageDiscard)
  if (
    values.undo &&
    (values.link !== undefined || values.host !== undefined || values.code !== undefined || values.replace)
  )
    return usageError(io, wantJson, JOIN_WHY.usageUndo)
  if (
    (values.ask || values.name !== undefined) &&
    (!values.ask ||
      !values.host ||
      values.link !== undefined ||
      values.code !== undefined ||
      values.undo ||
      values['discard-unfinished'])
  )
    return usageError(io, wantJson, JOIN_WHY.usageAsk)
  if (values.link !== undefined && (values.host !== undefined || values.code !== undefined))
    return usageError(io, wantJson, JOIN_WHY.usage)
  const finish = (r: JoinResult): number => {
    if (values.json) io.out(JSON.stringify(r))
    else if (r.ok) io.out(`Joined ${r.host}.${restartNote(r.restart)}`)
    else io.err(r.why)
    return r.ok ? 0 : 1
  }
  if (deps.fromAgent) return finish({ ok: false, why: JOIN_WHY.agent })
  if (values['discard-unfinished']) return finish(await discardUnfinished(env, deps, (l) => io.err(l)))
  if (values.undo) return finish(await undoJoin(env, (l) => io.err(l)))
  if (values.ask) {
    const server = parseInvite(values.host ?? '')
    if (!server || (isDevInvite(server) && !(values.dev || deps.devAllowed)))
      return finish({ ok: false, why: JOIN_WHY.askWrongHost })
    const ask: NewMacAsk = {
      name: values.name ?? hostname().replace(/\.local$/, ''),
      sleep: (ms) => io.sleep(ms),
      // one line before the answer's own, at once: the app opens the page and shows the words while this waits
      show: (s) =>
        io.out(
          values.json
            ? JSON.stringify({ ask: s })
            : `Sign in here, in a browser on this Mac:\n${s.url}\nThen say yes on a connected phone or browser. It shows these four words: ${s.words.join(' ')}`,
        ),
    }
    const to = { origin: server.origin, host: server.host, code: '', ask }
    return finish(await joinServer(env, to, deps, (l) => io.err(l), values.replace === true))
  }
  // `--link -`: the code never goes in argv (where `ps` shows it for the whole join)
  let link = values.link
  if (link === '-') {
    try {
      link = await linkFromStdin({ readAll: deps.readStdin, stream: deps.stdin, timeoutMs: deps.stdinTimeoutMs })
    } catch (e) {
      if (e instanceof StdinTimeout) return finish({ ok: false, why: JOIN_WHY.stdinTimeout })
      throw e
    }
  }
  if (values.own)
    return finish(
      await joinOwn(env, link ?? '', deps, (l) => io.err(l), values.dev === true || deps.devAllowed === true),
    )
  const invite = inviteFrom({ ...values, ...(link !== undefined ? { link } : {}) })
  if (!invite) return finish({ ok: false, why: JOIN_WHY.notInvite })
  // plain http and loopback servers are a developer's own relay: not a thing a person's invite means
  if (isDevInvite(invite) && !(values.dev || deps.devAllowed)) return finish({ ok: false, why: JOIN_WHY.notInvite })
  return finish(await joinServer(env, invite, deps, (l) => io.err(l), values.replace === true))
}

/** Exit 2. With --json the answer is still one JSON line (the app never has to parse a usage text). */
function usageError(io: CliIO, json: boolean, text: string): number {
  if (json) io.out(JSON.stringify({ ok: false, why: text }))
  else io.err(text.startsWith('usage:') ? text : `${USAGE}\n${text}`)
  return 2
}
