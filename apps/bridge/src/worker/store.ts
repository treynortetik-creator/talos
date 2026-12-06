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
  cold INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS worker_routes_thread ON worker_routes(thread_id, woke_at);
${INBOUND_CLAIMS_SCHEMA}
CREATE TABLE IF NOT EXISTS claim_settled (
  message_id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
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
  at INTEGER NOT NULL
);
`

/** `main`, or `worker:<thread_id>`. */
export type Claimer = 'main' | `worker:${string}`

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
}

/** Rows older than this are pruned (claimed or not: the deadline is minutes, not days). */
const ROUTE_RETENTION_MS = 7 * 24 * 3600_000

/** `addRoute` with `supersedes`: the main session took the original first, so the copy is not queued (it would be answered twice). */
export class SupersededByMain extends Error {}

export class WorkerStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA)
    db.exec(MIGRATIONS)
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
          `INSERT OR IGNORE INTO worker_routes(message_id, thread_id, notification_json, woke_at, deadline_at, cold)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(r.message_id, r.thread_id, JSON.stringify(r.notification), r.woke_at, r.deadline_at, r.cold ? 1 : 0)
      if (res.changes === 1 && supersedes !== undefined) this.supersede(supersedes, r.thread_id, r.woke_at)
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
   * Retires a message the session has NOT read in favour of a copy that is sent again (router/session-error-cards.ts Retry): claimed as the
   * session's own and settled, so `read_inbound` never returns it beside the copy (the agent would answer twice) and main's deadline cannot take
   * it. False when someone already claimed it (it was read: the copy is then a real retry and nothing is retired).
   */
  supersede(messageId: string, thread: string, now: number): boolean {
    return this.db.transaction(() => {
      const took = this.claim(messageId, `worker:${thread}`, now)
      if (took) this.settleClaims([messageId], now)
      return took
    })()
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
         WHERE r.thread_id = ? AND c.message_id IS NULL ORDER BY r.woke_at, r.message_id`,
      )
      .all(threadId) as Array<Record<string, unknown>>
    return rows.map(toRoute)
  }

  /** Every unclaimed route (the hub re-arms their deadlines after a restart). */
  allUnclaimed(): RouteRow[] {
    const rows = this.db
      .query(
        `SELECT r.* FROM worker_routes r LEFT JOIN inbound_claims c ON c.message_id = r.message_id
         WHERE c.message_id IS NULL ORDER BY r.woke_at`,
      )
      .all() as Array<Record<string, unknown>>
    return rows.map(toRoute)
  }

  /**
   * The router is handing a late route (a deadline or a switch-off) to main: written when the hand-over begins, deleted when
   * `mainEmit` returns. A row left behind is a hand-over a stop cut short, which the next start repeats. Databases from before
   * this table have no rows, so an upgrade redelivers nothing.
   */
  beginMainHandover(messageId: string, now: number): void {
    this.db.query('INSERT OR IGNORE INTO main_handover(message_id, at) VALUES (?, ?)').run(messageId, now)
  }

  endMainHandover(messageId: string): void {
    this.db.query('DELETE FROM main_handover WHERE message_id = ?').run(messageId)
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
         WHERE c.claimed_by = 'main' ORDER BY r.woke_at, r.message_id`,
      )
      .all() as Array<Record<string, unknown>>
    return rows.map(toRoute)
  }

  /** Routed messages of a thread that main claimed since `since` (the worker hears "already handled by main"). */
  handledByMainSince(threadId: string, since: number): string[] {
    const rows = this.db
      .query(
        `SELECT r.message_id FROM worker_routes r JOIN inbound_claims c ON c.message_id = r.message_id
         WHERE r.thread_id = ? AND c.claimed_by = 'main' AND c.at > ?
         AND COALESCE(json_extract(r.notification_json, '$.meta.fleet_type'), '') != 'TASK' ORDER BY c.at`,
      )
      .all(threadId, since) as Array<{ message_id: string }>
    return rows.map((r) => r.message_id)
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
   * Did the session of `lead` answer in `thread` at or after `at`? For its own thread, `answeredSince`. For a sub-thread it
   * answers as the parent's lead: an agent message in that sub-thread, or a card the lead raised there. A post in the lead's
   * own thread does not answer a sub-thread's message.
   */
  answeredIn(lead: string, thread: string, at: number): boolean {
    if (thread === lead) return this.answeredSince(lead, at)
    const message = this.db
      .query(`SELECT 1 FROM messages WHERE thread_id = ? AND author = 'agent' AND created_at >= ? LIMIT 1`)
      .get(thread, new Date(at).toISOString())
    if (message) return true
    return !!this.db
      .query(
        'SELECT 1 FROM card_raisers r JOIN cards c ON c.id = r.card_id WHERE r.thread_id = ? AND c.thread_id = ? AND r.at >= ? LIMIT 1',
      )
      .get(lead, thread, at)
  }

  /** Did the thread's agent say anything (a message, a card, or a hand-off answer) at or after `at`? */
  answeredSince(threadId: string, at: number): boolean {
    const message = this.db
      .query(`SELECT 1 FROM messages WHERE thread_id = ? AND author = 'agent' AND created_at >= ? LIMIT 1`)
      .get(threadId, new Date(at).toISOString())
    if (message) return true
    if (this.db.query('SELECT 1 FROM card_raisers WHERE thread_id = ? AND at >= ? LIMIT 1').get(threadId, at))
      return true
    // A RESULT or BLOCK to main is the lead's answer to a hand-off TASK, though it is posted as a system row
    return leadAnsweredSince(this.db, threadId, at)
  }

  settleClaims(messageIds: readonly string[], now: number): void {
    const add = this.db.query('INSERT OR IGNORE INTO claim_settled(message_id, at) VALUES (?, ?)')
    // one commit for the lot: each commit waits for a full sync to the disk (sqlite-sync.ts)
    this.db.transaction(() => {
      for (const id of messageIds) add.run(id, now)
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
           AND message_id NOT IN (SELECT message_id FROM inbound_claims))`,
      )
      .run(cut)
    this.db.query('DELETE FROM inbound_claims WHERE at < ?').run(cut)
    this.db.query('DELETE FROM claim_settled WHERE at < ?').run(cut)
    this.db.query('DELETE FROM main_handover WHERE at < ?').run(cut)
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
  }
}
