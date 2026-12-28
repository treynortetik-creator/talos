// Join codes (migrations/auth/0008_join_codes.sql): the store behind POST /bridge/join. No HTTP in here. Only a code's sha256 is
// kept. A redeem burns the code and makes the joiner's key the active bridge key in ONE transaction, so a crash or a second
// caller can never leave a used code with no key, or two keys from one code. Enrolled keys are the ordinary rows of
// auth_bridge_keys: the signed hello and rotation read them exactly as they read any other bridge key.
import { timingSafeEqual } from 'node:crypto'
import { b64urlDecode, bridgeKeyId } from '@talos-app/protocol'
import type Database from 'better-sqlite3'
import { sha256 } from './util.ts'

export const JOIN_CODE_TTL_MS = 7 * 24 * 3600_000

export type JoinOutcome =
  | { ok: true; keyId: string; replaced?: true } // replaced: THIS call swapped the enrolled Mac's key for keyId
  | { ok: false; reason: 'used' | 'expired' | 'invalid' | 'has_mac' | 'revoked' }

type Row = {
  code_hash: string
  expires_at: number
  consumed_at: number | null
  consumed_by_pubkey: string | null
  revoked_at: number | null
}

/**
 * At boot: every code not yet used that is not THE current JOIN_CODE is cancelled (all of them when JOIN_CODE is unset). So
 * changing or removing the variable ends the old invite, not just stops adding to it.
 */
export function revokeOtherJoinCodes(db: Database.Database, currentCode: string | undefined, now: number): void {
  const keep = currentCode ? sha256(currentCode) : ''
  db.prepare(
    'update auth_join_codes set revoked_at = ? where consumed_at is null and revoked_at is null and code_hash != ?',
  ).run(now, keep)
}

/**
 * Stores the hash of `code`. It ends at `expiresAt` when given (never later than `ttlMs` from now), else `ttlMs` from now.
 * A code whose end is already past is stored all the same, so it answers `expired` (not `invalid`) and a wiped data folder cannot
 * bring it back to life. A code already stored keeps its first expiry (a restart changes nothing).
 */
export function seedJoinCode(
  db: Database.Database,
  code: string,
  now: number,
  expiresAt?: number,
  ttlMs = JOIN_CODE_TTL_MS,
): void {
  const end = Math.min(expiresAt ?? Number.POSITIVE_INFINITY, now + ttlMs)
  db.prepare('insert or ignore into auth_join_codes (code_hash, expires_at) values (?, ?)').run(sha256(code), end)
}

/** The stored hash that `code` matches, or null. Every stored hash is compared, each in constant time, so a miss and a hit take alike. */
export function findJoinCodeHash(db: Database.Database, code: string): string | null {
  const want = Buffer.from(sha256(code), 'hex')
  let found: string | null = null
  for (const r of db.prepare('select code_hash from auth_join_codes').all() as Array<{ code_hash: string }>) {
    const have = Buffer.from(r.code_hash, 'hex')
    if (have.length === want.length && timingSafeEqual(have, want)) found = r.code_hash
  }
  return found
}

/** Two hex or base64url strings, equal or not, in constant time. */
export function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** Whether the owner's JOIN_CODE_REPLACES names the code stored under `codeHash` (its first 8 hex characters). */
export function replaceArmed(codeHash: string, replaces: string | undefined): boolean {
  return replaces !== undefined && sameText(codeHash.slice(0, 8), replaces)
}

/** What lets a join go past a Mac already enrolled: the caller showed the key the relay trusts, or the owner set the code to replace. */
export type Retire = { keyId: string } | 'owner'

/**
 * Redeems the code stored under `codeHash` for `pubkeyB64`, whose signature the caller has already checked.
 * `hasBridgeKey` says whether a Mac is already enrolled (an active key row, or the BRIDGE_PUBKEY seed).
 * `retire` lets the join replace that Mac: `{ keyId }` is the key the caller showed (it must STILL be the active key when the
 * transaction runs), `'owner'` is the owner's own say-so for this code. Replacing deletes every stored key and stores the new one in the
 * same transaction as the burn, so there is no moment when both are trusted.
 */
export function redeemJoinCode(
  db: Database.Database,
  args: {
    codeHash: string
    pubkeyB64: string
    now: number
    hasBridgeKey: () => boolean
    activeKeyId?: () => string | null
    retire?: Retire
  },
): JoinOutcome {
  const keyId = bridgeKeyId(b64urlDecode(args.pubkeyB64))
  return db.transaction((): JoinOutcome => {
    const row = db.prepare('select * from auth_join_codes where code_hash = ?').get(args.codeHash) as Row | undefined
    if (!row) return { ok: false, reason: 'invalid' }
    // Used already: the key that used it is told ok again (its answer was lost); any other key is told used.
    if (row.consumed_at !== null)
      return row.consumed_by_pubkey === args.pubkeyB64 ? { ok: true, keyId } : { ok: false, reason: 'used' }
    if (row.revoked_at !== null) return { ok: false, reason: 'revoked' }
    if (args.now >= row.expires_at) return { ok: false, reason: 'expired' }
    const replacing = args.hasBridgeKey()
    if (replacing) {
      const active = args.activeKeyId?.() ?? null
      const allowed =
        args.retire === 'owner' || (args.retire !== undefined && active !== null && sameText(active, args.retire.keyId))
      if (!allowed) return { ok: false, reason: 'has_mac' }
    }
    const burned = db
      .prepare(
        'update auth_join_codes set consumed_at = ?, consumed_by_pubkey = ? where code_hash = ? and consumed_at is null',
      )
      .run(args.now, args.pubkeyB64, args.codeHash)
    if (burned.changes !== 1) return { ok: false, reason: 'used' }
    if (replacing) db.prepare('delete from auth_bridge_keys').run() // the old key and any key in its grace stop now
    db.prepare(
      `insert into auth_bridge_keys (key_id, pubkey, status, created_at, valid_until) values (?, ?, 'active', ?, null)
       on conflict(key_id) do update set status = 'active', valid_until = null`,
    ).run(keyId, args.pubkeyB64, args.now)
    return replacing ? { ok: true, keyId, replaced: true } : { ok: true, keyId }
  })()
}
