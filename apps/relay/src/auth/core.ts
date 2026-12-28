// All auth state and rules, with no HTTP in it: sessions, enrollment codes, passkey credentials, the
// device registry and bridge keys. Everything lives in the `auth_*` tables (migrations/auth/0001_init.sql).
import { createHash } from 'node:crypto'
import type { JwkP256T } from '@talos-app/protocol'
import { b64urlDecode, bridgeKeyId, enrollCodeId, randomBytes } from '@talos-app/protocol'
import type Database from 'better-sqlite3'
import { LOG_INVITE_TTL_MS, OWN_INVITE_TTL_MS, ownInvite } from '../own-setup.ts'
import type { RelayServices } from '../services.ts'
import {
  type JoinOutcome,
  type Retire,
  redeemJoinCode,
  replaceArmed,
  revokeOtherJoinCodes,
  seedJoinCode,
} from './join-store.ts'
import { acceptNewMac, MAC_APP_NAME } from './new-mac-store.ts'
import {
  BRIDGE_NONCE_TTL_MS,
  BRIDGE_PREVIOUS_KEY_MS,
  CHALLENGE_TTL_MS,
  ENROLL_FAILURE_LIMIT,
  ENROLL_FAILURE_WINDOW_MS,
  newToken,
  sessionIdleMs,
  sessionTtlMs,
  sha256,
} from './util.ts'

/** Why a session ended. The app keeps unsent messages only for 'expired' and 'signed_in_again'; any other value, or none, wipes them. */
export type SessionEndReason =
  | 'expired'
  | 'revoked'
  | 'logged_out'
  | 'logged_out_everywhere'
  | 'replaced'
  | 'signed_in_again'
/**
 * A cookie lives as long as the sign-in length in force when it was issued, and that setting can be lowered later. So every
 * end record is kept for the largest value the setting allows (365 days), whatever the current setting is.
 */
const SESSION_END_KEEP_MS = 365 * 24 * 3600_000

export type SessionRow = { id: string; credentialId: string | null; deviceId: string | null; slid?: boolean }
export type CredentialRow = {
  credentialId: string
  publicKey: Uint8Array
  counter: number
  transports: string[] | undefined
  deviceName: string
  createdAt: number
  lastUsedAt: number | null
}
export type DeviceRow = {
  id: string
  name: string
  pubkeyJwk: JwkP256T
  credentialId: string | null
  binding: string
  codeId: string | null
  pinned: boolean
  revoked: boolean
  createdAt: number
  lastUsedAt: number | null
  /** When this device first signed in by proving its device key; null until then (older clients never do). */
  loginProvenAt: number | null
}
export type TrustedKey = { keyId: string; publicKeyB64: string }

/** A device's last-used time moves at most this often. Fine enough for "used 5 minutes ago", coarse enough to be cheap. */
export const DEVICE_USE_INTERVAL_MS = 5 * 60_000
/** After a failed last-used write, that device is not tried again (or logged again) for this long. */
export const DEVICE_USE_RETRY_MS = 60_000
/** The same failed session bookkeeping is logged at most this often, not once per request. */
const SESSION_WRITE_LOG_MS = 60_000

// A cookie sent to the old DNS name after a rename must never work at the new name or on the Mac's pinned listener.
const sessionIdFor = (token: string, phone?: string) => sha256(phone ? `${phone}\0${token}` : token)

export class AuthCore {
  /** When this process last wrote each device's last-used time, so a busy socket does not ask the database every frame. */
  private deviceUseSeen = new Map<string, number>()
  /** When each device's last-used write last failed, so a broken database is logged and retried once a minute, not per frame. */
  private deviceUseFailed = new Map<string, number>()
  /** When each kind of failed session bookkeeping was last logged, by its message. */
  private sessionWriteLogged = new Map<string, number>()
  readonly db: Database.Database
  private readonly ttlMs: number
  private readonly idleMs: number
  constructor(private services: RelayServices) {
    this.ttlMs = sessionTtlMs(services.env)
    this.idleMs = sessionIdleMs(services.env)
    this.db = services.db
    this.adoptForcedEnvKey()
    if (services.env.TLS_CERT_FILE) this.leaveOldAddress(services.env.PUBLIC_ORIGIN)
    const { JOIN_CODE, JOIN_CODE_EXPIRES_AT, OWN_FILE } = services.env
    if (OWN_FILE && !JOIN_CODE && !this.hasBridgeKey()) {
      this.offerOwnInvite(OWN_FILE)
      return
    }
    revokeOtherJoinCodes(this.db, JOIN_CODE, this.now()) // an invite the owner replaced or removed is cancelled
    this.warnJoinReplaces(JOIN_CODE, services.env.JOIN_CODE_REPLACES)
    if (JOIN_CODE)
      seedJoinCode(
        this.db,
        JOIN_CODE,
        this.now(),
        JOIN_CODE_EXPIRES_AT ? Date.parse(JOIN_CODE_EXPIRES_AT) : undefined,
        OWN_FILE ? OWN_INVITE_TTL_MS : undefined,
      )
  }

  /**
   * A server from a template that has no Mac and was given no code: its own invite, written where only the owner of the host account
   * can read it. Straight to stdout: the logger takes codes and addresses out, and this one line is the whole point.
   */
  private offerOwnInvite(file: string): void {
    const { code, expiresAt } = ownInvite(file, this.now())
    revokeOtherJoinCodes(this.db, code, this.now())
    seedJoinCode(this.db, code, this.now(), expiresAt, LOG_INVITE_TTL_MS)
    process.stdout.write(
      `Your Talos server is ready. Copy this link into Talos on your Mac, and show it to nobody: ${this.services.env.PUBLIC_ORIGIN}/join#c=${code}\n`,
    )
  }

  /** JOIN_CODE_REPLACES is a standing takeover for one invite: say so at every boot, and say when it names no current invite. */
  private warnJoinReplaces(code: string | undefined, replaces: string | undefined): void {
    if (!replaces) return
    if (code && replaceArmed(sha256(code), replaces))
      this.services.log.warn(
        {},
        'JOIN_CODE_REPLACES is on: whoever redeems the current invite becomes THE Mac. Remove it after the join.',
      )
    else
      this.services.log.warn(
        {},
        'JOIN_CODE_REPLACES does not match the current JOIN_CODE, so it does nothing. Remove it.',
      )
  }

  /**
   * Recovery boot (BRIDGE_PUBKEY_FORCE=1): the env key becomes THE active key and every stored key is retired, in one
   * transaction. Without this the rotated key stays in the table as 'active', and turning FORCE off again would trust
   * a key the owner just declared dead (audit D12). Runs once per relay start, when the auth state is first built.
   */
  private adoptForcedEnvKey(): void {
    const env = this.envKey()
    if (!env || !this.services.env.BRIDGE_PUBKEY_FORCE) return
    const now = this.now()
    this.db.transaction(() => {
      this.db.prepare('delete from auth_bridge_keys').run()
      this.db
        .prepare(
          "insert into auth_bridge_keys (key_id, pubkey, status, created_at, valid_until) values (?, ?, 'active', ?, null)",
        )
        .run(env.keyId, env.publicKeyB64, now)
    })()
  }

  /**
   * The server inside the Mac app moved to another port. The Mac trusts no window from before, but a browser sends the same cookie to every
   * port of 127.0.0.1: a window with an old sign-in and no key here looked signed in, and each new code it was given got "code_invalid".
   */
  private leaveOldAddress(origin: string): void {
    const was = this.db.prepare("select value from core_state where key = 'own_address'").pluck().get()
    if (was === origin) return
    this.db.transaction(() => {
      if (was !== undefined) {
        this.signOutEverywhere()
        // only this Mac's window was ever here: its rows go whole, or each port would leave one more removed device in the list
        for (const d of this.devices())
          if (this.revokeDevice(d.id)) this.db.prepare('delete from auth_devices where id = ?').run(d.id)
      }
      this.db.prepare("insert or replace into core_state (key, value) values ('own_address', ?)").run(origin)
    })()
  }

  private now(): number {
    return this.services.clock.now()
  }

  /** Removes expired rows. Cheap enough to run on every login and enrollment call. */
  purge(): void {
    const now = this.now()
    this.db.prepare('delete from auth_challenges where expires_at <= ?').run(now)
    this.db.prepare('delete from auth_bridge_nonces where expires_at <= ?').run(now)
    this.db.prepare('delete from auth_enroll_codes where expires_at <= ?').run(now - 24 * 3600_000)
    this.endSessions('expires_at <= ? or last_seen_at <= ?', [now, now - this.idleMs], 'expired')
    this.db.prepare('delete from auth_session_ends where ended_at <= ?').run(now - SESSION_END_KEEP_MS)
    this.db.prepare('delete from auth_bridge_keys where status = ? and valid_until <= ?').run('previous', now)
  }

  // ---- user ------------------------------------------------------------------------------------------------------

  /** The fixed WebAuthn userID: 16 random bytes created once. */
  userHandle(): Uint8Array<ArrayBuffer> {
    const row = this.db.prepare('select user_handle from auth_user where id = 1').get() as
      | { user_handle: Buffer }
      | undefined
    if (row) return new Uint8Array(row.user_handle)
    const handle = randomBytes(16)
    this.db
      .prepare('insert or ignore into auth_user (id, user_handle, created_at) values (1, ?, ?)')
      .run(Buffer.from(handle), this.now())
    const again = this.db.prepare('select user_handle from auth_user where id = 1').get() as { user_handle: Buffer }
    return new Uint8Array(again.user_handle)
  }

  // ---- credentials -----------------------------------------------------------------------------------------------

  private credFrom(r: Record<string, unknown>): CredentialRow {
    return {
      credentialId: r.credential_id as string,
      publicKey: new Uint8Array(r.public_key as Buffer),
      counter: r.counter as number,
      transports: r.transports ? (JSON.parse(r.transports as string) as string[]) : undefined,
      deviceName: r.device_name as string,
      createdAt: r.created_at as number,
      lastUsedAt: (r.last_used_at as number | null) ?? null,
    }
  }

  credentials(): CredentialRow[] {
    return (
      this.db.prepare('select * from auth_credentials order by created_at').all() as Record<string, unknown>[]
    ).map((r) => this.credFrom(r))
  }

  credential(id: string): CredentialRow | null {
    const r = this.db.prepare('select * from auth_credentials where credential_id = ?').get(id) as
      | Record<string, unknown>
      | undefined
    return r ? this.credFrom(r) : null
  }

  addCredential(c: {
    credentialId: string
    publicKey: Uint8Array
    counter: number
    transports?: string[]
    deviceName: string
  }): void {
    this.db
      .prepare(
        'insert into auth_credentials (credential_id, public_key, counter, transports, device_name, created_at) values (?, ?, ?, ?, ?, ?)',
      )
      .run(
        c.credentialId,
        Buffer.from(c.publicKey),
        c.counter,
        c.transports ? JSON.stringify(c.transports) : null,
        c.deviceName,
        this.now(),
      )
  }

  /** The passkeys a paired device signs in with. One registered through a link the Mac never said yes to is not among them. */
  pairedPasskeys(): string[] {
    return this.db
      .prepare(
        'select distinct c.credential_id from auth_credentials c join auth_devices d on d.credential_id = c.credential_id where d.pinned = 1 and d.revoked = 0',
      )
      .pluck()
      .all() as string[]
  }
  passkeyPaired(credentialId: string): boolean {
    return this.pairedPasskeys().includes(credentialId)
  }

  touchCredential(id: string, counter: number): void {
    this.db
      .prepare('update auth_credentials set counter = ?, last_used_at = ? where credential_id = ?')
      .run(counter, this.now(), id)
  }

  // ---- enrollment codes ------------------------------------------------------------------------------------------

  addCode(c: { codeId: string; hash: string; expiresAt: number; label?: string }): 'created' | 'exists' | 'conflict' {
    const row = this.db.prepare('select code_auth_hash from auth_enroll_codes where code_id = ?').get(c.codeId) as
      | { code_auth_hash: string }
      | undefined
    if (row) return row.code_auth_hash === c.hash ? 'exists' : 'conflict'
    if (enrollCodeId(c.hash) !== c.codeId) return 'conflict'
    this.db
      .prepare(
        'insert into auth_enroll_codes (code_id, code_auth_hash, label, created_at, expires_at) values (?, ?, ?, ?, ?)',
      )
      .run(c.codeId, c.hash, c.label ?? null, this.now(), c.expiresAt)
    return 'created'
  }

  /** The unburned, unused, unexpired code whose hash is sha256(codeAuth), or null. Does not count a failure. */
  findCode(codeAuth: string): { codeId: string; expiresAt: number; registeredCredentialId: string | null } | null {
    const r = this.db
      .prepare(
        'select code_id, expires_at, registered_credential_id from auth_enroll_codes where code_auth_hash = ? and used_at is null and burned_at is null and expires_at > ?',
      )
      .get(sha256(codeAuth), this.now()) as
      | { code_id: string; expires_at: number; registered_credential_id: string | null }
      | undefined
    return r ? { codeId: r.code_id, expiresAt: r.expires_at, registeredCredentialId: r.registered_credential_id } : null
  }

  /**
   * One passkey per code: true only for the first registration that claims it. The code is checked again in the same
   * statement (unused, unburned, unexpired), because the caller found it before awaiting the passkey verification and it
   * may have been burned or run out since (R1-3).
   */
  claimCodeForRegistration(codeId: string, credentialId: string): boolean {
    const now = this.now()
    return (
      this.db
        .prepare(
          'update auth_enroll_codes set registered_at = ?, registered_credential_id = ? where code_id = ? and registered_at is null and used_at is null and burned_at is null and expires_at > ?',
        )
        .run(now, credentialId, codeId, now).changes === 1
    )
  }

  /**
   * Checks a presented code_auth from `ip`, the lockout key (`enrollIpKey`), or null when the request has no safe key:
   * then nothing is counted and nothing locks. Returns `'locked'` (recording nothing) while that address has used up its
   * misses; otherwise the hit, or null after recording one miss for that address. Misses never burn other codes (spec 5.2).
   */
  checkCode(codeAuth: string, ip: string | null): ReturnType<AuthCore['findCode']> | 'locked' {
    if (ip !== null && this.enrollLocked(ip)) return 'locked'
    const hit = this.findCode(codeAuth)
    if (hit) return hit
    this.recordEnrollFailure(ip)
    return null
  }

  /** True while `ip` has ENROLL_FAILURE_LIMIT or more misses inside the window. */
  enrollLocked(ip: string): boolean {
    const { n } = this.db
      .prepare('select count(*) as n from auth_enroll_failures where ip = ? and at > ?')
      .get(ip, this.now() - ENROLL_FAILURE_WINDOW_MS) as { n: number }
    return n >= ENROLL_FAILURE_LIMIT
  }

  /**
   * Counts one failed code attempt from `ip` (null = no safe key: not counted per address); the 5th in 10 minutes locks
   * out that address (its rows stay as the lockout). No other code is burned. `heldCodeId` is a code the failing call has
   * claimed (a wrong device proof): the miss is also counted per CODE, and the code's own 5th wrong proof inside the
   * window, from any mix of addresses, burns it, so a leaked code's holder cannot loop wrong proofs.
   */
  recordEnrollFailure(ip: string | null, heldCodeId?: string): void {
    if (ip === null && heldCodeId === undefined) return
    const now = this.now()
    this.db
      .prepare('insert into auth_enroll_failures (at, ip, code_id) values (?, ?, ?)')
      .run(now, ip ?? '', heldCodeId ?? null)
    this.db.prepare('delete from auth_enroll_failures where at <= ?').run(now - ENROLL_FAILURE_WINDOW_MS)
    if (heldCodeId === undefined) return
    const { n } = this.db
      .prepare('select count(*) as n from auth_enroll_failures where code_id = ?')
      .get(heldCodeId) as { n: number }
    if (n >= ENROLL_FAILURE_LIMIT)
      this.db
        .prepare('update auth_enroll_codes set burned_at = ? where code_id = ? and burned_at is null')
        .run(now, heldCodeId)
  }

  /** The setup code (public id) that minted this session via enroll/session, or null for a passkey session. */
  sessionEnrollCodeId(sessionId: string): string | null {
    return (
      (this.db.prepare('select enroll_code_id from auth_sessions where id = ?').pluck().get(sessionId) as
        | string
        | null
        | undefined) ?? null
    )
  }

  /**
   * Takes the code for ONE device/verify call, atomically and synchronously (WP-N0 review F2: before the first await, so
   * two parallel calls cannot both enroll). True only for the call that got it.
   */
  claimCode(codeId: string): boolean {
    return (
      this.db
        .prepare('update auth_enroll_codes set used_at = ? where code_id = ? and used_at is null and burned_at is null')
        .run(this.now(), codeId).changes === 1
    )
  }

  /**
   * True only while the code this call claimed (`claimCode`) is still claimed, unburned and unexpired, checked in one statement
   * after the device route's awaits: a burn (sign out everywhere, the 5th wrong proof) or the expiry during them must not
   * let a device be written under it (the R1-3 race, on the device route).
   */
  codeStillClaimed(codeId: string): boolean {
    const now = this.now()
    return (
      this.db
        .prepare(
          'update auth_enroll_codes set used_at = ? where code_id = ? and used_at is not null and burned_at is null and expires_at > ?',
        )
        .run(now, codeId, now).changes === 1
    )
  }

  /** Gives a claimed code back when the call that claimed it did not enroll anything (a retry with proof must work). */
  releaseCode(codeId: string): void {
    this.db.prepare('update auth_enroll_codes set used_at = null where code_id = ? and burned_at is null').run(codeId)
  }

  markCodeUsed(codeId: string): void {
    this.db.prepare('update auth_enroll_codes set used_at = ? where code_id = ?').run(this.now(), codeId)
  }

  // ---- sessions --------------------------------------------------------------------------------------------------

  /** Creates a session and returns the cookie value (only its sha256 is stored). */
  createSession(credentialId: string | null, deviceId: string | null, phone?: string): string {
    const token = newToken(32)
    const now = this.now()
    this.db
      .prepare(
        'insert into auth_sessions (id, credential_id, device_id, created_at, last_seen_at, expires_at) values (?, ?, ?, ?, ?, ?)',
      )
      .run(sessionIdFor(token, phone), credentialId, deviceId, now, now, now + this.ttlMs)
    return token
  }

  /**
   * WP-N0: the session a setup code buys in a native shell. Unpinned and passkey-less (`credential_id` null). One per
   * code: any session an earlier call made for this code is deleted in the same transaction, so two never coexist.
   */
  createSessionForCode(codeId: string, phone?: string): string {
    const token = newToken(32)
    const now = this.now()
    this.db.transaction(() => {
      this.db.prepare('delete from auth_sessions where enroll_code_id = ?').run(codeId)
      this.db
        .prepare(
          'insert into auth_sessions (id, credential_id, device_id, created_at, last_seen_at, expires_at, enroll_code_id) values (?, null, null, ?, ?, ?, ?)',
        )
        .run(sessionIdFor(token, phone), now, now, now + this.ttlMs, codeId)
    })()
    return token
  }

  /**
   * Runs a write that only keeps a session's record tidy. A failure (a full disk) is logged and answered with false, never
   * thrown. Only for a write the caller's yes or no does not depend on: decide who gets in from what was read, before this.
   */
  private sessionBookkeeping(write: () => void, failed: string): boolean {
    try {
      write()
      return true
    } catch (e) {
      const now = this.now()
      const last = this.sessionWriteLogged.get(failed)
      if (last === undefined || Math.abs(now - last) >= SESSION_WRITE_LOG_MS) {
        this.sessionWriteLogged.set(failed, now)
        this.services.log.warn({ err: String(e) }, failed)
      }
      return false
    }
  }

  /**
   * Valid, unexpired, not idle past SESSION_IDLE_DAYS. Slides the SESSION_TTL_DAYS expiry forward. The answer comes from the
   * stored times alone: when the relay cannot write, a live session stays good until its stored limits (it does not slide),
   * and one past them is refused although its row is still there.
   */
  lookupSession(token: string | null, phone?: string): SessionRow | null {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
    const id = sessionIdFor(token, phone)
    const r = this.db.prepare('select * from auth_sessions where id = ?').get(id) as
      | { id: string; credential_id: string | null; device_id: string | null; last_seen_at: number; expires_at: number }
      | undefined
    if (!r) return null
    const now = this.now()
    if (now >= r.expires_at || now - r.last_seen_at > this.idleMs) {
      this.sessionBookkeeping(
        () => this.endSessions('id = ?', [id], 'expired'),
        'could not record that a session expired',
      )
      return null
    }
    if (now - r.last_seen_at > 60_000) {
      const slid = this.sessionBookkeeping(
        () =>
          this.db
            .prepare('update auth_sessions set last_seen_at = ?, expires_at = ? where id = ?')
            .run(now, now + this.ttlMs, id),
        'could not record when a session was last used',
      )
      if (slid) return { id, credentialId: r.credential_id, deviceId: r.device_id, slid }
    }
    return { id, credentialId: r.credential_id, deviceId: r.device_id }
  }

  /**
   * The same judgement as `lookupSession`, with NO side effect: it does not slide the expiry, touch `last_seen_at`, or end a
   * session that ran out. For a caller that only wants to know "is this the owner's live session" (the attest route's
   * rate bucket), where a refresh or a deletion would be a hole an unauthenticated caller could use.
   */
  peekSession(token: string | null, phone?: string): { id: string; deviceId: string | null } | null {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
    const id = sessionIdFor(token, phone)
    const r = this.db.prepare('select device_id, last_seen_at, expires_at from auth_sessions where id = ?').get(id) as
      | { device_id: string | null; last_seen_at: number; expires_at: number }
      | undefined
    if (!r) return null
    const now = this.now()
    if (now >= r.expires_at || now - r.last_seen_at > this.idleMs) return null
    return { id, deviceId: r.device_id }
  }

  /** The device attached to the session now (device/verify attaches it after a socket may have opened), or null. */
  sessionDeviceId(sessionId: string): string | null {
    const r = this.db.prepare('select device_id from auth_sessions where id = ?').get(sessionId) as
      | { device_id: string | null }
      | undefined
    return r?.device_id ?? null
  }

  attachDevice(sessionId: string, deviceId: string): void {
    this.db.prepare('update auth_sessions set device_id = ? where id = ?').run(deviceId, sessionId)
  }
  /**
   * True while the session row exists, has not expired and is not idle past its limit. Does not slide the expiry. The idle
   * check matters when the clean-up could not delete the row: an open socket must end with its session all the same.
   */
  sessionExists(sessionId: string): boolean {
    const r = this.db.prepare('select last_seen_at, expires_at from auth_sessions where id = ?').get(sessionId) as
      | { last_seen_at: number; expires_at: number }
      | undefined
    const now = this.now()
    return Boolean(r && r.expires_at > now && now - r.last_seen_at <= this.idleMs)
  }

  /** Ends sessions and remembers why, in one step: the app asks (`endedReason`) when its cookie stops working. */
  private endSessions(where: string, params: unknown[], reason: string): number {
    return this.db.transaction(() => {
      this.db
        .prepare(
          `insert or replace into auth_session_ends (id, reason, ended_at, device_id, credential_id) select id, ?, ?, device_id, credential_id from auth_sessions where ${where}`,
        )
        .run(reason, this.now(), ...params)
      return this.db.prepare(`delete from auth_sessions where ${where}`).run(...params).changes
    })()
  }

  /** `reason` names why it ended for the app. A sign-in over a live cookie passes 'signed_in_again' (the queue is kept). */
  deleteSession(sessionId: string, reason?: SessionEndReason): void {
    if (reason) this.endSessions('id = ?', [sessionId], reason)
    else this.db.prepare('delete from auth_sessions where id = ?').run(sessionId)
  }
  /**
   * "Sign out everywhere": every session ends and every pairing in progress is cancelled, in ONE transaction (a crash or a
   * failure between the two leaves neither half done). Returns the ids of the devices it revoked, for the Mac to be told.
   */
  signOutEverywhere(): string[] {
    return this.db.transaction(() => {
      this.deleteAllSessions()
      return this.cancelPairings()
    })()
  }

  /**
   * Cancels every pairing in progress: each code shown and not yet burned is burned (a phone that holds a session from it, or
   * comes back with it, gets nothing); each passkey registered against such a code is deleted unless a paired device uses it
   * (a half-paired passkey must not sign in); each device that did its half but was NEVER paired (the Mac's y still pending)
   * is revoked, so a y that arrives later changes nothing. A device that was paired once and is unpinned only because a
   * re-enroll prompt went unanswered is left alone. Devices already paired stay paired. Call inside a transaction.
   */
  cancelPairings(): string[] {
    return this.db.transaction(() => {
      const creds = this.db
        .prepare(
          'select distinct registered_credential_id from auth_enroll_codes where burned_at is null and registered_credential_id is not null',
        )
        .pluck()
        .all() as string[]
      this.db.prepare('update auth_enroll_codes set burned_at = ? where burned_at is null').run(this.now())
      const pending = this.db
        .prepare('select id from auth_devices where pinned = 0 and revoked = 0 and ever_pinned = 0')
        .pluck()
        .all() as string[]
      for (const id of pending) this.revokeDevice(id)
      for (const credId of creds) {
        const { n } = this.db
          .prepare(
            'select count(*) as n from auth_devices where credential_id = ? and (pinned = 1 or ever_pinned = 1) and revoked = 0',
          )
          .get(credId) as { n: number }
        if (n === 0) this.db.prepare('delete from auth_credentials where credential_id = ?').run(credId)
      }
      return pending
    })()
  }

  deleteAllSessions(): void {
    // One transaction: a failure while relabelling must not leave sessions ended with the wrong reason.
    this.db.transaction(() => {
      this.endSessions('1 = 1', [], 'logged_out_everywhere')
      // A session that had already run out of time, or was signed in again, is "signed out everywhere" too, from this moment.
      this.db
        .prepare(
          "update auth_session_ends set reason = 'logged_out_everywhere' where reason in ('expired', 'signed_in_again')",
        )
        .run()
    })()
  }

  /**
   * Why this session is no longer good: what was recorded when it ended, or 'expired' for a row that is still stored but
   * past its limits. Null when nothing is known (a cookie the relay never issued, or a record it has since dropped): the
   * app treats that as "wipe", never as "keep".
   */
  endedReason(sessionId: string): SessionEndReason | null {
    const ended = this.db.prepare('select reason from auth_session_ends where id = ?').get(sessionId) as
      | { reason: SessionEndReason }
      | undefined
    if (ended) return ended.reason
    const r = this.db.prepare('select last_seen_at, expires_at from auth_sessions where id = ?').get(sessionId) as
      | { last_seen_at: number; expires_at: number }
      | undefined
    const now = this.now()
    return r && (now >= r.expires_at || now - r.last_seen_at > this.idleMs) ? 'expired' : null
  }
  endedReasonForToken(token: string | null, phone?: string): SessionEndReason | null {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
    return this.endedReason(sessionIdFor(token, phone))
  }

  // ---- WebAuthn challenges ---------------------------------------------------------------------------------------

  putChallenge(
    kind: 'reg' | 'login' | 'device',
    challenge: string,
    sessionId?: string,
    purpose?: string,
    ttlMs: number = CHALLENGE_TTL_MS,
  ): void {
    this.db
      .prepare(
        'insert or replace into auth_challenges (challenge, kind, session_id, purpose, expires_at) values (?, ?, ?, ?, ?)',
      )
      .run(challenge, kind, sessionId ?? null, purpose ?? null, this.now() + ttlMs)
  }

  /** Single use: true only for the first call with a live challenge of this kind (and session and purpose, if given). */
  consumeChallenge(kind: 'reg' | 'login' | 'device', challenge: string, sessionId?: string, purpose?: string): boolean {
    const r = this.db
      .prepare(
        "delete from auth_challenges where challenge = ? and kind = ? and expires_at > ? and coalesce(session_id, '') = ? and coalesce(purpose, '') = ?",
      )
      .run(challenge, kind, this.now(), sessionId ?? '', purpose ?? '')
    return r.changes === 1
  }

  // ---- devices ---------------------------------------------------------------------------------------------------

  private deviceFrom(r: Record<string, unknown>): DeviceRow {
    return {
      id: r.id as string,
      name: r.name as string,
      pubkeyJwk: JSON.parse(r.pubkey_jwk as string) as JwkP256T,
      credentialId: (r.credential_id as string | null) ?? null,
      binding: r.binding as string,
      codeId: (r.code_id as string | null) ?? null,
      pinned: r.pinned === 1,
      revoked: r.revoked === 1,
      createdAt: r.created_at as number,
      lastUsedAt: (r.last_used_at as number | null) ?? null,
      loginProvenAt: (r.login_proven_at as number | null) ?? null,
    }
  }

  device(id: string): DeviceRow | null {
    const r = this.db.prepare('select * from auth_devices where id = ?').get(id) as Record<string, unknown> | undefined
    return r ? this.deviceFrom(r) : null
  }

  devices(): DeviceRow[] {
    return (this.db.prepare('select * from auth_devices order by created_at').all() as Record<string, unknown>[]).map(
      (r) => this.deviceFrom(r),
    )
  }

  /**
   * Inserts a device, or re-enrolls an existing unrevoked one (an unpinned one stays unpinned; a pinned one stays pinned).
   * A change of passkey also drops the device's web push addresses. Returns how many sessions it ended.
   */
  upsertDevice(d: {
    id: string
    name: string
    pubkeyJwk: JwkP256T
    credentialId: string | null
    binding: string
    codeId: string
  }): number {
    return this.db.transaction(() => {
      const old = this.db
        .prepare('select credential_id from auth_devices where id = ? and revoked = 0')
        .pluck()
        .get(d.id) as string | null | undefined
      this.db
        .prepare(
          `insert into auth_devices (id, name, pubkey_jwk, credential_id, binding, code_id, pinned, revoked, created_at)
           values (?, ?, ?, ?, ?, ?, 0, 0, ?)
           on conflict(id) do update set name = excluded.name, credential_id = excluded.credential_id,
             binding = excluded.binding, code_id = excluded.code_id, pinned = auth_devices.pinned, declined = 0`,
        )
        .run(d.id, d.name, JSON.stringify(d.pubkeyJwk), d.credentialId, d.binding, d.codeId, this.now())
      // `old` is undefined for a device seen for the first time, null for one that had no passkey (a setup code).
      if (old === undefined || old === d.credentialId) return 0
      // Its browser and Home Screen push addresses go: a session cookie alone can add one, so whoever stole a session may have.
      // The app sends its own again on its next open. The iPhone app's Apple token stays: only the device key can register it.
      this.db.prepare('delete from core_push_subs where device_id = ?').run(d.id)
      if (old === null) return 0
      // A re-pair under a new passkey leaves the old one behind. This device's sessions that carry it end either way. The
      // passkey itself, and its other sessions, go once no other unrevoked device uses it: one still waiting for the Mac's y
      // counts, one the Mac declined does not (declineDevice marks it).
      let ended = this.endSessions('device_id = ? and credential_id = ?', [d.id, old], 'revoked')
      const { n } = this.db
        .prepare(
          'select count(*) as n from auth_devices where credential_id = ? and (pinned = 1 or ever_pinned = 1 or declined = 0) and revoked = 0 and id != ?',
        )
        .get(old, d.id) as { n: number }
      if (n === 0) {
        this.db.prepare('delete from auth_credentials where credential_id = ?').run(old)
        ended += this.endSessions('credential_id = ?', [old], 'revoked')
      }
      return ended
    })()
  }

  setPinned(id: string, pinned: boolean): void {
    this.db
      .prepare(
        'update auth_devices set pinned = ?, ever_pinned = ever_pinned or ?, declined = declined and not ? where id = ? and revoked = 0',
      )
      .run(pinned ? 1 : 0, pinned ? 1 : 0, pinned ? 1 : 0, id)
  }

  /**
   * The Mac answered N. A device that was never pinned takes the passkey it registered with it, and every session that
   * carries that passkey ends, so a stranger cannot sign in again or pair under it later. Both happen only when no device
   * that is pinned, or was ever pinned, still uses the passkey (the same test as cancelPairings): a once-paired device
   * keeps its passkey and its session. The declined device's own session ends only through that route; otherwise it stays,
   * unpinned: it sees the waiting notice and nothing else (and cannot log the owner out, which needs a pinned session).
   * A never-pinned device is marked declined, so that a later re-pair of another device does not take it for one still
   * waiting for the y. Its link to the passkey stays: an N answers one code, and a y to another code can still pin it.
   */
  declineDevice(id: string): void {
    const d = this.db
      .prepare('select credential_id, ever_pinned from auth_devices where id = ? and revoked = 0')
      .get(id) as { credential_id: string | null; ever_pinned: number } | undefined
    if (!d) return
    this.db.transaction(() => {
      this.db.prepare('update auth_devices set pinned = 0, declined = not ever_pinned where id = ?').run(id)
      if (d.ever_pinned || !d.credential_id) return
      const { n } = this.db
        .prepare(
          'select count(*) as n from auth_devices where credential_id = ? and (pinned = 1 or ever_pinned = 1) and revoked = 0',
        )
        .get(d.credential_id) as { n: number }
      if (n === 0) {
        this.db.prepare('delete from auth_credentials where credential_id = ?').run(d.credential_id)
        // A session that still carries the deleted passkey must not pair another device under it (device/verify copies the
        // session's credential id): end it, so a retry registers a fresh passkey.
        this.endSessions('credential_id = ?', [d.credential_id], 'revoked')
      }
    })()
  }

  /**
   * Unpins a device, kills its sessions, and drops the passkey credential once no pinned (or once-pinned) device uses it.
   * Returns false if the device is unknown.
   */
  revokeDevice(id: string): boolean {
    const d = this.device(id)
    if (!d) return false
    this.db.transaction(() => {
      this.db.prepare('update auth_devices set revoked = 1, pinned = 0 where id = ?').run(id)
      this.endSessions('device_id = ?', [id], 'revoked')
      // Its browser and Home Screen push subscriptions go with it, whichever route revoked it.
      this.db.prepare('delete from core_push_subs where device_id = ?').run(id)
      // ...and so does the readout of how its last push left ("Why was that push plain?").
      this.db.prepare('delete from core_push_last where device_id = ?').run(id)
      // ...and the iPhone app's Apple token and notification keys.
      this.db.prepare('delete from core_push_devices where device_id = ?').run(id)
      this.db.prepare('delete from core_native_grants where device_id = ?').run(id)
      this.db.prepare('delete from core_native_act_devices where device_id = ?').run(id)
      // ...including a session of this device that ended earlier in a way that keeps the queue ('expired', 'signed_in_again').
      this.db
        .prepare(
          "update auth_session_ends set reason = 'revoked' where reason in ('expired', 'signed_in_again') and device_id = ?",
        )
        .run(id)
      if (d.credentialId) this.dropUnpairedPasskey(d.credentialId)
    })()
    return true
  }

  /**
   * Deletes a passkey and ends its sessions, unless an unrevoked device that is pinned, or once was, still uses it. Part of
   * every revoke; device/verify also calls it for the passkey a device was moving to when the owner revoked it. Returns how
   * many sessions it ended.
   */
  dropUnpairedPasskey(credentialId: string): number {
    return this.db.transaction(() => {
      const { n } = this.db
        .prepare(
          'select count(*) as n from auth_devices where credential_id = ? and (pinned = 1 or ever_pinned = 1) and revoked = 0',
        )
        .get(credentialId) as { n: number }
      if (n > 0) return 0
      this.db.prepare('delete from auth_credentials where credential_id = ?').run(credentialId)
      const ended = this.endSessions('credential_id = ?', [credentialId], 'revoked')
      this.db
        .prepare(
          "update auth_session_ends set reason = 'revoked' where reason in ('expired', 'signed_in_again') and credential_id = ?",
        )
        .run(credentialId)
      return ended
    })()
  }

  /**
   * Remembers that this device has proved its key, so a later sign-in naming it must prove it again. Keeps the first time.
   * The first time ever (login_proven_at was null) also ends every session already attached to this device except
   * `keepSessionId`: those were attached without a proof (the compat path, or before this change) and must not outlive the
   * moment the device becomes provable. One transaction. Returns how many sessions it ended (0 on a repeat).
   */
  markLoginProven(id: string, keepSessionId?: string): number {
    return this.db.transaction(() => {
      const r = this.db
        .prepare('update auth_devices set login_proven_at = ? where id = ? and login_proven_at is null')
        .run(this.now(), id)
      if (r.changes === 0) return 0
      return this.endSessions('device_id = ? and id != ?', [id, keepSessionId ?? ''], 'replaced')
    })()
  }

  /** Ends every session of this device but the one given. Returns how many ended. */
  endOtherDeviceSessions(id: string, keepSessionId: string): number {
    return this.endSessions('device_id = ? and id != ?', [id, keepSessionId], 'replaced')
  }

  /** True when another pinned (or once-pinned), unrevoked device uses the same passkey, so revoking this one leaves that passkey valid. */
  sharesPasskey(id: string): boolean {
    const d = this.device(id)
    if (!d?.credentialId) return false
    const { n } = this.db
      .prepare(
        'select count(*) as n from auth_devices where credential_id = ? and (pinned = 1 or ever_pinned = 1) and revoked = 0 and id != ?',
      )
      .get(d.credentialId, id) as { n: number }
    return n > 0
  }

  /**
   * Stamps a device as used right now. Bookkeeping only: a failed write is logged and never thrown, so it cannot undo the
   * sign-in or enrolment it rides on.
   */
  touchDevice(id: string): void {
    try {
      this.db.prepare('update auth_devices set last_used_at = ? where id = ?').run(this.now(), id)
      this.deviceUseSeen.set(id, this.now())
    } catch (e) {
      this.services.log.warn({ err: String(e), device_id: id }, 'could not record device use')
    }
  }

  /**
   * Records that a signed-in device is in use, at most once per DEVICE_USE_INTERVAL_MS per device. Called for every
   * authenticated request, every socket frame that shows real activity and every signed notification action (never for a
   * keepalive, a socket upgrade or the relay's own session checks), so the common case answers from memory without touching the
   * database. The update itself is one conditional statement, so two relay processes (or two requests at once) cannot both
   * write inside the window. A last-used time in the future (the clock went back) is overwritten. Revoked devices are not
   * touched: a revoked phone must not look alive.
   */
  noteDeviceUse(id: string): void {
    const now = this.now()
    const seen = this.deviceUseSeen.get(id)
    if (seen !== undefined && Math.abs(now - seen) < DEVICE_USE_INTERVAL_MS) return
    const failed = this.deviceUseFailed.get(id)
    if (failed !== undefined && Math.abs(now - failed) < DEVICE_USE_RETRY_MS) return
    try {
      this.db
        .prepare(
          `update auth_devices set last_used_at = ?
           where id = ? and revoked = 0
             and (last_used_at is null or last_used_at <= ? or last_used_at > ?)`,
        )
        .run(now, id, now - DEVICE_USE_INTERVAL_MS, now)
      this.deviceUseSeen.set(id, now)
      this.deviceUseFailed.delete(id)
    } catch (e) {
      // A failed bookkeeping write must not fail the request or socket it rides on, and is not remembered as done: it is
      // tried again after DEVICE_USE_RETRY_MS, not on every frame. It is logged, not swallowed.
      this.deviceUseFailed.set(id, now)
      this.services.log.warn({ err: String(e), device_id: id }, 'could not record device use')
    }
  }

  // ---- bridge keys -----------------------------------------------------------------------------------------------

  private envKey(): TrustedKey | null {
    const b64 = this.services.env.BRIDGE_PUBKEY
    if (!b64) return null
    try {
      return { keyId: bridgeKeyId(b64urlDecode(b64)), publicKeyB64: b64 }
    } catch {
      return null
    }
  }

  /**
   * The bridge keys the relay trusts right now. BRIDGE_PUBKEY_FORCE=1: only the env key (recovery). Otherwise the
   * rotated active key plus any previous key inside its 5-minute window; the env key bootstraps while no rotation
   * has happened.
   */
  trustedKeys(): TrustedKey[] {
    const env = this.envKey()
    if (env && this.services.env.BRIDGE_PUBKEY_FORCE) return [env]
    const now = this.now()
    const rows = this.db
      .prepare(
        "select key_id, pubkey, status, valid_until from auth_bridge_keys where status = 'active' or valid_until > ?",
      )
      .all(now) as Array<{ key_id: string; pubkey: string; status: string }>
    const keys = rows.map((r) => ({ keyId: r.key_id, publicKeyB64: r.pubkey }))
    if (env && !rows.some((r) => r.status === 'active')) keys.push(env)
    return keys
  }

  /** The keys a bridge may open a socket with: the active key only (FORCE: the env key), never a previous key in its grace. */
  helloKeys(): TrustedKey[] {
    const env = this.envKey()
    if (env && this.services.env.BRIDGE_PUBKEY_FORCE) return [env]
    const active = this.activeKey()
    return active ? [active] : []
  }

  private activeIdCache: string | null | undefined

  /** Whether `keyId` is the active bridge key. The answer is kept in memory (one check per bridge frame) and dropped by a rotation. */
  isActiveKeyId(keyId: string): boolean {
    if (this.activeIdCache === undefined) this.activeIdCache = this.helloKeys()[0]?.keyId ?? null
    return this.activeIdCache === keyId
  }

  /** The key allowed to rotate: the active row, else the env bootstrap key. */
  activeKey(): TrustedKey | null {
    const r = this.db.prepare("select key_id, pubkey from auth_bridge_keys where status = 'active'").get() as
      | { key_id: string; pubkey: string }
      | undefined
    return r ? { keyId: r.key_id, publicKeyB64: r.pubkey } : this.envKey()
  }

  /** Makes `newPubkeyB64` the active key; the key that signed the request stays valid for 5 more minutes. */
  rotateBridgeKey(currentKey: TrustedKey, newPubkeyB64: string): string {
    const now = this.now()
    const newId = bridgeKeyId(b64urlDecode(newPubkeyB64))
    this.db.transaction(() => {
      this.db
        .prepare("update auth_bridge_keys set status = 'previous', valid_until = ? where status = 'active'")
        .run(now + BRIDGE_PREVIOUS_KEY_MS)
      this.db
        .prepare(
          `insert into auth_bridge_keys (key_id, pubkey, status, created_at, valid_until) values (?, ?, 'previous', ?, ?)
           on conflict(key_id) do update set status = 'previous', valid_until = excluded.valid_until`,
        )
        .run(currentKey.keyId, currentKey.publicKeyB64, now, now + BRIDGE_PREVIOUS_KEY_MS)
      this.db
        .prepare(
          `insert into auth_bridge_keys (key_id, pubkey, status, created_at, valid_until) values (?, ?, 'active', ?, null)
           on conflict(key_id) do update set status = 'active', valid_until = null`,
        )
        .run(newId, newPubkeyB64, now)
    })()
    this.activeIdCache = undefined
    return newId
  }

  /** Whether a Mac is already enrolled: an active key row, or the BRIDGE_PUBKEY seed. */
  hasBridgeKey(): boolean {
    return this.activeKey() !== null
  }

  /**
   * Burns a join code and makes `pubkeyB64` the active bridge key, in one transaction (join-store.ts). The caller has checked the
   * signature. `retire` lets it replace the Mac already enrolled.
   */
  redeemJoin(codeHash: string, pubkeyB64: string, retire?: Retire): JoinOutcome {
    const r = redeemJoinCode(this.db, {
      codeHash,
      pubkeyB64,
      now: this.now(),
      hasBridgeKey: () => this.hasBridgeKey(),
      activeKeyId: () => this.activeKey()?.keyId ?? null,
      retire,
    })
    this.activeIdCache = undefined
    return r
  }

  /**
   * A connected device let a new Mac in (new-mac.ts, which checked who says so): its key becomes the only one, and every pairing the old Mac
   * had begun is cancelled and every Mac app window is removed, all in one transaction. Null when the request is over or another key took
   * the place meanwhile.
   */
  acceptNewMac(a: { id: string; device: { id: string; name: string }; now: number }): {
    keyId: string
    windows: string[]
  } | null {
    const moved = this.db.transaction(() => {
      const active = this.activeKey()
      const keyId = acceptNewMac(this.db, {
        ...a,
        activeKeyId: active?.keyId ?? null,
        activeKey: active?.publicKeyB64 ?? null,
      })
      if (!keyId) return null
      this.cancelPairings()
      const windows = this.db
        .prepare('select id from auth_devices where name = ? and revoked = 0')
        .pluck()
        .all(MAC_APP_NAME) as string[]
      for (const id of windows) this.revokeDevice(id)
      return { keyId, windows }
    })()
    this.activeIdCache = undefined
    return moved
  }

  /** Records a nonce for 10 minutes. False if it was already seen (a replay). */
  useNonce(nonce: string): boolean {
    const r = this.db
      .prepare('insert or ignore into auth_bridge_nonces (nonce, expires_at) values (?, ?)')
      .run(createHash('sha256').update(nonce).digest('hex'), this.now() + BRIDGE_NONCE_TTL_MS)
    return r.changes === 1
  }

  get hasPasskey(): boolean {
    return (this.db.prepare('select count(*) as n from auth_credentials').get() as { n: number }).n > 0
  }
}
