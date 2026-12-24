// The phones that follow agents on the Lock Screen (core_follow_activity). Free functions over the database, so the store itself
// stays under its size limit. The two Live Activity tokens are sealed with the data key, bound to the phone and to which token it is.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { type ApnsEnvT, FOLLOW_TICKET_MAX_CHANGES, type FollowBoxPostT } from '@talos-app/protocol'
import type Database from 'better-sqlite3'
import type { Clock, CryptoService } from '../services.ts'
import { openJson, sealJson } from './crypto.ts'

export type FollowDevice = {
  deviceId: string
  env: ApnsEnvT
  /** The pairing's mark, or null (an older app). Put in the box's fixed attributes at the start push. */
  mark: string | null
  startToken: string | null
  activityToken: string | null
  startedAt: number | null
  lastKey: string | null
  lastSentAt: number | null
  /** "<ref>|<state>" of the rows last shown, and of those on show when the owner swiped the box away (null: none). */
  shown: string[] | null
  swiped: string[] | null
}

type Ctx = { db: Database.Database; crypto: CryptoService; clock: Clock }
const list = (v: string | null): string[] | null => {
  try {
    const x = v ? JSON.parse(v) : null
    return Array.isArray(x) && x.every((i) => typeof i === 'string') ? x : null
  } catch {
    return null
  }
}
const aad = (deviceId: string, which: 'start' | 'act') => `core_follow_activity:${deviceId}:${which}`

/**
 * Keeps what the phone sent. A token that is absent leaves the stored one alone, a new `activity_token` or `start_token` replaces its
 * own, and a new start token with the same env keeps the running box's token. `endedToken` forgets the box's token, only if it is the one held (the owner swiped
 * it away). A change of env drops both old tokens: they belong to the other Apple host.
 */
export function putFollowTokens(
  c: Ctx,
  r: {
    deviceId: string
    env: ApnsEnvT
    mark?: string
    startToken?: string
    activityToken?: string
    endedToken?: string
  },
): void {
  const now = c.clock.now()
  c.db.transaction(() => {
    const old = c.db.prepare('select env from core_follow_activity where device_id = ?').get(r.deviceId) as
      | { env: string }
      | undefined
    if (old && old.env !== r.env) c.db.prepare('delete from core_follow_activity where device_id = ?').run(r.deviceId)
    c.db
      .prepare('insert or ignore into core_follow_activity (device_id, env, updated_at) values (?, ?, ?)')
      .run(r.deviceId, r.env, now)
    // the start token is the phone saying which pairing this is: it sets the mark. A box token that names another mark is not
    // this pairing's box, and is dropped.
    if (r.startToken && r.mark)
      c.db.prepare('update core_follow_activity set mark = ? where device_id = ?').run(r.mark, r.deviceId)
    else if (r.mark)
      c.db
        .prepare('update core_follow_activity set mark = ? where device_id = ? and mark is null')
        .run(r.mark, r.deviceId)
    const held = (
      c.db.prepare('select mark from core_follow_activity where device_id = ?').get(r.deviceId) as {
        mark: string | null
      }
    ).mark
    const foreign = r.mark !== undefined && held !== null && held !== r.mark
    if (r.startToken)
      c.db
        .prepare('update core_follow_activity set start_sealed = ?, updated_at = ? where device_id = ?')
        .run(sealJson(c.crypto, { token: r.startToken }, aad(r.deviceId, 'start')), now, r.deviceId)
    if (r.activityToken && !foreign)
      // a new box: whatever was last shown is not what it shows, so the next look pushes it
      c.db
        .prepare(
          'update core_follow_activity set act_sealed = ?, last_key = null, last_sent_at = null, updated_at = ? where device_id = ?',
        )
        .run(sealJson(c.crypto, { token: r.activityToken }, aad(r.deviceId, 'act')), now, r.deviceId)
    if (r.endedToken && !foreign) {
      // only the box this phone says ended: a token that is not the one held (an older box a newer one replaced) clears nothing
      const row = c.db.prepare('select act_sealed from core_follow_activity where device_id = ?').get(r.deviceId) as
        | { act_sealed: Buffer | null }
        | undefined
      let held: string | null = null
      try {
        held = row?.act_sealed
          ? openJson<{ token: string }>(c.crypto, row.act_sealed, aad(r.deviceId, 'act')).token
          : null
      } catch {
        held = null
      }
      // swiped = what was on show: nothing new starts until a row that is not in it waits or begins to work
      if (held !== null && held === r.endedToken)
        c.db
          .prepare(
            'update core_follow_activity set act_sealed = null, last_key = null, last_sent_at = null, started_at = null, swiped = shown, ticket_hash = null, updated_at = ? where device_id = ?',
          )
          .run(now, r.deviceId)
    }
  })()
}

export function deleteFollowDevice(c: Pick<Ctx, 'db'>, deviceId: string): void {
  c.db.prepare('delete from core_follow_activity where device_id = ?').run(deviceId)
}

const endAad = (id: string) => `core_follow_ending:${id}`
/** How long an end is kept and tried for once the box's token is known: Apple holds an end that long for a phone that is offline. */
export const FOLLOW_ENDING_KEEP_MS = 12 * 3_600_000

/** Is this phone still one the Mac trusts, with a row of its own? (Right before a start, and after it.) */
export function followDeviceLive(c: Pick<Ctx, 'db'>, deviceId: string): boolean {
  return Boolean(
    c.db
      .prepare(
        'select 1 from core_follow_activity f join auth_devices d on d.id = f.device_id where f.device_id = ? and d.pinned = 1 and d.revoked = 0',
      )
      .get(deviceId),
  )
}

/**
 * A phone is gone (removed, signed out, switched off): its rows are deleted and what could end its box moves to `core_follow_ending`, in ONE
 * transaction, so there is no moment with neither: the token of a box that is showing (kept 12 hours), and, apart, the live ticket of a start that
 * may not have reported its token yet (kept to the ticket's own end: Apple holds a start for an hour, and a phone may be offline for hours more;
 * the ticket lives 12 hours, so that is the longest a late token can still come). No pin or revoke check: this is for exactly those phones.
 * `which`: one phone, every phone, or `'gone'` = those whose device is revoked or no longer known (a revoke that ran some other way).
 */
export function takeFollowBoxes(c: Ctx, which: string | 'all' | 'gone' = 'all'): number {
  return c.db.transaction(() => {
    const base =
      'select f.device_id, f.env, f.mark, f.act_sealed, f.ticket_hash, f.ticket_exp from core_follow_activity f left join auth_devices d on d.id = f.device_id'
    const rows = (
      which === 'all'
        ? c.db.prepare(base).all()
        : which === 'gone'
          ? c.db.prepare(`${base} where d.id is null or d.revoked = 1`).all()
          : c.db.prepare(`${base} where f.device_id = ?`).all(which)
    ) as Array<{
      device_id: string
      env: string
      mark: string | null
      act_sealed: Buffer | null
      ticket_hash: string | null
      ticket_exp: number | null
    }>
    const now = c.clock.now()
    let kept = 0
    for (const r of rows) {
      if (r.act_sealed) {
        try {
          const token = openJson<{ token: string }>(c.crypto, r.act_sealed, aad(r.device_id, 'act')).token
          const id = randomBytes(12).toString('hex')
          c.db
            .prepare(
              'insert into core_follow_ending (id, env, act_sealed, created_at, expires_at) values (?, ?, ?, ?, ?)',
            )
            .run(id, r.env, sealJson(c.crypto, { token }, endAad(id)), now, now + FOLLOW_ENDING_KEEP_MS)
          kept++
        } catch {
          /* a token that cannot be opened cannot be ended; the row still goes */
        }
      }
      if (r.ticket_hash && r.mark && r.ticket_exp !== null && r.ticket_exp > now)
        c.db
          .prepare(
            'insert into core_follow_ending (id, env, mark, ticket_hash, created_at, expires_at) values (?, ?, ?, ?, ?, ?)',
          )
          .run(randomBytes(12).toString('hex'), r.env, r.mark, r.ticket_hash, now, r.ticket_exp)
      c.db.prepare('delete from core_follow_activity where device_id = ?').run(r.device_id)
    }
    return kept
  })()
}

/** A start came back for a phone that was removed meanwhile: its ticket (hash only) waits on the ending list for the box's late token. */
export function keepEndingTicket(c: Ctx, r: { env: ApnsEnvT; mark: string; ticket: string; expMs: number }): void {
  const hash = sha256(r.ticket)
  if (c.db.prepare('select 1 from core_follow_ending where ticket_hash = ?').get(hash)) return
  c.db
    .prepare(
      'insert into core_follow_ending (id, env, mark, ticket_hash, created_at, expires_at) values (?, ?, ?, ?, ?, ?)',
    )
    .run(randomBytes(12).toString('hex'), r.env, r.mark, hash, c.clock.now(), r.expMs)
}

/** Boxes still to end (the rows that hold a token). What has run out is forgotten first. */
export function listFollowEnding(c: Ctx): Array<{ id: string; env: ApnsEnvT; token: string }> {
  c.db.prepare('delete from core_follow_ending where expires_at <= ?').run(c.clock.now())
  const rows = c.db
    .prepare('select id, env, act_sealed from core_follow_ending where act_sealed is not null order by created_at')
    .all() as Array<{ id: string; env: ApnsEnvT; act_sealed: Buffer }>
  const out: Array<{ id: string; env: ApnsEnvT; token: string }> = []
  for (const r of rows) {
    try {
      out.push({ id: r.id, env: r.env, token: openJson<{ token: string }>(c.crypto, r.act_sealed, endAad(r.id)).token })
    } catch {
      c.db.prepare('delete from core_follow_ending where id = ?').run(r.id)
    }
  }
  return out
}

export function doneFollowEnding(c: Pick<Ctx, 'db'>, id: string): void {
  c.db.prepare('delete from core_follow_ending where id = ?').run(id)
}

/**
 * The late token of a box whose phone was removed before it reported: the ticket on the ending list takes it, for ONE purpose: the box is ended.
 * The token is sealed onto the row and the ticket is spent (the same ticket again is refused). Nothing else is reachable from here: no phone row,
 * no names, no start. An "ended" note means the box is already over, and the row goes. The same checks as a live ticket.
 */
export function acceptEndingToken(c: Ctx, r: FollowBoxPostT): { ok: boolean; kick: boolean } {
  const refused = { ok: false, kick: false }
  const hash = sha256(r.ticket)
  const row = c.db
    .prepare(
      'select id, env, mark, ticket_hash, expires_at from core_follow_ending where ticket_hash = ? and act_sealed is null',
    )
    .get(hash) as { id: string; env: string; mark: string | null; ticket_hash: string; expires_at: number } | undefined
  if (!row) return refused
  const a = Buffer.from(row.ticket_hash)
  const b = Buffer.from(hash)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return refused
  const now = c.clock.now()
  if (row.expires_at <= now || row.mark === null || row.mark !== r.mark || row.env !== r.env) return refused
  if (r.ended_token !== undefined) {
    c.db.prepare('delete from core_follow_ending where id = ?').run(row.id)
    return { ok: true, kick: false }
  }
  c.db
    .prepare('update core_follow_ending set act_sealed = ?, ticket_hash = null, expires_at = ? where id = ?')
    .run(sealJson(c.crypto, { token: r.activity_token as string }, endAad(row.id)), now + FOLLOW_ENDING_KEEP_MS, row.id)
  return { ok: true, kick: true }
}

/** Phones the Mac still trusts. A row that no longer opens is skipped and reported, so one bad row hides no other phone. */
export function listFollowDevices(c: Ctx, onUnreadable?: (deviceId: string) => void): FollowDevice[] {
  const rows = c.db
    .prepare(
      `select f.device_id, f.env, f.mark, f.start_sealed, f.act_sealed, f.started_at, f.last_key, f.last_sent_at, f.shown, f.swiped
       from core_follow_activity f join auth_devices d on d.id = f.device_id and d.pinned = 1 and d.revoked = 0
       order by f.updated_at`,
    )
    .all() as Array<{
    device_id: string
    env: ApnsEnvT
    mark: string | null
    start_sealed: Buffer | null
    act_sealed: Buffer | null
    started_at: number | null
    last_key: string | null
    last_sent_at: number | null
    shown: string | null
    swiped: string | null
  }>
  const out: FollowDevice[] = []
  for (const r of rows) {
    try {
      out.push({
        deviceId: r.device_id,
        env: r.env,
        mark: r.mark,
        startToken: r.start_sealed
          ? openJson<{ token: string }>(c.crypto, r.start_sealed, aad(r.device_id, 'start')).token
          : null,
        activityToken: r.act_sealed
          ? openJson<{ token: string }>(c.crypto, r.act_sealed, aad(r.device_id, 'act')).token
          : null,
        startedAt: r.started_at,
        lastKey: r.last_key,
        lastSentAt: r.last_sent_at,
        shown: list(r.shown),
        swiped: list(r.swiped),
      })
    } catch {
      onUnreadable?.(r.device_id)
    }
  }
  return out
}

/**
 * After an accepted push. `shown` is what it showed (null: nothing). `started` stamps a start and marks those rows as answered (`swiped`: no second start for them); `clearActivity`
 * drops the box's token (an end, or Apple's 410) and forgets any swipe too. `attempted`: a start that Apple did not take still counts as
 * a try, so the next one waits its 10 minutes.
 */
export function markFollowSent(
  c: Ctx,
  deviceId: string,
  s: { key: string | null; shown?: string[] | null; started?: boolean; clearActivity?: boolean },
): void {
  const now = c.clock.now()
  const shownJson = s.shown && s.shown.length > 0 ? JSON.stringify(s.shown) : null
  c.db
    .prepare(
      `update core_follow_activity set last_key = ?, last_sent_at = ?, shown = ?,
         started_at = case when ? = 1 then ? when ? = 1 then null else started_at end,
         swiped = case when ? = 1 then ? when ? = 1 then null else swiped end,
         act_sealed = case when ? = 1 then null else act_sealed end,
         ticket_hash = case when ? = 1 then null else ticket_hash end
       where device_id = ?`,
    )
    .run(
      s.key,
      now,
      shownJson,
      s.started ? 1 : 0,
      now,
      s.clearActivity ? 1 : 0,
      // a start is itself marked as answered for these rows: its box may never report its token (the page is asleep on a locked phone),
      // and that is no reason to start another for the same wait or the same work. Only something new does (a row not in it).
      s.started ? 1 : 0,
      shownJson,
      s.clearActivity ? 1 : 0,
      s.clearActivity ? 1 : 0,
      s.clearActivity ? 1 : 0,
      deviceId,
    )
}

/** A start that went wrong: the next try is a START_AGAIN_MS away, not the next minute. `dropToken`: Apple calls the token dead. */
export function noteFollowStartFailed(c: Ctx, deviceId: string, dropToken: boolean): void {
  c.db
    .prepare(
      `update core_follow_activity set started_at = ?, start_sealed = case when ? = 1 then null else start_sealed end where device_id = ?`,
    )
    .run(c.clock.now(), dropToken ? 1 : 0, deviceId)
}

/** What a swipe still silences: the rows that are still in the state they were in. The rest is new again. */
export function setFollowSwiped(c: Ctx, deviceId: string, swiped: string[]): void {
  c.db
    .prepare('update core_follow_activity set swiped = ? where device_id = ?')
    .run(swiped.length > 0 ? JSON.stringify(swiped) : null, deviceId)
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * Keeps the ticket's hash (never the ticket) for the start that is about to be pushed. Called BEFORE the push goes to Apple: the phone can be
 * faster than Apple's answer, and after a timeout the box may exist anyway. It replaces any earlier ticket (a new start voids the old one).
 */
export function storeFollowTicket(c: Ctx, deviceId: string, ticket: string, expMs: number): void {
  c.db
    .prepare('update core_follow_activity set ticket_hash = ?, ticket_exp = ?, ticket_changes = 0 where device_id = ?')
    .run(sha256(ticket), expMs, deviceId)
}

/**
 * The app's own hand-over of the box's token. Finds the phone by the ticket's hash (the request names none), and only for a phone the Mac still
 * trusts. It can set or clear THIS box's token and nothing else: never the start token, the mark, the env or a new row. Any wrong, expired,
 * voided or used-up ticket, a wrong mark or env, and a sixth token change are the same `refused`. Ending the box is not counted. `kick`: the
 * relay should look again (a new box token wants the current rows). Never logs, and never returns, a ticket or a token.
 */
export function acceptBoxToken(c: Ctx, r: FollowBoxPostT): { ok: boolean; kick: boolean } {
  const refused = { ok: false, kick: false }
  const hash = sha256(r.ticket)
  const row = c.db
    .prepare(
      `select f.device_id, f.env, f.mark, f.ticket_hash, f.ticket_exp, f.ticket_changes, f.act_sealed
       from core_follow_activity f join auth_devices d on d.id = f.device_id and d.pinned = 1 and d.revoked = 0
       where f.ticket_hash = ?`,
    )
    .get(hash) as
    | {
        device_id: string
        env: string
        mark: string | null
        ticket_hash: string
        ticket_exp: number | null
        ticket_changes: number
        act_sealed: Buffer | null
      }
    | undefined
  if (!row) return refused
  const a = Buffer.from(row.ticket_hash)
  const b = Buffer.from(hash)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return refused
  if (row.ticket_exp === null || row.ticket_exp <= c.clock.now()) return refused
  if (row.mark === null || row.mark !== r.mark || row.env !== r.env) return refused
  let held: string | null = null
  try {
    held = row.act_sealed
      ? openJson<{ token: string }>(c.crypto, row.act_sealed, aad(row.device_id, 'act')).token
      : null
  } catch {
    held = null
  }
  const now = c.clock.now()
  if (r.ended_token !== undefined) {
    // clears only the token now held, and the box is over: the ticket dies with it
    if (held === null) {
      // "ended" before any token reached the relay: the box is over all the same, so the ticket dies and a late token cannot revive it
      c.db
        .prepare(
          'update core_follow_activity set swiped = shown, ticket_hash = null, updated_at = ? where device_id = ?',
        )
        .run(now, row.device_id)
    } else if (held === r.ended_token)
      c.db
        .prepare(
          'update core_follow_activity set act_sealed = null, last_key = null, last_sent_at = null, started_at = null, swiped = shown, ticket_hash = null, updated_at = ? where device_id = ?',
        )
        .run(now, row.device_id)
    return { ok: true, kick: false }
  }
  const token = r.activity_token as string
  if (held === token) return { ok: true, kick: false }
  if (row.ticket_changes >= FOLLOW_TICKET_MAX_CHANGES) return refused
  c.db
    .prepare(
      'update core_follow_activity set act_sealed = ?, last_key = null, last_sent_at = null, ticket_changes = ticket_changes + 1, updated_at = ? where device_id = ?',
    )
    .run(sealJson(c.crypto, { token }, aad(row.device_id, 'act')), now, row.device_id)
  return { ok: true, kick: true }
}

/**
 * Apple says the box is gone (410) on an update: the owner swiped it away, or iOS ended it, and its "ended" note has not got through (or came
 * before the token). The rows last shown stay answered (`swiped`), so the same wait or work does not bring the box back; the box's token and
 * its ticket go. A normal end by the relay is `markFollowSent` with `clearActivity` and clears the swipe, as before.
 */
export function noteFollowBoxGone(c: Ctx, deviceId: string): void {
  c.db
    .prepare(
      'update core_follow_activity set act_sealed = null, last_key = null, last_sent_at = null, started_at = null, swiped = shown, ticket_hash = null, updated_at = ? where device_id = ?',
    )
    .run(c.clock.now(), deviceId)
}
