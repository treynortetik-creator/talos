// Option C tables in history.sqlite (docs/OPTION-C.md). The live bridge (the hub) and every worker-mode process share
// the file, so the exactly-once rules live in SQL: a message is claimed by whoever inserts its `inbound_claims` row
// first, the worker (`read_inbound`) or main (the hub's deadline). Nothing here is ever copied to the relay.
import type { Database } from 'bun:sqlite'
import type { Notification } from '../notify.ts'
import { leadAnsweredSince } from './handoff.ts'
import { INBOUND_CLAIMS_SCHEMA } from './inbound-claims-schema.ts'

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
  deadline_at INTEGER NOT NULL,
  cold INTEGER NOT NULL DEFAULT 0,
  held_files INTEGER NOT NULL DEFAULT 0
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
  attempts INTEGER NOT NULL DEFAULT 0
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
}

/**
 * A message the thread's session did not take, parked for the owner to decide (docs/OPTION-C.md "A message nobody picks up"). One row per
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

/** Rows older than this are pruned (claimed or not: the deadline is minutes, not days). */
const ROUTE_RETENTION_MS = 7 * 24 * 3600_000

/** `addRoute` with `supersedes`: the main session took the original first, so the copy is not queued (it would be answered twice). */
export class SupersededByMain extends Error {}

export class WorkerStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA)
    db.exec(MIGRATIONS)
    // A table made before `confirmed_at` holds rows from when a raised card counted as an answer at once: keep them counted.
    this.addColumn(
      'card_raisers',
      'confirmed_at',
      'INTEGER',
      'UPDATE card_raisers SET confirmed_at = at WHERE confirmed_at IS NULL',
    )
    // A routing table made before `held_files` has no row waiting for its files.
    this.addColumn('worker_routes', 'held_files', 'INTEGER NOT NULL DEFAULT 0')
    // A settled mark from before `retired` does not say why: it reads as the session's own claim, as it did then.
    this.addColumn('claim_settled', 'retired', 'TEXT')
  }

  /**
   * Adds a column an older database lacks. The hub and every worker open this one file. The check, the ALTER and the backfill are one write
   * transaction: a crash between them leaves neither, and a second opener waits for the first and then finds the column.
   * A plain read first: an open that finds the column (every open after the first) takes no write lock.
   */
  private addColumn(table: string, column: string, ddl: string, backfill?: string): void {
    const { db } = this
    const hasCol = () =>
      (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column)
    if (hasCol()) return
    db.transaction(() => {
      if (hasCol()) return
      try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
      } catch (e) {
        // an opener that added it first: carry on to the backfill, which only touches rows with no value
        if (!/duplicate column name/i.test((e as Error).message)) throw e
      }
      if (backfill) db.exec(backfill)
    }).immediate()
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
      if (res.changes === 1 && supersedes !== undefined) this.supersede(supersedes, r.thread_id, r.woke_at, 'resent')
      return res.changes === 1
    }
    const added = supersedes === undefined ? add() : this.db.transaction(add)()
    // routed while the session was warm (live or busy): that is a sighting, so a death before the next hub tick is still a death
    if (added && !r.cold) this.noteSeenLive(r.message_id, r.woke_at)
    return added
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
      if (took)
        this.db
          .query(
            `INSERT INTO claim_settled(message_id, at, retired) VALUES (?, ?, ?)
             ON CONFLICT(message_id) DO UPDATE SET retired = excluded.retired`,
          )
          .run(messageId, now, why)
      return took
    })()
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

  allWaiting(): RouteRow[] {
    const rows = this.db
      .query(
        `SELECT r.* FROM worker_routes r LEFT JOIN inbound_claims c ON c.message_id = r.message_id
         WHERE c.message_id IS NULL AND r.message_id NOT IN (SELECT message_id FROM route_offers) ORDER BY r.woke_at, r.rowid`,
      )
      .all() as Array<Record<string, unknown>>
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
        .query('UPDATE worker_routes SET thread_id = ?, woke_at = ?, deadline_at = ?, cold = ? WHERE message_id = ?')
        .run(thread, now, deadline, cold ? 1 : 0, messageId)
      this.db.query('DELETE FROM route_offers WHERE message_id = ?').run(messageId)
      return true
    })()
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
   * `mainEmit` returns. A row left behind is a hand-over a stop cut short, which the next start repeats. Databases from before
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

  /** Main has the message (or the repeat was given up): the hand-over row goes, and so does the parked message's offer, in one step. */
  endMainHandover(messageId: string): void {
    this.db.transaction(() => {
      this.db.query('DELETE FROM main_handover WHERE message_id = ?').run(messageId)
      this.db.query('DELETE FROM route_offers WHERE message_id = ?').run(messageId)
    })()
  }

  /** A repeat that failed for a reason of its own: the number of failures so far for this message. */
  failMainHandover(messageId: string): number {
    this.db.query('UPDATE main_handover SET attempts = attempts + 1 WHERE message_id = ?').run(messageId)
    const r = this.db.query('SELECT attempts FROM main_handover WHERE message_id = ?').get(messageId) as {
      attempts: number
    } | null
    return r?.attempts ?? 0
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

  /** Routed messages of a thread that main claimed at or after `since` (the worker hears "already handled by main"). */
  handledByMainSince(threadId: string, since: number): Array<{ message_id: string; at: number }> {
    return this.db
      .query(
        `SELECT r.message_id, c.at FROM worker_routes r JOIN inbound_claims c ON c.message_id = r.message_id
         WHERE r.thread_id = ? AND c.claimed_by = 'main' AND c.at >= ?
         AND COALESCE(json_extract(r.notification_json, '$.meta.fleet_type'), '') != 'TASK' ORDER BY c.at`,
      )
      .all(threadId, since) as Array<{ message_id: string; at: number }>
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

  /** A lead can post in several threads. Only replies and cards in the message's thread count. */
  answeredIn(lead: string, thread: string, at: number): boolean {
    const message = this.db
      // a card's history row is written before the send: it counts only once the hub took the card (a worker's card still unconfirmed does not)
      .query(
        `SELECT 1 FROM messages WHERE thread_id = ? AND author = 'agent' AND created_at >= ?
         AND NOT EXISTS (SELECT 1 FROM card_raisers r WHERE r.card_id = json_extract(messages.json, '$.card_id') AND r.confirmed_at IS NULL)
         LIMIT 1`,
      )
      .get(thread, new Date(at).toISOString())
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

  answeredSince(threadId: string, at: number): boolean {
    return this.answeredIn(threadId, threadId, at)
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

  route(messageId: string): RouteRow | undefined {
    const r = this.db.query('SELECT * FROM worker_routes WHERE message_id = ?').get(messageId) as Record<
      string,
      unknown
    > | null
    return r ? toRoute(r) : undefined
  }

  /** The newest routes of a thread, newest first (at most `limit`): what the owner last sent it (router/session-error-cards.ts picks the one to send again). */
  latestRoutes(threadId: string, limit = 5): RouteRow[] {
    const rows = this.db
      .query('SELECT * FROM worker_routes WHERE thread_id = ? ORDER BY woke_at DESC, rowid DESC LIMIT ?')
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

  prune(now: number): void {
    const cut = now - ROUTE_RETENTION_MS
    // a thread session's own wake that nobody has claimed is HELD for its session (wake-me/drop.ts): it is never pruned, or the
    // reminder would vanish silently. It goes when the session claims it, or the thread is deleted or switched off (the router).
    this.db
      .query(
        `DELETE FROM worker_routes WHERE woke_at < ? AND NOT (COALESCE(json_extract(notification_json, '$.meta.kind'), '') = 'wake'
           AND message_id NOT IN (SELECT message_id FROM inbound_claims))
           AND NOT (message_id IN (SELECT message_id FROM route_offers) AND message_id NOT IN (SELECT message_id FROM inbound_claims))`,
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
    this.db.query('DELETE FROM card_raisers WHERE at < ?').run(cut)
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
  }
}
