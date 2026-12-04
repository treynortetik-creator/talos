// Bridge Ed25519 key (spec 4.2, 4.10). `bridge.key` is JSON {v, pkcs8, public, key_id}, mode 0600. Rotation writes
// `bridge.key.next`, and on the relay's 200 renames current -> `.prev` and `.next` -> current.
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { b64urlDecode, bridgeKeyId, generateBridgeKey, importBridgePrivateKey, signRotation } from '@talos-app/protocol'
import type { BridgePaths } from './config.ts'

export type StoredKey = { v: 1; pkcs8: string; public: string; key_id: string }
export type KeyMaterial = { privateKey: CryptoKey; publicKeyB64: string; keyId: string }

export async function newStoredKey(): Promise<StoredKey> {
  const k = await generateBridgeKey()
  return { v: 1, pkcs8: k.privateKeyPkcs8B64, public: k.publicKeyB64, key_id: k.keyId }
}

/**
 * The key file's JSON. A file that does not parse is reported without the parser's own message: it quotes the offending text, and
 * in this file that text can be the private key.
 */
function parseKeyFile(path: string): Partial<StoredKey> {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredKey>
  } catch {
    throw new Error(`${path} is not a bridge key file`)
  }
}

export async function loadKeyFile(path: string): Promise<KeyMaterial | undefined> {
  if (!existsSync(path)) return undefined
  const s = parseKeyFile(path) as StoredKey
  if (s.v !== 1 || !s.pkcs8 || !s.public) throw new Error(`${path} is not a bridge key file`)
  if (bridgeKeyId(b64urlDecode(s.public)) !== s.key_id) throw new Error(`${path}: key_id does not match the public key`)
  return { privateKey: await importBridgePrivateKey(s.pkcs8), publicKeyB64: s.public, keyId: s.key_id }
}

/** What a command that only names the key needs: the public key and its id. */
export type PublicKeyInfo = { publicKeyB64: string; keyId: string }

/**
 * The public half of a key file (R0754): for status, doctor, the refused-key hint and enroll's fingerprint. It parses the
 * file's `public` and `key_id` and checks they agree. It reads the whole file (the private value is in the same text), but it never
 * imports or keeps it: no private key object is made, and the text is dropped when the function returns. Undefined when the file
 * is missing; throws when it is not a bridge key file.
 */
export function readKeyPublic(path: string): PublicKeyInfo | undefined {
  if (!existsSync(path)) return undefined
  const s = parseKeyFile(path)
  if (s.v !== 1 || !s.public || !s.key_id) throw new Error(`${path} is not a bridge key file`)
  if (bridgeKeyId(b64urlDecode(s.public)) !== s.key_id) throw new Error(`${path}: key_id does not match the public key`)
  return { publicKeyB64: s.public, keyId: s.key_id }
}

export async function loadBridgeKey(p: BridgePaths): Promise<KeyMaterial> {
  const k = await loadKeyFile(p.bridgeKey)
  if (!k) throw new Error(`no bridge key at ${p.bridgeKey}; run: talos-app init --relay-url <url>`)
  return k
}

/** `storedKeyOf`, and the file's key id must be the id of its public key (what `loadKeyFile` checks), so a half-written or doctored file is refused before anything is moved for it. */
export function storedKeyChecked(path: string): StoredKey {
  const s = storedKeyOf(path)
  if (bridgeKeyId(b64urlDecode(s.public)) !== s.key_id) throw new Error(`${path}: key_id does not match the public key`)
  return s
}

/** A key file's own fields only (a join candidate carries `for_host` too). Throws when it is not a bridge key file. */
export function storedKeyOf(path: string): StoredKey {
  const s = parseKeyFile(path) as StoredKey
  if (s.v !== 1 || !s.pkcs8 || !s.public) throw new Error(`${path} is not a bridge key file`)
  return { v: 1, pkcs8: s.pkcs8, public: s.public, key_id: s.key_id }
}

// ---- where a private key may exist -------------------------------------------------------------------------------------------
//
// Private-key bytes may only ever exist inside names that are fully denied to a session (guards/rules.ts KEY_FILES and KEY_DIRS: the
// Read/Write/Edit tools, the shell guard, the OS sandbox). A temp file next to the key would be a name on no list, readable for the
// moment between its write and its rename. So EVERY key file is written the same way, by `writeKeyFile`: the bytes are written to a
// temp file INSIDE the folder `join-keys/`, which is denied whole, flushed, and only then moved onto its name.

export const KEY_DIR_NAME = 'join-keys'

/** TESTS ONLY: runs after a key is staged and before it moves, where a test can swap the folder for a link. */
export const keyWriteTestSeam: { afterStage?: (dir: string) => void } = {}

/** Flushes a folder's entries (a new or renamed key file) to disk; a platform that cannot open a folder for this is left as it is. */
function flushDir(dir: string): void {
  let fd: number
  try {
    fd = openSync(dir, 'r')
  } catch {
    return
  }
  try {
    fsyncSync(fd)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EPERM') throw e
  } finally {
    closeSync(fd)
  }
}

/** The folder a key written to `dest` is staged in: `dest`'s own folder when that is join-keys, else join-keys beside `dest`. */
export const keyDirOf = (dest: string): string =>
  basename(dirname(dest)) === KEY_DIR_NAME ? dirname(dest) : join(dirname(dest), KEY_DIR_NAME)

/** True when `dir` is absent, or a plain folder (not a link) owned by this user. */
export function plainKeyDirAt(dir: string): boolean {
  try {
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return false
    const uid = process.getuid?.()
    return uid === undefined || st.uid === uid
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/** Makes `dir` (0700) unless something else is in its place; throws then: a link, a file, or a folder of another user. */
export function ensureKeyDirAt(dir: string): void {
  const refuse = () => new Error(`${dir} is not a plain folder owned by this user, so no key file is written there`)
  if (!plainKeyDirAt(dir)) throw refuse()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!plainKeyDirAt(dir)) throw refuse()
}

/**
 * The one way a private key is written. `dest` gets `value` (JSON, 0600) atomically: the bytes are staged in join-keys/, flushed, the
 * folder is checked again, `dest` must not be a link, and then the file is renamed onto `dest` (rename replaces a link, it does not
 * follow it) and both folders are flushed. `exclusive`: nothing is replaced (the file is linked into place; false when one was there).
 */
export function writeKeyFile(dest: string, value: unknown, o: { exclusive?: boolean } = {}): boolean {
  const dir = keyDirOf(dest)
  ensureKeyDirAt(dir)
  const tmp = join(dir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`)
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`)
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    for (let done = 0; done < bytes.length; ) {
      const n = writeSync(fd, bytes, done, bytes.length - done)
      if (!(n > 0)) throw new Error(`short write: ${done} of ${bytes.length} bytes written`)
      done += n
    }
    fsyncSync(fd)
  } catch (e) {
    closeSync(fd)
    rmSync(tmp, { force: true })
    throw e
  }
  closeSync(fd)
  try {
    chmodSync(tmp, 0o600)
    keyWriteTestSeam.afterStage?.(dir)
    ensureKeyDirAt(dir) // still the plain folder it was, right before the file moves out of it
    let isLink = false
    try {
      isLink = lstatSync(dest).isSymbolicLink()
    } catch {
      // nothing at dest yet
    }
    if (isLink) throw new Error(`${dest} is a link: a key is not written over it`)
    let made = true
    if (o.exclusive) {
      try {
        linkSync(tmp, dest)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        made = false
      }
    } else renameSync(tmp, dest)
    flushDir(dirname(dest))
    if (dirname(dest) !== dir) flushDir(dir)
    return made
  } finally {
    rmSync(tmp, { force: true })
  }
}

/**
 * Creates bridge.key when missing. Never overwrites an existing key, and two callers at once get the same one (the loser of the
 * race reads what the winner wrote). Returns the public key of the key that is in the file afterwards.
 */
export async function ensureBridgeKey(p: BridgePaths): Promise<{ created: boolean; publicKeyB64: string }> {
  const existing = await loadKeyFile(p.bridgeKey)
  if (existing) return { created: false, publicKeyB64: existing.publicKeyB64 }
  const created = writeKeyFile(p.bridgeKey, await newStoredKey(), { exclusive: true })
  const now = await loadKeyFile(p.bridgeKey)
  if (!now) throw new Error(`no bridge key at ${p.bridgeKey} after making one`)
  return { created, publicKeyB64: now.publicKeyB64 }
}

export type PreparedRotation = { newPubkey: string; sigNew: string; ts: number }

/** Step 1 of rotation: write bridge.key.next and build the body for POST /bridge/rotate. */
export async function prepareRotation(p: BridgePaths, nowS: number): Promise<PreparedRotation> {
  const s = await newStoredKey()
  writeKeyFile(p.bridgeKeyNext, s)
  const priv = await importBridgePrivateKey(s.pkcs8)
  return { newPubkey: s.public, sigNew: await signRotation(priv, s.public, nowS), ts: nowS }
}

/**
 * Step 2, after the relay answered 200: keep the old key as `.prev` (a copy, so there is never a moment without a
 * bridge.key), then atomically rename `.next` over it.
 */
export function commitRotation(p: BridgePaths): void {
  // bridge.key must not be a link, whether it is read for the .prev copy or replaced by .next
  let isLink = false
  try {
    isLink = lstatSync(p.bridgeKey).isSymbolicLink()
  } catch {
    // no key yet
  }
  if (isLink) throw new Error(`${p.bridgeKey} is a link: a key is not written over it`)
  if (existsSync(p.bridgeKey)) {
    writeKeyFile(p.bridgeKeyPrev, JSON.parse(readFileSync(p.bridgeKey, 'utf8')))
  }
  renameSync(p.bridgeKeyNext, p.bridgeKey)
  flushDir(dirname(p.bridgeKey))
}
