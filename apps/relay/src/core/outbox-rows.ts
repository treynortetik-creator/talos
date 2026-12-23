// The bridge outbox's resend queries, as plain functions over the core database (the Store's methods call them). A row whose
// stored frame does not open (it fails authentication) is quarantined, not deleted: `quarantined_at` (migration 0024) is
// set, every query here skips it from then on, and it is logged once with its frame id and the error's class, never its
// body or key material. The rows around it still go out, so one bad row cannot stop the resend loop.
import type Database from 'better-sqlite3'
import type { Logger } from '../services.ts'
import type { OutboxRow, StoredFrame } from './store.ts'

type Open = (row: { frame_id: string; body: Buffer }) => StoredFrame
type Joined = OutboxRow & { body: Buffer; fid: string }
export type OpenedOutboxRow = OutboxRow & { frame: StoredFrame }

function openRows(db: Database.Database, rows: Joined[], open: Open, now: number, log?: Pick<Logger, 'error'>) {
  const out: OpenedOutboxRow[] = []
  for (const r of rows) {
    try {
      out.push({ ...r, frame: open({ frame_id: r.fid, body: r.body }) })
    } catch (e) {
      db.prepare('update core_outbox set quarantined_at = ? where frame_id = ? and quarantined_at is null').run(
        now,
        r.frame_id,
      )
      log?.error(
        { frame: r.frame_id, err: e instanceof Error ? e.name : 'error' },
        'outbox frame unreadable; quarantined',
      )
    }
  }
  return out
}

/** Frames to (re)send on a bridge hello: everything not consumed, in seq order. */
export function outboxAllRows(db: Database.Database, now: number, open: Open, log?: Pick<Logger, 'error'>) {
  const rows = db
    .prepare(
      `select o.*, e.body, e.frame_id fid from core_outbox o join core_events e on e.seq = o.seq
       where o.expires_at > ? and o.quarantined_at is null order by o.seq`,
    )
    .all(now) as Joined[]
  return openRows(db, rows, open, now, log)
}

/** Frames whose retry time has come: not yet delivered, or a bug report the Mac took but has not filed (held-problems.ts). */
export function outboxDueRows(db: Database.Database, now: number, open: Open, log?: Pick<Logger, 'error'>) {
  const rows = db
    .prepare(
      `select o.*, e.body, e.frame_id fid from core_outbox o join core_events e on e.seq = o.seq
       where (o.delivered = 0 or o.type = 'problem.item') and o.next_try_at <= ? and o.expires_at > ?
         and o.quarantined_at is null order by o.seq`,
    )
    .all(now, now) as Joined[]
  return openRows(db, rows, open, now, log)
}

/** Frames still waiting to go (not bug reports, not quarantined): the resend loop ticks fast while there are any. */
export function outboxDepthOf(db: Database.Database, now: number): number {
  return (
    db
      .prepare(
        "select count(*) n from core_outbox where expires_at > ? and type != 'problem.item' and quarantined_at is null",
      )
      .get(now) as { n: number }
  ).n
}

/**
 * What the dead-Mac report can still say about an owner frame whose stored body no longer opens: a message or voice note's
 * id is on its dedup key (`cm:<id>`, written when it was accepted), enough to mark it not delivered. Other frames: undefined.
 */
export function unreadableOwner(db: Database.Database, r: { type: string; seq: number }): StoredFrame | undefined {
  if (r.type !== 'message' && r.type !== 'voice_note') return undefined
  const k = db.prepare("select key from core_dedup where seq = ? and key glob 'cm:*'").get(r.seq) as
    | { key: string }
    | undefined
  return k ? ({ client_msg_id: k.key.slice(3) } as unknown as StoredFrame) : undefined
}

/** The Store's `oldestUndeliveredOwner`: created-at (ms) of the oldest owner frame still waiting, or null. */
export function oldestUndelivered(
  db: Database.Database,
  ownerSql: string,
  now: number,
  withTaken: boolean,
  open: Open,
  skip?: (type: string, body: StoredFrame) => boolean,
  readableOnly = false,
): number | null {
  const rows = db
    .prepare(
      `select o.created_at, o.type, o.frame_id, e.body from core_outbox o join core_events e on e.seq = o.seq
       where (o.delivered = 0 or ?) and ${ownerSql} and o.expires_at > ? and o.quarantined_at is null
       order by o.created_at`,
    )
    .all(withTaken ? 1 : 0, now) as Array<{
    created_at: number
    type: string
    frame_id: string
    body: Buffer
  }>
  for (const r of rows) {
    // `skip` names a frame that is not really waiting. A row that no longer opens still counts, unless `readableOnly` (quarantined ones are not read).
    try {
      if (skip?.(r.type, open({ frame_id: r.frame_id, body: r.body }))) continue
    } catch {
      if (readableOnly) continue
    }
    return r.created_at
  }
  return null
}
