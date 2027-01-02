// Option C tables in history.sqlite (docs/OPTION-C.md). The live bridge (the hub) and every worker-mode process share
// the file, so the exactly-once rules live in SQL: a message is claimed by whoever inserts its `inbound_claims` row
// first, the worker (`read_inbound`) or main (the hub's deadline). Nothing here is ever copied to the relay.
import type { Database } from 'bun:sqlite'
import { VOICE_FOLLOW_UP_FAILED_TEXT } from '@talos-app/protocol'
import type { Notification } from '../notify.ts'
import { addColumnIfMissing } from '../sqlite-add-column.ts'
import { leadAnsweredSince } from './handoff.ts'
import { INBOUND_CLAIMS_SCHEMA } from './inbound-claims-schema.ts'
import { type FileUse, namedFiles } from './inbox.ts'

// Tables the Telegram mirror used; databases written before its removal still hold them.
const MIGRATIONS = `
DROP TABLE IF EXISTS mirror_pending;
DROP TABLE IF EXISTS mirror_sent;
`

const SCHEMA = `
CREATE TABLE IF NOT EXISTS worker_routes (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  notification_json TEXT NOT NULL,
  woke_at INTEGER NOT NULL,
  first_woke_at INTEGER,
  deadline_at INTEGER NOT NULL,
  cold INTEGER NOT NULL DEFAULT 0,
  held_files INTEGER NOT NULL DEFAULT 0,
  switch_held INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS worker_routes_thread ON worker_routes(thread_id, woke_at);
CREATE TABLE IF NOT EXISTS route_offers (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  card_id TEXT,
  reason TEXT NOT NULL,
  offered_at INTEGER NOT NULL,
  taken_at INTEGER,
  kept_at INTEGER
);
CREATE INDEX IF NOT EXISTS route_offers_thread ON route_offers(thread_id, offered_at);
CREATE TABLE IF NOT EXISTS offer_rewake (
  thread_id TEXT NOT NULL,
  episode TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, episode)
);
${INBOUND_CLAIMS_SCHEMA}
CREATE TABLE IF NOT EXISTS claim_settled (
  message_id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  retired TEXT
);
CREATE TABLE IF NOT EXISTS main_handover (
  message_id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  told_at INTEGER
);
CREATE TABLE IF NOT EXISTS route_rewake (
  message_id TEXT PRIMARY KEY,
  seen_live_at INTEGER,
  rewoken_at INTEGER
);
CREATE TABLE IF NOT EXISTS wake_told (
  message_id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS card_raisers (
  card_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  confirmed_at INTEGER
);
`

/** `main`, or `worker:<thread_id>`. */
export type Claimer = 'main' | `worker:${string}`

/** Why a message nobody read was claimed as its session's own (`supersede`): a copy was sent again, the owner dropped it, or it waited too long. */
export type Retired = 'resent' | 'dropped' | 'too_old'

/** A message a worker took with `read_inbound` and nobody has yet seen answered, or reported unanswered. */
/** `thread_id` is the session that claimed it (the route); `message_thread` is where the message was sent (a sub-thread, for a parent's lead). */
export type OpenClaim = { message_id: string; thread_id: string; message_thread: string; at: number; kind: string }

export type RouteRow = {
  message_id: string
  thread_id: string
  notification: Notification
  woke_at: number
  deadline_at: number
  cold: boolean
  /** The message's files could not be copied into the thread's inbox: `read_inbound` skips the row until they are (router/thread-offers.ts). */
  held_files?: boolean
  /** The message's deadline passed in a switch hold and the new session's time has not begun (router/switch-hold.ts): kept for a restart. */
  switch_held?: boolean
}

/**
 * A message the thread's session did not take, parked for the owner to decide (docs/OPTION-C.md "Why a message waits"). One row per
 * parked message; the route row stays unclaimed beside it. `taken_at`: the owner chose Have Main take it (set before anything is done, so a
 * stop at any step is finished by the next start). `kept_at`: the owner chose Keep waiting (or the card ran out): no new card for it,
 * unless its reason is one where waiting can never work (switched off, files).
 */
export type OfferRow = {
  message_id: string
  thread_id: string
  card_id: string | null
  reason: string
  offered_at: number
  taken_at: number | null
  kept_at: number | null
}

/** A finished route is pruned this long after it was finished (`prune`); an unfinished one is kept, however old. */
const ROUTE_RETENTION_MS = 7 * 24 * 3600_000

/** The owner's tap on a card is not given to a thread session once it is this old: what was approved may no longer be what he wants. */
export const CARD_TAP_LIMIT_MS = 24 * 60 * 60 * 1000

const WAITING_ROUTES = `FROM worker_routes r LEFT JOIN inbound_claims c ON c.message_id = r.message_id
  WHERE c.message_id IS NULL AND r.message_id NOT IN (SELECT message_id FROM route_offers)`

/** Each route (`r`) with its claim (`c`) and its settled mark (`s`), for the two conditions below. */
const ROUTES_WITH_STATE = `worker_routes r LEFT JOIN inbound_claims c ON c.message_id = r.message_id
  LEFT JOIN claim_settled s ON s.message_id = r.message_id`

/** The notification is one `toRoute` and its readers can use: an object with text and a meta object. */
const READABLE = `COALESCE(CASE WHEN json_valid(r.notification_json) THEN json_type(r.notification_json, '$.content') = 'text'
  AND json_type(r.notification_json, '$.meta') = 'object' END, 0)`

/**
 * The route is the owner's own message: not a run, a fleet job, a wake, a card tap or a hand-off task, which have their own time window and
 * must not reach Main long after it (router/handover-retry.ts). A notification that cannot be read counts as the owner's.
 */
const OWNERS_WORDS = `COALESCE(CASE WHEN json_valid(r.notification_json) THEN json_extract(r.notification_json, '$.meta.kind') END, '')
  NOT IN ('schedule_run', 'fleet', 'wake', 'card_action', 'handoff')`

/**
 * Something is still to happen with the message, and it needs the route: nobody claimed it (it waits for its deadline, the owner or its
 * session); a session read it and has neither answered nor been reported (`openClaims`); or main claimed it and the hand-over of the owner's message did not end
 * (its row, or a take whose row could not be written, thread-offers.ts finishLostTakes). Never null.
 */
const UNFINISHED = `(c.message_id IS NULL
  OR (c.claimed_by LIKE 'worker:%' AND s.message_id IS NULL)
  OR (c.claimed_by = 'main' AND ((r.message_id IN (SELECT message_id FROM main_handover) AND ${OWNERS_WORDS})
    OR r.message_id IN (SELECT message_id FROM route_offers WHERE taken_at IS NOT NULL))))`

/** `addRoute` with `supersedes`: the main session took the original first, so the copy is not queued (it would be answered twice). */
export class SupersededByMain extends Error {}

export class WorkerStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA)
    db.exec(MIGRATIONS)
    // A table made before `confirmed_at` holds rows from when a raised card counted as an answer at once: keep them counted.
    addColumnIfMissing(
      db,
      'card_raisers',
      'confirmed_at',
      'INTEGER',
      'UPDATE card_raisers SET confirmed_at = at WHERE confirmed_at IS NULL',
    )
    // A routing table made before `held_files` has no row waiting for its files.
    addColumnIfMissing(db, 'worker_routes', 'held_files', 'INTEGER NOT NULL DEFAULT 0')
    // A change of lead resets the deadline and woke_at, but keeps the original arrival for the sleep setting.
    addColumnIfMissing(db, 'worker_routes', 'first_woke_at', 'INTEGER')
    // Older routes had no switch hold.
    addColumnIfMissing(db, 'worker_routes', 'switch_held', 'INTEGER NOT NULL DEFAULT 0')
    // A settled mark from before `retired` does not say why: it reads as the session's own claim, as it did then.
    addColumnIfMissing(db, 'claim_settled', 'retired', 'TEXT')
    // A hand-over row from before `told_at` has not told the owner.
    addColumnIfMissing(db, 'main_handover', 'told_at', 'INTEGER')
    // Nor does it say that Main was being given the message.
    addColumnIfMissing(db, 'main_handover', 'sending', 'INTEGER NOT NULL DEFAULT 0')
  }

  // ---- routes and claims -----------------------------------------------------------------------------------------

  /**
   * False when the message was routed before (the row is never replaced). With `supersedes`, in the SAME transaction as the insert the message
   * named is retired in favour of this one (see `supersede`): a crash can never leave the original retired and no copy.
   */
  addRoute(r: RouteRow, supersedes?: string): boolean {
    const add = () => {
      if (supersedes !== undefined && this.claimedBy(supersedes) === 'main') throw new SupersededByMain()
      const res = this.db
        .query(
          `INSERT OR IGNORE INTO worker_routes(message_id, thread_id, notification_json, woke_at, deadline_at, cold, held_files)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          r.message_id,
          r.thread_id,
          JSON.stringify(r.notification),
          r.woke_at,
          r.deadline_at,
          r.cold ? 1 : 0,
          r.held_files ? 1 : 0,
        )
      if (res.changes !== 1) return false
      if (supersedes !== undefined) this.supersede(supersedes, r.thread_id, r.woke_at, 'resent')
      // Keep the sighting with the route even if the worker dies before the next hub tick.
      if (!r.cold) this.noteSeenLive(r.message_id, r.woke_at)
      return true
    }
    return r.cold && supersedes === undefined ? add() : this.db.transaction(add)()
  }

  /** Atomically claims a message. True only for the first claimer. */
  claim(messageId: string, by: Claimer, now: number): boolean {
    const res = this.db
      .query('INSERT OR IGNORE INTO inbound_claims(message_id, claimed_by, at) VALUES (?, ?, ?)')
      .run(messageId, by, now)
    return res.changes === 1
  }

  /**
   * Gives back a claim that `by` took and never acted on (the bridge began to stop between the claim and the hand-over), so
   * the next start finds the route unclaimed and falls back to main once. Only that claimer's own row goes, and a worker's
   * claim, which hands its message to a session, is never undone here.
   */
  release(messageId: string, by: 'main'): boolean {
    const res = this.db.query('DELETE FROM inbound_claims WHERE message_id = ? AND claimed_by = ?').run(messageId, by)
    return res.changes === 1
  }

  /**
   * Retires a message the session has NOT read (`why`: a copy is sent again, router/session-error-cards.ts Retry; the owner dropped it; it
   * waited too long): claimed as the session's own and settled, so `read_inbound` never returns it (beside a copy, the agent would answer
   * twice) and main's deadline cannot take it. The reason is kept (`retiredAs`), so no card says the session answered it. False when someone
   * already claimed it (it was read: a copy is then a real retry and nothing is retired).
   */
  supersede(messageId: string, thread: string, now: number, why: Retired): boolean {
    return this.db.transaction(() => {
      const took = this.claim(messageId, `worker:${thread}`, now)
      if (took) this.retire(messageId, now, why)
      return took
    })()
  }

  private retire(messageId: string, now: number, why: Retired): void {
    this.db
      .query(
        `INSERT INTO claim_settled(message_id, at, retired) VALUES (?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET retired = excluded.retired`,
      )
      .run(messageId, now, why)
  }

  /** Why nobody read this message although its session holds the claim (`supersede`); undefined when the session took it itself. */
  retiredAs(messageId: string): Retired | undefined {
    const r = this.db.query('SELECT retired FROM claim_settled WHERE message_id = ?').get(messageId) as {
      retired: Retired | null
    } | null
    return r?.retired ?? undefined
  }

  claimedBy(messageId: string): Claimer | undefined {
    const r = this.db.query('SELECT claimed_by FROM inbound_claims WHERE message_id = ?').get(messageId) as {
      claimed_by: Claimer
    } | null
    return r?.claimed_by
  }

  /**
   * Did the owner link `linked` (an `@Name`, thread-links.ts) in a message the session of `thread` took? That is the owner's leave
   * for it to read that thread. Only the owner's own typed message counts, one the session really read (a copy retired or dropped
   * unread does not), and only while its route is kept (ROUTE_RETENTION_MS).
   */
  ownerLinkedThread(thread: string, linked: string): boolean {
    const row = this.db
      .query(
        `SELECT 1 FROM worker_routes r
         JOIN inbound_claims c ON c.message_id = r.message_id AND c.claimed_by = ?
         LEFT JOIN claim_settled s ON s.message_id = r.message_id
         WHERE r.thread_id = ? AND s.retired IS NULL
           AND json_extract(r.notification_json, '$.meta.trust') = 'owner'
           AND json_extract(r.notification_json, '$.meta.kind') IN ('text', 'file')
           AND instr(',' || json_extract(r.notification_json, '$.meta.linked_threads') || ',', ?) > 0
         LIMIT 1`,
      )
      .get(`worker:${thread}`, thread, `,${linked},`)
    return row !== null
  }

  /** Routed messages of a thread nobody claimed yet, oldest first. */
  unclaimed(threadId: string): RouteRow[] {
    const rows = this.db
      .query(
        `SELECT r.* FROM worker_routes r LEFT JOIN inbound_claims c ON c.message_id = r.message_id
         WHERE r.thread_id = ? AND c.message_id IS NULL ORDER BY r.woke_at, r.rowid`,
      )
      .all(threadId) as Array<Record<string, unknown>>
    return rows.map(toRoute)
  }

  /** Every unclaimed route (the hub re-arms their deadlines after a restart). */
  allUnclaimed(): RouteRow[] {
    const rows = this.db
      .query(
        `SELECT r.* FROM worker_routes r LEFT JOIN inbound_claims c ON c.message_id = r.message_id
         WHERE c.message_id IS NULL ORDER BY r.woke_at, r.rowid`,
      )
      .all() as Array<Record<string, unknown>>
    return rows.map(toRoute)
  }

  /**
   * Unclaimed routes of a thread that are NOT parked: the ones whose deadline is still running (or about to be). A parked message waits
   * for the owner, not for a deadline, so the status lines, the busy check, the dead-session sweep and the re-arm loop all read this and
   * not `unclaimed` (which `read_inbound` and the wake file keep reading: a parked message can still be claimed by its session).
   */
  waiting(threadId: string): RouteRow[] {
    return this.unclaimed(threadId).filter((r) => this.offer(r.message_id) === undefined)
  }

  hasWaiting(since: number, now: number): boolean {
    const handover = `SELECT 1 FROM main_handover h JOIN worker_routes r ON r.message_id = h.message_id
      WHERE h.told_at IS NULL AND COALESCE(r.first_woke_at, r.woke_at) BETWEEN ? AND ? LIMIT 1`
    return !!(
      this.db.query(handover).get(since, now) ||
      this.db
        .query(`SELECT 1 ${WAITING_ROUTES} AND COALESCE(r.first_woke_at, r.woke_at) BETWEEN ? AND ? LIMIT 1`)
        .get(since, now)
    )
  }

  allWaiting(): RouteRow[] {
    const rows = this.db.query(`SELECT r.* ${WAITING_ROUTES} ORDER BY r.woke_at, r.rowid`).all() as Array<
      Record<string, unknown>
    >
    return rows.map(toRoute)
  }

  // ---- parked messages: the offer rows (router/thread-offers.ts) ---------------------------------------------------------------

  /**
   * Parks an unclaimed routed message: one synchronous insert, so a crash leaves it either still waiting for its deadline (the next start
   * parks it) or parked, never given to Main. False when it was parked already, is gone, or has been claimed meanwhile.
   */
  park(messageId: string, thread: string, reason: string, now: number): boolean {
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO route_offers(message_id, thread_id, reason, offered_at)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM worker_routes WHERE message_id = ?)
         AND NOT EXISTS (SELECT 1 FROM inbound_claims WHERE message_id = ?)`,
      )
      .run(messageId, thread, reason, now, messageId, messageId)
    return res.changes === 1
  }

  offer(messageId: string): OfferRow | undefined {
    const r = this.db.query('SELECT * FROM route_offers WHERE message_id = ?').get(messageId) as OfferRow | null
    return r ?? undefined
  }

  /** Every parked message, oldest first (the order they were sent in: that of their routes). */
  allOffers(): OfferRow[] {
    return this.db
      .query(
        `SELECT o.* FROM route_offers o LEFT JOIN worker_routes r ON r.message_id = o.message_id
         ORDER BY COALESCE(r.woke_at, o.offered_at), o.rowid`,
      )
      .all() as OfferRow[]
  }

  /** A parked message's reason changed (the thread was switched off meanwhile): a card for it must be made again. */
  setOfferReason(messageId: string, reason: string, forgetKept = false): void {
    // forgetKept: waiting can never work now, so an earlier Keep waiting no longer applies and the message is offered again
    this.db
      .query(
        `UPDATE route_offers SET reason = ?${forgetKept ? ', kept_at = NULL' : ''} WHERE message_id = ? AND reason != ?`,
      )
      .run(reason, messageId, reason)
  }

  /** These messages are covered by this card now (one transaction: the card's list is exactly what a tap acts on); Keep waiting is forgotten. */
  setOfferCard(ids: readonly string[], cardId: string): void {
    const set = this.db.query('UPDATE route_offers SET card_id = ?, kept_at = NULL WHERE message_id = ?')
    this.db.transaction(() => {
      for (const id of ids) set.run(cardId, id)
    })()
  }

  /** The relay refused this card, so the owner never saw it: its messages are free to be offered again (a Keep waiting noted when it ran out goes too). */
  freeOfferCard(cardId: string): void {
    this.db
      .query('UPDATE route_offers SET card_id = NULL, kept_at = NULL WHERE card_id = ? AND taken_at IS NULL')
      .run(cardId)
  }

  /** Keep waiting (or the card ran out): the message stays parked and gets no new card until another one parks. */
  markKept(ids: readonly string[], now: number): void {
    const set = this.db.query('UPDATE route_offers SET kept_at = COALESCE(kept_at, ?) WHERE message_id = ?')
    this.db.transaction(() => {
      for (const id of ids) set.run(now, id)
    })()
  }

  /**
   * The owner chose Have Main take it for these: stamped before anything is done. Returns the ones now stamped whose route nobody has claimed
   * (still to hand over), in message order. A message already claimed (by its session, or by a take in flight) is not returned.
   */
  stampTaken(ids: readonly string[], now: number): string[] {
    const stamp = this.db.query('UPDATE route_offers SET taken_at = COALESCE(taken_at, ?) WHERE message_id = ?')
    this.db.transaction(() => {
      for (const id of ids) stamp.run(now, id)
    })()
    const want = new Set(ids)
    return this.allOffers()
      .filter((o) => want.has(o.message_id) && o.taken_at !== null && this.claimedBy(o.message_id) === undefined)
      .map((o) => o.message_id)
  }

  dropOffer(messageId: string): void {
    this.db.query('DELETE FROM route_offers WHERE message_id = ?').run(messageId)
  }

  /** Is a hand-over to main recorded for this message (written by the claim, deleted when main has it)? */
  hasMainHandover(messageId: string): boolean {
    return this.db.query('SELECT 1 AS y FROM main_handover WHERE message_id = ?').get(messageId) !== null
  }

  /**
   * The thread that answers this message changed (a sub-thread got a lead of its own): the unclaimed route moves to the new lead with a fresh
   * deadline, and its offer goes with it, in one transaction. False when someone claimed it meanwhile.
   */
  rekey(messageId: string, thread: string, now: number, deadline: number, cold: boolean): boolean {
    return this.db.transaction(() => {
      if (this.claimedBy(messageId) !== undefined) return false
      this.db
        .query(
          `UPDATE worker_routes SET thread_id = ?, first_woke_at = COALESCE(first_woke_at, woke_at),
           woke_at = ?, deadline_at = ?, cold = ?, switch_held = 0 WHERE message_id = ?`,
        )
        .run(thread, now, deadline, cold ? 1 : 0, messageId)
      this.db.query('DELETE FROM route_offers WHERE message_id = ?').run(messageId)
      return true
    })()
  }

  /** The message's deadline waits for its thread's switch hold: a restart must know it, or it would find only a deadline long past. */
  markSwitchHeld(messageId: string): void {
    this.db.query('UPDATE worker_routes SET switch_held = 1 WHERE message_id = ?').run(messageId)
  }

  /** The hold ended: the message waits until `deadline` for the new session. One statement, so a crash never gives that time twice or not at all. */
  endSwitchHold(messageId: string, deadline: number): void {
    this.db
      .query('UPDATE worker_routes SET deadline_at = ?, switch_held = 0 WHERE message_id = ?')
      .run(deadline, messageId)
  }

  /** The files of a held message were placed: it is the session's to read now. */
  releaseHeld(messageId: string, notification: Notification): void {
    this.db
      .query('UPDATE worker_routes SET notification_json = ?, held_files = 0 WHERE message_id = ? AND held_files = 1')
      .run(JSON.stringify(notification), messageId)
  }

  /** True for the one caller that takes a thread's fresh pointer for this recovery of its session; never twice for the same recovery. */
  rewakeEpisodeOnce(thread: string, episode: string, now: number): boolean {
    const res = this.db
      .query('INSERT OR IGNORE INTO offer_rewake(thread_id, episode, at) VALUES (?, ?, ?)')
      .run(thread, episode, now)
    return res.changes === 1
  }

  /**
   * The router is handing a late route (a deadline or a switch-off) to main: written when the hand-over begins, deleted when
   * `mainEmit` returns. A row left behind is a hand-over a stop cut short: the next start repeats it, or asks the owner when Main may
   * already have the message (`markSending`). Databases from before
   * this table have no rows, so an upgrade redelivers nothing.
   */
  beginMainHandover(messageId: string, now: number): void {
    this.db.query('INSERT OR IGNORE INTO main_handover(message_id, at) VALUES (?, ?)').run(messageId, now)
  }

  /**
   * Main's claim of a routed message and its hand-over row, in one transaction: both stand or neither does. False when someone has the
   * message; throws when the database refuses the write, and then nobody has claimed it.
   */
  claimMainHandover(messageId: string, now: number): boolean {
    return this.db.transaction(() => {
      if (!this.claim(messageId, 'main', now)) return false
      this.beginMainHandover(messageId, now)
      return true
    })()
  }

  /**
   * Main has the message (or the repeat was given up): the hand-over row goes, and so does the parked message's offer, in one step. Main's claim
   * is marked settled at `now`: a hand-over a stop cut short ends long after its claim, and `prune` counts from the end.
   */
  endMainHandover(messageId: string, now: number): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT OR IGNORE INTO claim_settled(message_id, at)
           SELECT message_id, ? FROM inbound_claims WHERE message_id = ? AND claimed_by = 'main'`,
        )
        .run(now, messageId)
      this.db.query('DELETE FROM main_handover WHERE message_id = ?').run(messageId)
      this.db.query('DELETE FROM route_offers WHERE message_id = ?').run(messageId)
    })()
  }

  /** A hand-over that failed for a reason of its own: the number of failures so far for this message. */
  failMainHandover(messageId: string): number {
    this.db.query('UPDATE main_handover SET attempts = attempts + 1 WHERE message_id = ?').run(messageId)
    const r = this.db.query('SELECT attempts FROM main_handover WHERE message_id = ?').get(messageId) as {
      attempts: number
    } | null
    return r?.attempts ?? 0
  }

  /** Main is being given the message now (or, `on` false, it refused it). A row a stop leaves with this mark: Main may have the message. */
  markSending(messageId: string, on: boolean): void {
    this.db.query('UPDATE main_handover SET sending = ? WHERE message_id = ?').run(on ? 1 : 0, messageId)
  }
  mayHaveReachedMain(messageId: string): boolean {
    return this.db.query('SELECT 1 FROM main_handover WHERE message_id = ? AND sending = 1').get(messageId) !== null
  }

  /** Was the owner told that this message has not reached main yet? Kept with the row, so a restart does not tell again. */
  handoverTold(messageId: string): boolean {
    return (
      this.db.query('SELECT 1 FROM main_handover WHERE message_id = ? AND told_at IS NOT NULL').get(messageId) !== null
    )
  }

  /** `at` null: the line was refused after all, so a later failure tells. */
  markHandoverTold(messageIds: readonly string[], at: number | null): void {
    const mark = this.db.query('UPDATE main_handover SET told_at = ? WHERE message_id = ?')
    this.db.transaction(() => {
      for (const id of messageIds) mark.run(at, id)
    })()
  }

  /**
   * Rows whose route main no longer holds the claim for (`close()` gave it back after the row was written, or a worker has it):
   * the deadline path owns those, and a repeat from the row too would hand main the message twice.
   */
  dropStaleMainHandovers(): void {
    this.db
      .query(
        `DELETE FROM main_handover WHERE message_id NOT IN (SELECT message_id FROM inbound_claims WHERE claimed_by = 'main')`,
      )
      .run()
  }

  /** Hand-overs a stop cut short whose route main still holds the claim for, oldest first. */
  pendingMainHandovers(): RouteRow[] {
    const rows = this.db
      .query(
        `SELECT r.* FROM worker_routes r JOIN main_handover h ON h.message_id = r.message_id
         JOIN inbound_claims c ON c.message_id = r.message_id
         WHERE c.claimed_by = 'main' ORDER BY r.woke_at, r.rowid`,
      )
      .all() as Array<Record<string, unknown>>
    return rows.map(toRoute)
  }

  /** Routed messages of a thread that main claimed at or after `since` (the worker hears "already handled by main"), without the ones the owner took back. */
  handledByMainSince(threadId: string, since: number): Array<{ message_id: string; at: number }> {
    return this.db
      .query(
        `SELECT r.message_id, c.at FROM worker_routes r JOIN inbound_claims c ON c.message_id = r.message_id
         WHERE r.thread_id = ? AND c.claimed_by = 'main' AND c.at >= ?
         AND r.message_id NOT IN (SELECT message_id FROM claim_settled WHERE retired = 'dropped')
         AND COALESCE(json_extract(r.notification_json, '$.meta.fleet_type'), '') != 'TASK' ORDER BY c.at`,
      )
      .all(threadId, since) as Array<{ message_id: string; at: number }>
  }

  /**
   * The thread the running turn of this session answers: that of the owner's newest message which the session took since its last turn
   * ended (`since`; a turn's first message is taken just before it begins) or which still waits for it. Undefined: nobody wrote, as with a
   * schedule, a linked agent or a timer.
   */
  turnThread(lead: string, since: number): string | undefined {
    const row = this.db
      .query(
        `SELECT COALESCE(NULLIF(json_extract(r.notification_json, '$.meta.thread_id'), ''), r.thread_id) AS thread
         FROM ${ROUTES_WITH_STATE}
         WHERE r.thread_id = ?1 AND s.retired IS NULL
           AND ((c.claimed_by = ?2 AND c.at >= ?3)
             OR (c.message_id IS NULL AND r.message_id NOT IN (SELECT message_id FROM route_offers)))
           AND json_extract(r.notification_json, '$.meta.trust') = 'owner'
           AND json_extract(r.notification_json, '$.meta.kind') IN ('text', 'file')
         ORDER BY r.woke_at DESC, r.rowid DESC LIMIT 1`,
      )
      .get(lead, `worker:${lead}`, since) as { thread: string } | null
    return row?.thread
  }

  /** Worker claims not settled yet, oldest first. */
  openClaims(): OpenClaim[] {
    const rows = this.db
      .query(
        `SELECT c.message_id, c.at, r.thread_id, r.notification_json FROM inbound_claims c
         JOIN worker_routes r ON r.message_id = c.message_id
         LEFT JOIN claim_settled s ON s.message_id = c.message_id
         WHERE c.claimed_by LIKE 'worker:%' AND s.message_id IS NULL ORDER BY c.at`,
      )
      .all() as Array<{ message_id: string; at: number; thread_id: string; notification_json: string }>
    return rows.map((r) => {
      const meta = (JSON.parse(r.notification_json) as Notification).meta
      return {
        message_id: r.message_id,
        thread_id: r.thread_id,
        message_thread: meta.thread_id ?? r.thread_id,
        at: r.at,
        kind: meta.kind ?? '',
      }
    })
  }

  /**
   * A lead can post in several threads. Only replies and cards in the message's thread count, and not the late audio of an earlier
   * reply or the line that there is none (protocol `isSpokenFollowUp`; `IS` because a missing field must read as no, not as NULL).
   */
  answeredIn(lead: string, thread: string, at: number): boolean {
    const message = this.db
      // a card's history row is written before the send: it counts only once the hub took the card (a worker's card still unconfirmed does not)
      .query(
        `SELECT 1 FROM messages WHERE thread_id = ? AND author = 'agent' AND created_at >= ?
         AND NOT EXISTS (SELECT 1 FROM card_raisers r WHERE r.card_id = json_extract(messages.json, '$.card_id') AND r.confirmed_at IS NULL)
         AND NOT (json_extract(json, '$.reply_to') IS NOT NULL AND (
           (json_extract(json, '$.kind') IS 'text' AND json_extract(json, '$.text') IS ?)
           OR (json_extract(json, '$.kind') IS 'file' AND json_extract(json, '$.attachments[0]') IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM json_each(messages.json, '$.attachments') a
               WHERE json_extract(a.value, '$.role') IS NOT 'voice_reply'))))
         LIMIT 1`,
      )
      .get(thread, new Date(at).toISOString(), VOICE_FOLLOW_UP_FAILED_TEXT)
    if (message) return true
    const card = this.db
      .query(
        'SELECT 1 FROM card_raisers r JOIN cards c ON c.id = r.card_id WHERE r.thread_id = ? AND c.thread_id = ? AND r.at >= ? AND r.confirmed_at IS NOT NULL LIMIT 1',
      )
      .get(lead, thread, at)
    if (card) return true
    // A RESULT or BLOCK to main answers a hand-off TASK in the lead's own thread.
    return thread === lead && leadAnsweredSince(this.db, lead, at)
  }

  settleClaims(messageIds: readonly string[], now: number): void {
    const add = this.db.query('INSERT OR IGNORE INTO claim_settled(message_id, at) VALUES (?, ?)')
    // one commit for the lot: each commit waits for a full sync to the disk (sqlite-sync.ts)
    this.db.transaction(() => {
      for (const id of messageIds) add.run(id, now)
    })()
  }

  /** True when `messageId` has been settled (`settleClaims`). */
  isSettled(messageId: string): boolean {
    return this.db.query('SELECT 1 FROM claim_settled WHERE message_id = ?').get(messageId) !== null
  }

  /** Takes back `settleClaims` for a result that could not be queued, so the sweep still recovers the claim. */
  unsettleClaims(messageIds: readonly string[]): void {
    const del = this.db.query('DELETE FROM claim_settled WHERE message_id = ?')
    this.db.transaction(() => {
      for (const id of messageIds) del.run(id)
    })()
  }

  /** A routed message that may be sent again: never one the owner dropped or withdrew. */
  resendable(messageId: string): Notification | undefined {
    return this.retiredAs(messageId) === 'dropped' ? undefined : this.route(messageId)?.notification
  }

  /** The owner withdraws a message its session has not read: retired as `dropped`, and its offer goes. False: someone has it. */
  withdraw(messageId: string, now: number): boolean {
    return this.db
      .transaction(() => {
        const route = this.route(messageId)
        // stamped: the owner already gave it to Main, and that hand-over is under way
        if (!route || (this.offer(messageId)?.taken_at ?? null) !== null) return false
        if (!this.supersede(messageId, route.thread_id, now, 'dropped')) return false
        this.dropOffer(messageId)
        return true
      })
      .immediate()
  }

  /** New content for a message its session has not read. False: someone has it. One statement, so a claim lands before it or after it. */
  rewrite(messageId: string, notification: Notification): boolean {
    const res = this.db
      .query(
        `UPDATE worker_routes SET notification_json = ? WHERE message_id = ?
         AND message_id NOT IN (SELECT message_id FROM inbound_claims)
         AND message_id NOT IN (SELECT message_id FROM route_offers WHERE taken_at IS NOT NULL)`,
      )
      .run(JSON.stringify(notification), messageId)
    return res.changes === 1
  }

  /** Main holds this routed message and its hand-over is over: nothing repeats it from the route row (the INVARIANT at router.ts `claimForMain`). */
  handedToMain(messageId: string): boolean {
    return (
      this.claimedBy(messageId) === 'main' &&
      !this.hasMainHandover(messageId) &&
      (this.offer(messageId)?.taken_at ?? null) === null
    )
  }

  /**
   * The route row of a message handed to Main is what a card sends again and what a thread's last message is read from. The owner changed
   * the message in Main's inbox (waiting-messages.ts): the row gets the same words, or (null) is retired as `dropped`. False: not handed over.
   */
  changeHanded(messageId: string, n: Notification | null, now: number): boolean {
    if (!this.handedToMain(messageId)) return false
    if (n)
      this.db
        .query('UPDATE worker_routes SET notification_json = ? WHERE message_id = ?')
        .run(JSON.stringify(n), messageId)
    else this.retire(messageId, now, 'dropped')
    return true
  }

  route(messageId: string): RouteRow | undefined {
    const r = this.db.query('SELECT * FROM worker_routes WHERE message_id = ?').get(messageId) as Record<
      string,
      unknown
    > | null
    return r ? toRoute(r) : undefined
  }

  /** The newest routes of a thread, newest first (at most `limit`), without the ones the owner took back: what the owner last sent it (router/session-error-cards.ts picks the one to send again). */
  latestRoutes(threadId: string, limit = 5): RouteRow[] {
    const rows = this.db
      .query(
        `SELECT * FROM worker_routes WHERE thread_id = ?
         AND message_id NOT IN (SELECT message_id FROM claim_settled WHERE retired = 'dropped')
         ORDER BY woke_at DESC, rowid DESC LIMIT ?`,
      )
      .all(threadId, limit) as Record<string, unknown>[]
    return rows.map(toRoute)
  }

  // ---- the one re-wake of a message whose session died before it read it (router/rewake.ts) ----------------------------

  /** The session was live or busy while this message waited: the latest time, kept so a restart does not forget it. */
  noteSeenLive(messageId: string, now: number): void {
    this.db
      .query(
        `INSERT INTO route_rewake(message_id, seen_live_at) VALUES (?, ?)
         ON CONFLICT(message_id) DO UPDATE SET seen_live_at = excluded.seen_live_at`,
      )
      .run(messageId, now)
  }

  /** Was the session live or busy at any look while this message waited? */
  wasSeenLive(messageId: string): boolean {
    return (
      this.db
        .query('SELECT 1 AS y FROM route_rewake WHERE message_id = ? AND seen_live_at IS NOT NULL')
        .get(messageId) !== null
    )
  }

  /** True for the one caller that takes the re-wake of a message that was seen live; never twice, whoever asks and whenever. */
  rewakeOnce(messageId: string, now: number): boolean {
    const res = this.db
      .query(
        'UPDATE route_rewake SET rewoken_at = ? WHERE message_id = ? AND seen_live_at IS NOT NULL AND rewoken_at IS NULL',
      )
      .run(now, messageId)
    return res.changes === 1
  }

  /** Re-woken, seen live again after that, and now gone again: a second death. */
  diedAgain(messageId: string): boolean {
    const r = this.db
      .query(
        'SELECT 1 AS y FROM route_rewake WHERE message_id = ? AND rewoken_at IS NOT NULL AND seen_live_at > rewoken_at',
      )
      .get(messageId)
    return r !== null
  }

  // ---- card raisers ----------------------------------------------------------------------------------------------

  /** First writer wins: a card id can never change hands. False when the id already has a raiser. */
  setCardRaiser(cardId: string, threadId: string, now: number): boolean {
    const res = this.db
      .query('INSERT OR IGNORE INTO card_raisers(card_id, thread_id, at) VALUES (?, ?, ?)')
      .run(cardId, threadId, now)
    return res.changes === 1
  }

  /**
   * The hub took the card (sent or queued it): from now on it counts as the worker's answer. The row written before the send
   * stays what the hub's ownership check reads; a refused or lost send leaves it unconfirmed.
   */
  confirmCardRaiser(cardId: string, now: number): boolean {
    // Best effort, never throws: it runs after the card already went out (a closed store at stop, or a lock held past the
    // busy timeout, must not turn a sent card into a refused one for the agent). Unconfirmed only means the card does not
    // count as an answer yet.
    try {
      this.db
        .query('UPDATE card_raisers SET confirmed_at = ? WHERE card_id = ? AND confirmed_at IS NULL')
        .run(now, cardId)
      return true
    } catch {
      return false
    }
  }

  /** The thread whose worker raised the card, or undefined when main did. */
  cardRaiser(cardId: string): string | undefined {
    const r = this.db.query('SELECT thread_id FROM card_raisers WHERE card_id = ?').get(cardId) as {
      thread_id: string
    } | null
    return r?.thread_id
  }

  /** Mark every wake in this group as announced. True if none had already been announced. */
  tellWakesOnce(messageIds: readonly string[], now: number): boolean {
    const mark = this.db.query('INSERT OR IGNORE INTO wake_told (message_id, at) VALUES (?, ?)')
    return this.db.transaction(() => {
      let first = true
      for (const id of messageIds) if (mark.run(id, now).changes === 0) first = false
      return first
    })()
  }

  /**
   * The inbox copies the retained routes name, for the inbox's own clean-up (inbox.ts `pruneInbox`): `needed` while the message is unfinished,
   * `kept` once it is done. A row that cannot be read names nothing.
   */
  routedFiles(): Map<string, FileUse> {
    const rows = this.db
      .query(
        `SELECT r.notification_json AS json, ${UNFINISHED} AS unfinished FROM ${ROUTES_WITH_STATE}
         WHERE r.notification_json LIKE '%"file_path%'`,
      )
      .all() as Array<{ json: string; unfinished: number }>
    const out = new Map<string, FileUse>()
    for (const r of rows) {
      let files: string[]
      try {
        files = namedFiles(JSON.parse(r.json) as Notification)
      } catch {
        continue
      }
      for (const f of files) if (out.get(f) !== 'needed') out.set(f, r.unfinished ? 'needed' : 'kept')
    }
    return out
  }

  prune(now: number): void {
    const cut = now - ROUTE_RETENTION_MS
    // Only a finished route goes (`UNFINISHED` says which are not), a week after the last thing that happened to it: a session, Main or an offer
    // card given the message a moment ago still needs it and its files. This runs at start before the router looks at what waits, and the Mac
    // may have been off for a week. A row whose notification cannot be read names nothing anyone could deliver: it goes by age alone.
    this.db
      .query(
        `DELETE FROM worker_routes WHERE message_id IN (
           SELECT r.message_id FROM ${ROUTES_WITH_STATE} WHERE r.woke_at < ?1
           AND (NOT ${READABLE} OR (NOT ${UNFINISHED} AND MAX(c.at, COALESCE(s.at, c.at)) < ?1)))`,
      )
      .run(cut)
    // a parked message is the owner's to decide, however old: its route (and its re-wake and told marks) stay while its offer does. An offer
    // whose route is gone is dropped here; the router says "no longer held" on the card
    this.db.query('DELETE FROM route_offers WHERE message_id NOT IN (SELECT message_id FROM worker_routes)').run()
    this.db.query('DELETE FROM offer_rewake WHERE at < ?').run(cut)
    // a claim, its settled mark and its hand-over live as long as the retained route: a clock that stepped back can stamp them
    // older than the route, and pruning them alone would make a delivered route unclaimed again.
    this.db
      .query('DELETE FROM inbound_claims WHERE at < ? AND message_id NOT IN (SELECT message_id FROM worker_routes)')
      .run(cut)
    this.db
      .query('DELETE FROM claim_settled WHERE at < ? AND message_id NOT IN (SELECT message_id FROM worker_routes)')
      .run(cut)
    this.db
      .query('DELETE FROM main_handover WHERE at < ? AND message_id NOT IN (SELECT message_id FROM worker_routes)')
      .run(cut)
    // the raiser of a card whose answer still waits (a card's message id is its card id): the result is taken only from the session that raised it
    this.db
      .query('DELETE FROM card_raisers WHERE at < ? AND card_id NOT IN (SELECT message_id FROM worker_routes)')
      .run(cut)
    this.db.query('DELETE FROM wake_told WHERE message_id NOT IN (SELECT message_id FROM worker_routes)').run()
    this.db.query('DELETE FROM route_rewake WHERE message_id NOT IN (SELECT message_id FROM worker_routes)').run()
  }
}

function toRoute(r: Record<string, unknown>): RouteRow {
  return {
    message_id: String(r.message_id),
    thread_id: String(r.thread_id),
    notification: JSON.parse(String(r.notification_json)) as Notification,
    woke_at: Number(r.woke_at),
    deadline_at: Number(r.deadline_at),
    cold: Number(r.cold) === 1,
    ...(Number(r.held_files) === 1 ? { held_files: true } : {}),
    ...(Number(r.switch_held) === 1 ? { switch_held: true } : {}),
  }
}
