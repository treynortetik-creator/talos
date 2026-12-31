// A server set up with a host's one-click template: nobody types a key. What the environment does not say, the relay takes from the
// host's own variables (its address) or makes once and keeps on its disk (DATA_KEY, the push keys, the first invite). A value set by
// hand always wins, and a relay with its keys set by hand never gets here: no file, no invite of its own, no disk check.
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { JOIN_CODE_RE } from '@talos-app/protocol'
import { validDataKey } from './env.ts'

type Source = Record<string, string | undefined>

/** The file in DATA_DIR, mode 0600. Whoever has it can read everything the relay stores. */
export const OWN_FILE_NAME = 'server-keys.json'

/** How long a code the owner's Mac made for such a server lives. It is in the host's variables, and in the address Railway's button opens. */
export const OWN_INVITE_TTL_MS = 30 * 24 * 3600_000
/** How long an invite the server made itself lives: its link is in the host's log, and logs are kept and passed on. */
export const LOG_INVITE_TTL_MS = 24 * 3600_000

type Kept = {
  data_key?: string
  vapid_public_key?: string
  vapid_private_key?: string
  /** Made with the keys; its time begins when it is first offered. */
  join_code?: string
  join_code_expires_at?: number
  /** The address the Mac joined at. A second domain added at the host later must not move it: that would void every passkey. */
  origin?: string
}

/** A start refused for a reason the owner can act on: the message is all that is printed. */
export class SetupRefused extends Error {}

export const wrongSavedKey = () =>
  new SetupRefused('Restore the original key from your backup so this server can open its data.')

function readKept(file: string): Kept | undefined {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
  try {
    const v: unknown = JSON.parse(text)
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Kept
  } catch {
    // said below
  }
  throw new SetupRefused(
    `Talos did not start: the file with this server's keys (${OWN_FILE_NAME}) is damaged. Put a backup of the disk back.`,
  )
}

function flush(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Whole or not at all, and on the disk before anything is sealed with a key in it. `first`: only when no file is there yet. A host can
 * start two of us at once on one disk: then one file wins, and both go on with what is in it.
 */
function writeKept(file: string, kept: Kept, first = false): Kept {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp` // its own: a start beside this one writes too
  try {
    writeFileSync(tmp, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 })
    flush(tmp)
    if (first) linkSync(tmp, file)
    else renameSync(tmp, file)
  } catch (e) {
    if (!first || (e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  } finally {
    rmSync(tmp, { force: true })
  }
  flush(resolve(file, '..'))
  return readKept(file) ?? kept
}

const newCode = () => randomBytes(16).toString('base64url')

const TMPFS = 0x01021994

/** Is `dir` on a disk that outlives this container? Railway says it; elsewhere a disk is a file system of its own, not in memory. */
function onLastingDisk(dir: string, src: Source): boolean {
  if (src.RAILWAY_ENVIRONMENT_ID) {
    const mount = src.RAILWAY_VOLUME_MOUNT_PATH
    return !!mount && `${resolve(dir)}${sep}`.startsWith(`${resolve(mount)}${sep}`)
  }
  if (process.platform === 'linux' && statfsSync(dir).type === TMPFS) return false
  return statSync(dir).dev !== statSync('/').dev
}

/** Outside the disk: it lives as long as this container, so a restart that finds the disk empty is noticed. */
const hadDataMark = (dir: string) =>
  join(tmpdir(), `talos-had-data-${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 16)}`)

function newPushKeys(): { vapid_public_key: string; vapid_private_key: string } {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' })
  const point = [Buffer.from([4]), Buffer.from(jwk.x as string, 'base64url'), Buffer.from(jwk.y as string, 'base64url')]
  return { vapid_public_key: Buffer.concat(point).toString('base64url'), vapid_private_key: jwk.d as string }
}

/** The address the host gave this service, or undefined. */
function hostOrigin(src: Source): string | undefined {
  if (src.RAILWAY_PUBLIC_DOMAIN) return `https://${src.RAILWAY_PUBLIC_DOMAIN}`
  return src.RENDER_EXTERNAL_URL
}

/**
 * The environment with the gaps filled. `ownFile` is set when the relay's DATA_KEY is one it made itself: such a relay also makes its
 * first invite (`ownInvite`). Throws SetupRefused when what it makes could be lost, before it makes it.
 */
export function fillEnv(source: Source, now = Date.now()): { env: Source; ownFile?: string; note?: string } {
  const env: Source = {}
  for (const [k, v] of Object.entries(source)) env[k] = v === '' ? undefined : v
  // Render's edge is Cloudflare, which refuses a request that brings its own CF-Connecting-IP; a client's X-Real-IP it lets through.
  if (env.RENDER === 'true') env.CLIENT_IP_HEADER ??= 'cf-connecting-ip'

  const byHand = !!env.DATA_KEY
  const pushByHand = !!(env.VAPID_PUBLIC_KEY || env.VAPID_PRIVATE_KEY)
  let kept: Kept | undefined
  let ownFile: string | undefined
  if (env.NODE_ENV === 'production' && !(byHand && pushByHand)) {
    const dir = env.DATA_DIR ?? './data'
    const file = join(dir, OWN_FILE_NAME)
    mkdirSync(dir, { recursive: true })
    if (!onLastingDisk(dir, env))
      throw new SetupRefused(
        `Talos did not start: this server has no disk, so everything would be lost at the next update. Add a disk (a "volume") at ${dir}, then deploy again.`,
      )
    // looked at before the file: a start beside this one writes the file first, then these
    const hadData = existsSync(hadDataMark(dir))
    const sealed = existsSync(join(dir, 'relay.sqlite'))
    kept = readKept(file)
    if (!kept && hadData)
      throw new SetupRefused(
        `Talos did not start: the disk at ${dir} had this server's data and is empty now. Attach the old disk again, or deploy again to begin from nothing.`,
      )
    if (
      !byHand &&
      kept &&
      (kept.data_key !== undefined || sealed) &&
      (typeof kept.data_key !== 'string' || !validDataKey(kept.data_key))
    )
      throw wrongSavedKey()
    if (!byHand && !kept?.data_key && sealed)
      throw new SetupRefused(
        'Talos did not start: this server has data, but the key that opens it is missing. Put the old DATA_KEY back in its variables.',
      )
    const next: Kept = {
      ...kept,
      ...(byHand || kept?.data_key
        ? {}
        : { data_key: randomBytes(32).toString('base64'), join_code: kept?.join_code ?? newCode() }),
      ...(pushByHand || kept?.vapid_private_key ? {} : newPushKeys()),
    }
    kept = JSON.stringify(next) === JSON.stringify(kept) ? next : writeKept(file, next, !kept)
    try {
      writeFileSync(hadDataMark(dir), '')
    } catch {
      // only a second look; the disk check above is the first
    }
    if (!byHand) {
      ownFile = file
      env.DATA_KEY = kept.data_key
      // the store keeps the first end it was given, so a restart does not move it
      if (env.JOIN_CODE) env.JOIN_CODE_EXPIRES_AT ??= new Date(now + OWN_INVITE_TTL_MS).toISOString()
    }
    if (!pushByHand) {
      env.VAPID_PUBLIC_KEY = kept.vapid_public_key
      env.VAPID_PRIVATE_KEY = kept.vapid_private_key
    }
  }

  let note: string | undefined
  if (!env.PUBLIC_ORIGIN) {
    const given = hostOrigin(env)
    env.PUBLIC_ORIGIN = kept?.origin ?? given
    if (kept?.origin && given && given !== kept.origin)
      note = `This server stays at ${kept.origin}, the address your devices were set up with. The host now also names ${given}.`
    if (!env.PUBLIC_ORIGIN && env.RAILWAY_ENVIRONMENT_ID)
      throw new SetupRefused(
        'Talos did not start: this server has no address yet. In Railway, open Settings, Networking, press Generate Domain, then deploy again.',
      )
  }
  if (env.PUBLIC_ORIGIN && URL.canParse(env.PUBLIC_ORIGIN)) {
    env.RP_ID ??= new URL(env.PUBLIC_ORIGIN).hostname
    if (!pushByHand && kept) env.VAPID_SUBJECT ??= new URL(env.PUBLIC_ORIGIN).origin // who push services may ask; https is allowed
  }
  return { env, ...(ownFile ? { ownFile } : {}), ...(note ? { note } : {}) }
}

/** The invite this server made for its first Mac: the same one at every start, a new one once it has ended. */
export function ownInvite(file: string, now: number): { code: string; expiresAt: number } {
  const kept = readKept(file) ?? {}
  const good = kept.join_code && JOIN_CODE_RE.test(kept.join_code) ? kept.join_code : undefined
  const end = kept.join_code_expires_at
  if (good && end !== undefined && end > now) return { code: good, expiresAt: end }
  const made = { code: good && end === undefined ? good : newCode(), expiresAt: now + LOG_INVITE_TTL_MS }
  writeKept(file, { ...kept, join_code: made.code, join_code_expires_at: made.expiresAt })
  return made
}

/** A Mac has joined: from now on this address is the server's, whatever the host calls it later. */
export function keepAddress(file: string, origin: string): void {
  const kept = readKept(file) ?? {}
  if (kept.origin !== origin) writeKept(file, { ...kept, origin })
}
