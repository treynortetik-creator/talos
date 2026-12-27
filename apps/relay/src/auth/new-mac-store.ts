// The requests of new Macs that want to take over (migrations/auth/0012_new_mac.sql). No HTTP in here. Every step is one synchronous
// statement or transaction that names the state it starts from, so a second answer, an old request or two at once can never both count.
import {
  b64urlDecode,
  b64urlEncode,
  bridgeKeyId,
  CLOSE_MOVED,
  closeMoved,
  NEW_MAC_TTL_MS,
  type NewMacState,
  randomBytes,
} from '@talos-app/protocol'
import type Database from 'better-sqlite3'

const HOUR = 3600_000
/** Requests the owner signed in for, per hour. */
export const NEW_MAC_ASKS_PER_HOUR = 3
/** Unseen requests kept at once: past this the oldest goes, so strangers cannot fill the table. */
const MAX_UNSEEN = 200
const KEEP_MS = 30 * 24 * HOUR
/** The name the Mac app's own window pairs under (apps/web passkeys.ts deviceName). An agent on that Mac can see and click there. */
export const MAC_APP_NAME = 'Mac app'

export type NewMacRow = {
  id: string
  pubkey: string
  name: string
  nonce: string
  old_key_id: string
  state: 'new' | 'asking' | 'yes' | 'no'
  no_device: number
  created_at: number
  asked_at: number | null
  expires_at: number
  answered_at: number | null
  answered_by: string | null
  answered_by_name: string | null
}

export function startNewMac(
  db: Database.Database,
  a: { pubkey: string; name: string; oldKeyId: string; now: number },
): NewMacRow {
  return db.transaction(() => {
    db.prepare("delete from auth_new_macs where (state = 'new' and expires_at <= ?) or created_at <= ?").run(
      a.now,
      a.now - KEEP_MS,
    )
    db.prepare(
      "delete from auth_new_macs where id in (select id from auth_new_macs where state = 'new' order by created_at desc, rowid desc limit -1 offset ?)",
    ).run(MAX_UNSEEN - 1)
    const id = b64urlEncode(randomBytes(16))
    db.prepare(
      `insert into auth_new_macs (id, pubkey, name, nonce, old_key_id, state, created_at, expires_at)
       values (?, ?, ?, ?, ?, 'new', ?, ?)`,
    ).run(id, a.pubkey, a.name, b64urlEncode(randomBytes(16)), a.oldKeyId, a.now, a.now + NEW_MAC_TTL_MS)
    return newMac(db, id, a.pubkey) as NewMacRow
  })()
}

/** The request with this id, and only for the key it was made with. */
export function newMac(db: Database.Database, id: string, pubkey: string): NewMacRow | null {
  return (
    (db.prepare('select * from auth_new_macs where id = ? and pubkey = ?').get(id, pubkey) as NewMacRow | undefined) ??
    null
  )
}

export const stateOf = (r: NewMacRow, now: number): NewMacState =>
  (r.state === 'new' || r.state === 'asking') && now >= r.expires_at ? 'expired' : r.state

/** The one request that waits for an answer now. */
export function askingNewMac(db: Database.Database, now: number): NewMacRow | null {
  return (
    (db.prepare("select * from auth_new_macs where state = 'asking' and expires_at > ?").get(now) as
      | NewMacRow
      | undefined) ?? null
  )
}

export function lastMove(db: Database.Database): NewMacRow | null {
  return (
    (db.prepare("select * from auth_new_macs where state = 'yes' order by answered_at desc limit 1").get() as
      | NewMacRow
      | undefined) ?? null
  )
}

/** When what the devices see here last changed, for `presence.new_mac`; null when no request was ever shown. */
export function newMacStamp(db: Database.Database): number | null {
  return db
    .prepare('select max(coalesce(answered_at, asked_at)) from auth_new_macs where asked_at is not null')
    .pluck()
    .get() as number | null
}

/** A paired device that is signed in now and can answer: the Mac app's own window can not. */
function deviceLeft(db: Database.Database, now: number, idleMs: number): boolean {
  return (
    db
      .prepare(
        `select 1 from auth_devices d join auth_sessions s on s.device_id = d.id
         where d.pinned = 1 and d.revoked = 0 and d.name != ? and s.expires_at > ? and s.last_seen_at >= ? limit 1`,
      )
      .get(MAC_APP_NAME, now, now - idleMs) !== undefined
  )
}

export type ShowOutcome = 'ok' | 'gone' | 'other_asking' | 'too_many' | 'no_device'

/** The owner signed in with a passkey on the new Mac: the connected devices may see the request from now on. */
export function showNewMac(
  db: Database.Database,
  a: { id: string; pubkey: string; activeKeyId: string | null; now: number; idleMs: number },
): ShowOutcome {
  return db.transaction((): ShowOutcome => {
    const r = newMac(db, a.id, a.pubkey)
    if (!r || stateOf(r, a.now) !== 'new' || r.old_key_id !== a.activeKeyId) return 'gone'
    // the same Mac starting again (Talos was closed there): its new request takes the place of its old one
    db.prepare("update auth_new_macs set expires_at = ? where state = 'asking' and pubkey = ?").run(a.now, a.pubkey)
    if (askingNewMac(db, a.now)) return 'other_asking'
    const n = db
      .prepare('select count(*) from auth_new_macs where asked_at > ?')
      .pluck()
      .get(a.now - HOUR) as number
    if (n >= NEW_MAC_ASKS_PER_HOUR) return 'too_many'
    if (!deviceLeft(db, a.now, a.idleMs)) {
      db.prepare('update auth_new_macs set no_device = 1 where id = ?').run(a.id)
      return 'no_device'
    }
    db.prepare("update auth_new_macs set state = 'asking', asked_at = ? where id = ?").run(a.now, a.id)
    return 'ok'
  })()
}

type Answer = { id: string; device: { id: string; name: string }; now: number }

const answered = (db: Database.Database, a: Answer, state: 'yes' | 'no'): boolean =>
  db
    .prepare(
      `update auth_new_macs set state = ?, answered_at = ?, answered_by = ?, answered_by_name = ?
       where id = ? and state = 'asking' and expires_at > ?`,
    )
    .run(state, a.now, a.device.id, a.device.name, a.id, a.now).changes === 1

export const refuseNewMac = (db: Database.Database, a: Answer): boolean => answered(db, a, 'no')

/**
 * The yes: in one transaction the request is spent, every key the relay trusted goes and the new Mac's key is the only one. Null when the
 * request is over, was answered, or another key became the Mac's meanwhile: then nothing changes.
 */
export function acceptNewMac(
  db: Database.Database,
  a: Answer & { activeKeyId: string | null; activeKey?: string | null },
): string | null {
  return db.transaction(() => {
    const r = askingNewMac(db, a.now)
    if (!r || r.id !== a.id || r.old_key_id !== a.activeKeyId || !answered(db, a, 'yes')) return null
    const keyId = bridgeKeyId(b64urlDecode(r.pubkey))
    const gone = new Map<string, string | null>([[r.old_key_id, a.activeKey ?? null]])
    for (const k of db.prepare('select key_id, pubkey from auth_bridge_keys').all() as MovedKey[])
      gone.set(k.key_id, k.pubkey)
    for (const [k, pubkey] of gone)
      db.prepare('insert or replace into auth_moved_keys (key_id, moved_at, pubkey) values (?, ?, ?)').run(
        k,
        a.now,
        pubkey,
      )
    db.prepare('delete from auth_moved_keys where key_id = ?').run(keyId)
    db.prepare('delete from auth_bridge_keys').run()
    db.prepare(
      "insert into auth_bridge_keys (key_id, pubkey, status, created_at, valid_until) values (?, ?, 'active', ?, null)",
    ).run(keyId, r.pubkey, a.now)
    return keyId
  })()
}

type MovedKey = { key_id: string; pubkey: string | null }
/** The key with this id when a move ended it. `pubkey` is null for one from before it was kept. */
export const movedKey = (db: Database.Database, keyId: string): MovedKey | null =>
  (db.prepare('select key_id, pubkey from auth_moved_keys where key_id = ?').get(keyId) as MovedKey | undefined) ?? null

/** Where the agent is now, as the old Mac is told it (its close reason). */
export function movedReason(db: Database.Database): string {
  const m = lastMove(db)
  return m ? closeMoved({ at: m.answered_at as number, name: m.name }) : CLOSE_MOVED
}
