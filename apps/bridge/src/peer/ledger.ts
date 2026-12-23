// Linked agents: what this bridge itself recorded about peer messages, in history.sqlite. The loop guard and the chain are read
// from here and nowhere else: a peer's own claims about a conversation count for nothing.
//   peer_messages  every message received (dir 'in') or accepted for sending (dir 'out'): id, peer, label, chain, in_reply_to
//   peer_outbox    the messages still to be delivered, or finished, with the exact body that is signed on every try
//   fleet_jobs     one row per fleet job, by its id (made by the sender of the TASK): who sent it, the thread it lives in, whether it
//                  was answered. The receiver's idempotency key (a TASK sent again is one job) and what a later status read looks up.
import type { Database } from 'bun:sqlite'
import { type FleetModeT, PEER_CHAIN_MAX, type PeerLabelT } from '@talos-app/protocol'
import type { Notification } from '../notify.ts'
import { addColumnIfMissing } from '../sqlite-add-column.ts'
import { INBOUND_CLAIMS_SCHEMA } from '../worker/inbound-claims-schema.ts'
import { isStatusBody } from './fleet-follower.ts'
import { landingMode, NARROWEST_FLEET_MODE } from './fleet-mode.ts'

const SCHEMA = `
${INBOUND_CLAIMS_SCHEMA}
CREATE TABLE IF NOT EXISTS peer_messages (
  id TEXT PRIMARY KEY,
  peer TEXT NOT NULL,
  dir TEXT NOT NULL,
  label TEXT,
  chain INTEGER NOT NULL,
  in_reply_to TEXT,
  at INTEGER NOT NULL,
  emitted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS peer_messages_day ON peer_messages(peer, dir, at);
CREATE TABLE IF NOT EXISTS peer_outbox (
  id TEXT PRIMARY KEY,
  peer TEXT NOT NULL,
  body TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL,
  address_approved_at INTEGER,
  next_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'pending',
  detail TEXT,
  url TEXT,
  job TEXT,
  thread TEXT
);
CREATE TABLE IF NOT EXISTS fleet_jobs (
  job TEXT NOT NULL,
  dir TEXT NOT NULL,
  peer TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  thread TEXT NOT NULL,
  label TEXT NOT NULL,
  at INTEGER NOT NULL,
  answered_at INTEGER,
  answer TEXT,
  answer_msg TEXT,
  PRIMARY KEY (job, dir)
);
CREATE TABLE IF NOT EXISTS fleet_spoke (
  msg_id TEXT PRIMARY KEY,
  peer TEXT NOT NULL,
  thread TEXT NOT NULL,
  chain INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fleet_spoke_thread_at ON fleet_spoke(thread, at DESC, chain DESC);
CREATE TABLE IF NOT EXISTS peer_state (
  peer TEXT PRIMARY KEY,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS peer_outbox_due ON peer_outbox(state, next_at);
`

/** How long a record is kept: a reply to a message older than this is refused as one that was never received. */
export const PEER_RECORD_KEEP_MS = 30 * 24 * 3600_000

export type PeerRecord = {
  id: string
  peer: string
  dir: 'in' | 'out'
  label: PeerLabelT | null
  chain: number
  in_reply_to: string | null
  at: number
  emitted: number
}
export type OutboxState = 'pending' | 'sent' | 'revoked' | 'refused' | 'gave_up'
export type OutboxRow = {
  id: string
  peer: string
  body: string
  label: PeerLabelT | null
  created_at: number
  address_approved_at: number | null
  next_at: number
  attempts: number
  state: OutboxState
  detail: string | null
  /** The address the message was queued for; null for one queued before this was kept (it goes to whatever is linked now). */
  url: string | null
  /** The fleet job this message is about (the id the sender made for the TASK); null for an ordinary linked-agent message. */
  job: string | null
  /** The thread that queued a fleet message: it must still be the fleet lead when the message goes out. */
  thread: string | null
}
/** `out`: this machine sent the TASK. `in`: it received the TASK. */
export type FleetJobDir = 'out' | 'in'
export type FleetJob = {
  job: string
  dir: FleetJobDir
  peer: string
  /** The id of the TASK message. */
  msg_id: string
  /** The fleet lead thread the job lives in. */
  thread: string
  label: PeerLabelT
  at: number
  /** When the RESULT or BLOCK was sent (dir `in`) or arrived (dir `out`); null while open. */
  answered_at: number | null
  /** `RESULT` or `BLOCK`. */
  answer: PeerLabelT | null
  /** The id of the RESULT or BLOCK queued for this job (dir `in`): set when queued, the job is answered once it is sent. */
  answer_msg: string | null
}

export const FLEET_HANDOVER_MS = 30 * 60_000
const handoverMinutes = FLEET_HANDOVER_MS / 60_000
export const FLEET_HANDOVER_WINDOW = `${handoverMinutes} minute${handoverMinutes === 1 ? '' : 's'}`

const UNHANDED = "dir = 'in' AND answered_at IS NULL AND answer_msg IS NULL AND handed_at IS NULL"

// Older leads only write a worker claim. Main's informational fallback still leaves a job waiting.
const NO_WORKER_CLAIM = `NOT EXISTS (SELECT 1 FROM inbound_claims
  WHERE message_id = fleet_jobs.msg_id AND claimed_by LIKE 'worker:%')`
const WAITING = `${UNHANDED} AND ${NO_WORKER_CLAIM}`
/** The jobs `waitingTasks` gives a lead, as a WHERE clause: its values are the thread and `waitingTaskSince(now)`. */
export const WAITING_TASK_SQL = `${WAITING} AND offered = 1 AND thread = ? AND at > ? AND notification IS NOT NULL`
export const waitingTaskSince = (now: number): number => now - FLEET_HANDOVER_MS

const REDELIVERED = `dir = 'in' AND offered = 1 AND handed_at IS NOT NULL AND answered_at IS NULL AND answer_msg IS NULL`

export class PeerLedger {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA)
    db.transaction(() => {
      const cols = db.query<{ name: string }, []>('PRAGMA table_info(fleet_jobs)').all()
      if (cols.some((c) => c.name === 'handed_at')) return
      db.exec('ALTER TABLE fleet_jobs ADD COLUMN handed_at INTEGER')
      db.exec('ALTER TABLE fleet_jobs ADD COLUMN notification TEXT')
      db.exec('ALTER TABLE fleet_jobs ADD COLUMN offered INTEGER NOT NULL DEFAULT 0')
      db.exec('ALTER TABLE fleet_jobs ADD COLUMN mode_limit TEXT')
      // Recover the original route and claims made by earlier bridges when they are still on file.
      const has = (table: string) => db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
      db.exec(`UPDATE fleet_jobs SET handed_at = (SELECT at FROM inbound_claims
        WHERE message_id = fleet_jobs.msg_id AND claimed_by LIKE 'worker:%') WHERE dir = 'in'`)
      if (has('worker_routes'))
        db.exec(`UPDATE fleet_jobs SET notification = (SELECT notification_json FROM worker_routes
        WHERE message_id = fleet_jobs.msg_id) WHERE ${WAITING}`)
      if (has('main_inbound'))
        db.exec(`UPDATE fleet_jobs SET notification = (SELECT notification FROM main_inbound
        WHERE message_key = json_array(fleet_jobs.thread, 'fleet', fleet_jobs.msg_id)) WHERE ${WAITING} AND notification IS NULL`)
      db.exec(`CREATE INDEX fleet_waiting ON fleet_jobs(at) WHERE ${UNHANDED}`)
    }).immediate()
    db.exec(`CREATE INDEX IF NOT EXISTS fleet_redelivered ON fleet_jobs(handed_at) WHERE ${REDELIVERED}`)
    addColumnIfMissing(db, 'peer_messages', 'row_posted', 'INTEGER NOT NULL DEFAULT 0')
    addColumnIfMissing(db, 'peer_outbox', 'address_approved_at', 'INTEGER')
    addColumnIfMissing(db, 'peer_outbox', 'url', 'TEXT')
    addColumnIfMissing(db, 'peer_outbox', 'job', 'TEXT')
    addColumnIfMissing(db, 'peer_outbox', 'thread', 'TEXT')
  }

  // ---- fleet jobs ------------------------------------------------------------------------------------------------------

  /** Records a job; false when this id and direction are already recorded (the TASK came again). */
  openJob(j: Omit<FleetJob, 'answered_at' | 'answer' | 'answer_msg'>): boolean {
    return (
      this.db
        .query(
          'INSERT OR IGNORE INTO fleet_jobs (job, dir, peer, msg_id, thread, label, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(j.job, j.dir, j.peer, j.msg_id, j.thread, j.label, j.at).changes > 0
    )
  }

  /** Open and retain the notification together. A replay may finish an interrupted arrival for the same TASK. */
  holdTask(
    task: Parameters<PeerLedger['openJob']>[0],
    note: Notification,
    limit: string | undefined,
    replay: boolean,
  ): boolean {
    return this.db
      .transaction(() => {
        if (!this.openJob(task) && !replay) return false
        return (
          this.db
            .query(`UPDATE fleet_jobs SET notification = COALESCE(notification, ?), mode_limit = COALESCE(mode_limit, ?)
        WHERE ${WAITING} AND job = ? AND msg_id = ? AND peer = ? AND thread = ?`)
            .run(JSON.stringify(note), limit ?? null, task.job, task.msg_id, task.peer, task.thread).changes === 1
        )
      })
      .immediate()
  }

  offerTasks(thread: string, now: number): string[] {
    return this.db
      .query<{ msg_id: string }, [string, number]>(
        `UPDATE fleet_jobs SET offered = 1 WHERE ${WAITING} AND thread = ? AND at > ? AND notification IS NOT NULL RETURNING msg_id`,
      )
      .all(thread, now - FLEET_HANDOVER_MS)
      .map((row) => row.msg_id)
  }

  waitingTasks(thread: string, now: number): Notification[] {
    return this.db
      .query<{ notification: string }, [string, number]>(
        `SELECT notification FROM fleet_jobs WHERE ${WAITING_TASK_SQL} ORDER BY at, job`,
      )
      .all(thread, waitingTaskSince(now))
      .map((r) => JSON.parse(r.notification) as Notification)
  }

  takeTask(job: string, thread: string, now: number, mode: FleetModeT | undefined, ceiling: FleetModeT): boolean {
    const held = this.db
      .query<{ mode_limit: string | null }, [string]>("SELECT mode_limit FROM fleet_jobs WHERE job = ? AND dir = 'in'")
      .get(job)
    if (!held || !landingMode(held.mode_limit ?? NARROWEST_FLEET_MODE, mode, ceiling).ok) return false
    const taken =
      this.db
        .query(`UPDATE fleet_jobs SET handed_at = ?, notification = NULL
      WHERE ${WAITING} AND job = ? AND thread = ? AND at > ?`)
        .run(now, job, thread, now - FLEET_HANDOVER_MS).changes === 1
    if (taken)
      this.db
        .query(
          `UPDATE fleet_spoke SET at = ? WHERE msg_id = (SELECT msg_id FROM fleet_jobs WHERE job = ? AND dir = 'in')`,
        )
        .run(now, job)
    return taken
  }

  /** Jobs picked up on reconnect whose lead still owes an answer. */
  redeliveredTasks(): (FleetJob & { handed_at: number })[] {
    return this.db.query<FleetJob & { handed_at: number }, []>(`SELECT * FROM fleet_jobs WHERE ${REDELIVERED}`).all()
  }

  expiredTasks(now: number): FleetJob[] {
    return this.db
      .query<FleetJob, [number]>(`SELECT * FROM fleet_jobs WHERE ${WAITING} AND at <= ?`)
      .all(now - FLEET_HANDOVER_MS)
  }

  nextHandoverDeadline(): number | undefined {
    const first = this.db
      .query<{ at: number }, []>(`SELECT at FROM fleet_jobs WHERE ${WAITING} ORDER BY at LIMIT 1`)
      .get()
    return first ? first.at + FLEET_HANDOVER_MS : undefined
  }

  job(job: string, dir: FleetJobDir): FleetJob | undefined {
    return (
      (this.db.query('SELECT * FROM fleet_jobs WHERE job = ? AND dir = ?').get(job, dir) as FleetJob | null) ??
      undefined
    )
  }

  /**
   * A fleet message reached the lead (or Main) here: counts as another session's words for the "nothing but the owner since his
   * words" checks, exactly as a lead's hand-off to Main does (worker/handoff.ts reads this table beside `handoffs`), and is the
   * chain a TASK sent while working on it continues from.
   */
  noteFleetSpoke(r: { msg_id: string; peer: string; thread: string; chain: number; at: number }): void {
    this.db
      .query('INSERT OR IGNORE INTO fleet_spoke (msg_id, peer, thread, chain, at) VALUES (?, ?, ?, ?, ?)')
      .run(r.msg_id, r.peer, r.thread, r.chain, r.at)
  }

  /** The latest fleet message that reached `thread` after `afterMs` (the owner's last words there), or undefined. */
  latestFleetSpoke(thread: string, afterMs: number): { chain: number; at: number } | undefined {
    return (
      (this.db
        .query('SELECT chain, at FROM fleet_spoke WHERE thread = ? AND at > ? ORDER BY at DESC, chain DESC LIMIT 1')
        .get(thread, afterMs) as { chain: number; at: number } | null) ?? undefined
    )
  }

  /**
   * Settles the jobs whose answer was queued: once the RESULT or BLOCK has reached the other machine (its outbox row is `sent`) the
   * job is answered; when it never will (refused, revoked, given up) the job is open again. Returns the ones reopened, with why.
   */
  settleAnswers(now: number): Array<{ job: FleetJob; why: string }> {
    const rows = this.db
      .query(
        `SELECT j.job AS job, o.state AS state, o.detail AS detail, o.label AS label FROM fleet_jobs j JOIN peer_outbox o ON o.id = j.answer_msg
         WHERE j.dir = 'in' AND j.answered_at IS NULL AND o.state != 'pending'`,
      )
      .all() as Array<{ job: string; state: OutboxState; detail: string | null; label: PeerLabelT }>
    const reopened: Array<{ job: FleetJob; why: string }> = []
    for (const r of rows) {
      if (r.state === 'sent') {
        this.db
          .query("UPDATE fleet_jobs SET answered_at = ?, answer = ?, notification = NULL WHERE job = ? AND dir = 'in'")
          .run(now, r.label, r.job)
        continue
      }
      this.db.query("UPDATE fleet_jobs SET answer_msg = NULL WHERE job = ? AND dir = 'in'").run(r.job)
      const job = this.job(r.job, 'in')
      if (job) reopened.push({ job, why: r.detail ?? r.state })
    }
    return reopened
  }

  /** Marks a job answered; false when it was already (the first answer stands). */
  answerJob(job: string, dir: FleetJobDir, answer: PeerLabelT, at: number): boolean {
    return (
      this.db
        .query(
          'UPDATE fleet_jobs SET answered_at = ?, answer = ?, notification = NULL WHERE job = ? AND dir = ? AND answered_at IS NULL',
        )
        .run(at, answer, job, dir).changes > 0
    )
  }

  /**
   * The oldest job `peer` sent this machine that was handed to the lead (and, when `thread` is given, to that thread) and has
   * no answer yet. A job still waiting in the ledger was never given to anyone, so an answer without a job id cannot mean it.
   */
  oldestOpenJobFrom(peer: string, thread?: string): FleetJob | undefined {
    return (
      (this.db
        .query(
          `SELECT * FROM fleet_jobs WHERE dir = 'in' AND peer = ? AND answered_at IS NULL AND answer_msg IS NULL AND handed_at IS NOT NULL${thread === undefined ? '' : ' AND thread = ?'} ORDER BY at, job LIMIT 1`,
        )
        .get(...(thread === undefined ? [peer] : [peer, thread])) as FleetJob | null) ?? undefined
    )
  }

  get(id: string): PeerRecord | undefined {
    return (this.db.query('SELECT * FROM peer_messages WHERE id = ?').get(id) as PeerRecord | null) ?? undefined
  }

  /** The record of message `id` when it has this direction and peer (a reply may only name a message of that exchange). */
  find(id: string, dir: 'in' | 'out', peer: string): PeerRecord | undefined {
    const r = this.get(id)
    return r && r.dir === dir && r.peer === peer ? r : undefined
  }

  /**
   * The job a received RESULT closes, when this install is its lead: the nearest TASK up the exchange is one this install sent to
   * that same peer with `peer_send`. `chain` is the furthest any message received or sent on the whole job has gone: counted from the
   * first message of the exchange, over every follow-up TASK and every branch. The sent ones count because the peer picks which message
   * its RESULT names: one that names the first TASK every time is itself never further than step 1. Undefined when it is not on
   * record as such, and for a fleet job (that one belongs to the fleet lead thread, and `fleet_send` opens its follow-up).
   */
  ownJobOf(result: PeerRecord): { chain: number } | undefined {
    const answered = (m: PeerRecord) =>
      m.in_reply_to ? this.find(m.in_reply_to, m.dir === 'in' ? 'out' : 'in', result.peer) : undefined
    let at = result
    // a reply is always at least one step further than what it answers, so an exchange is never longer than this
    for (let step = 0; step <= PEER_CHAIN_MAX && at.label !== 'TASK'; step++) {
      const up = answered(at)
      if (!up) return undefined
      at = up
    }
    if (at.label !== 'TASK' || at.dir !== 'out') return undefined
    if (this.db.query("SELECT 1 FROM fleet_jobs WHERE msg_id = ? AND dir = 'out'").get(at.id)) return undefined
    let first = at
    for (let step = 0; step <= PEER_CHAIN_MAX; step++) first = answered(first) ?? first
    return this.db
      .query(
        `WITH RECURSIVE exchange(id) AS (
           SELECT ? UNION SELECT m.id FROM peer_messages m JOIN exchange e ON m.in_reply_to = e.id WHERE m.peer = ?)
         SELECT MAX(chain) AS chain FROM peer_messages WHERE id IN (SELECT id FROM exchange)`,
      )
      .get(first.id, result.peer) as { chain: number }
  }

  /** Records a message; false when its id is already recorded. */
  record(r: Omit<PeerRecord, 'emitted'>): boolean {
    const res = this.db
      .query(
        'INSERT OR IGNORE INTO peer_messages (id, peer, dir, label, chain, in_reply_to, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(r.id, r.peer, r.dir, r.label, r.chain, r.in_reply_to, r.at)
    return res.changes > 0
  }

  /** Whether the owner's "From <peer>" row for this message was really posted (kept on disk: a restart does not post it again). */
  rowPosted(id: string): boolean {
    return (
      this.db.query<{ r: number }, [string]>('SELECT row_posted AS r FROM peer_messages WHERE id = ?').get(id)?.r === 1
    )
  }

  markRowPosted(id: string): void {
    this.db.query('UPDATE peer_messages SET row_posted = 1 WHERE id = ?').run(id)
  }

  markEmitted(id: string): void {
    this.db.query('UPDATE peer_messages SET emitted = 1 WHERE id = ?').run(id)
  }

  /**
   * The TASKs received since `since` (ms), oldest first, each with whether a reply to it was DELIVERED: a message this bridge
   * sent in reply (in_reply_to is the TASK's id) that the other relay took (outbox state `sent`). A reply still queued is not an answer.
   */
  tasksSince(since: number): Array<{ id: string; at: number; answered: boolean }> {
    const rows = this.db
      .query(
        `SELECT m.id AS id, m.at AS at, EXISTS (
           SELECT 1 FROM peer_messages o JOIN peer_outbox b ON b.id = o.id
           WHERE o.dir = 'out' AND o.in_reply_to = m.id AND b.state = 'sent') AS answered
         FROM peer_messages m WHERE m.dir = 'in' AND m.label = 'TASK' AND m.at >= ? ORDER BY m.at, m.id`,
      )
      .all(since) as Array<{ id: string; at: number; answered: number }>
    return rows.map((r) => ({ id: r.id, at: r.at, answered: r.answered === 1 }))
  }

  /** Messages accepted for sending to `peer` since `since` (the start of the UTC day). */
  sentSince(peer: string, since: number): number {
    return (
      this.db
        .query("SELECT COUNT(*) AS n FROM peer_messages WHERE peer = ? AND dir = 'out' AND at >= ?")
        .get(peer, since) as {
        n: number
      }
    ).n
  }

  /** Records the message and queues it in one write. */
  queue(
    rec: Omit<PeerRecord, 'emitted'>,
    body: string,
    url: string | null = null,
    fleet?: {
      job: string
      thread: string
      open?: Omit<FleetJob, 'answered_at' | 'answer' | 'answer_msg'>
      answers?: PeerLabelT
      /**
       * A refusal the bridge itself sends for a TASK it will not take (not the lead's answer): the row carries no job or thread, so
       * the outbox's fleet-lead check does not apply to it, and the job is recorded as answered at once, never open again.
       */
      refusal?: 'new' | 'replay'
    },
  ): boolean {
    return this.db.transaction(() => {
      if (fleet?.open) {
        const opened = this.openJob(fleet.open)
        if (!opened && fleet.refusal) {
          // A replay can refuse only its own still-unclaimed TASK. A handed-over job belongs to its worker.
          if (
            fleet.refusal !== 'replay' ||
            !this.db
              .query(`SELECT 1 FROM fleet_jobs WHERE ${WAITING} AND job = ? AND peer = ? AND msg_id = ?`)
              .get(fleet.job, rec.peer, rec.in_reply_to)
          )
            return false
        }
      }
      this.record(rec)
      this.db
        .query(
          'INSERT INTO peer_outbox (id, peer, body, label, created_at, next_at, url, job, thread) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          rec.id,
          rec.peer,
          body,
          rec.label,
          rec.at,
          rec.at,
          url,
          fleet?.refusal ? null : (fleet?.job ?? null),
          fleet?.refusal ? null : (fleet?.thread ?? null),
        )
      // the job record and the outbox row are one write: a job that was sent is always on file, and one on file was queued
      // a refused job is answered by this very row: never open for a later RESULT to attach to, never reopened by settleAnswers
      if (fleet?.refusal)
        this.db
          .query("UPDATE fleet_jobs SET answered_at = ?, answer = ?, notification = NULL WHERE job = ? AND dir = 'in'")
          .run(rec.at, rec.label, fleet.job)
      // an answer counts as given only once it is SENT (settleAnswers); until then the job holds it, so a second one is refused
      if (fleet?.answers)
        this.db.query("UPDATE fleet_jobs SET answer_msg = ? WHERE job = ? AND dir = 'in'").run(rec.id, fleet.job)
      return true
    })()
  }

  /**
   * Queues a message that is NOT recorded as one of this machine's sent messages and has no fleet job on its row: a job-status
   * request or report (fleet-follower.ts). It goes out by the same sender loop, but it neither counts toward the sender's daily
   * cap here nor takes part in a chain, and the lead-thread rule of a fleet message does not apply to it.
   */
  queueQuiet(r: { id: string; peer: string; at: number }, body: string, url: string | null): void {
    this.db
      .query(
        'INSERT INTO peer_outbox (id, peer, body, label, created_at, next_at, url) VALUES (?, ?, ?, NULL, ?, ?, ?)',
      )
      .run(r.id, r.peer, body, r.at, r.at, url)
  }

  /** Messages still waiting for `peer` that were queued for another address than `url`. */
  waitingElsewhere(peer: string, url: string): number {
    // job-status frames are the follower's own and invisible to the owner: they are not counted
    return (
      this.db
        .query("SELECT body FROM peer_outbox WHERE state = 'pending' AND peer = ? AND url IS NOT NULL AND url != ?")
        .all(peer, url) as Array<{ body: string }>
    ).filter((r) => !isStatusBody(r.body)).length
  }

  /** Pending rows for `peer` queued for another address than `url`, split into the owner's messages and job-status frames. */
  private elsewhere(peer: string, url: string): { mine: string[]; status: string[] } {
    const rows = this.db
      .query("SELECT id, body FROM peer_outbox WHERE state = 'pending' AND peer = ? AND url IS NOT NULL AND url != ?")
      .all(peer, url) as Array<{ id: string; body: string }>
    return {
      mine: rows.filter((r) => !isStatusBody(r.body)).map((r) => r.id),
      status: rows.filter((r) => isStatusBody(r.body)).map((r) => r.id),
    }
  }

  private refuseIds(ids: string[]): void {
    for (const id of ids) {
      this.db.query("UPDATE peer_outbox SET state = 'refused', detail = 'address_changed' WHERE id = ?").run(id)
    }
  }

  /**
   * The owner said yes: those messages are for `url` now, and due at once. Job-status frames written for the old address are
   * dropped instead (the follower asks again) and are not counted.
   */
  release(peer: string, url: string, now: number): number {
    const { mine, status } = this.elsewhere(peer, url)
    this.refuseIds(status)
    for (const id of mine) {
      this.db
        .query('UPDATE peer_outbox SET url = ?, address_approved_at = ?, next_at = ?, attempts = 0 WHERE id = ?')
        .run(url, now, now, id)
    }
    return mine.length
  }

  /** The owner said no: those messages are refused and never go. Returns how many of them were the owner's. */
  refuseElsewhere(peer: string, url: string): number {
    const { mine, status } = this.elsewhere(peer, url)
    this.refuseIds([...mine, ...status])
    return mine.length
  }

  due(now: number): OutboxRow[] {
    return this.db
      .query("SELECT * FROM peer_outbox WHERE state = 'pending' AND next_at <= ? ORDER BY created_at, id")
      .all(now) as OutboxRow[]
  }

  nextDueAt(): number | undefined {
    const r = this.db.query("SELECT MIN(next_at) AS t FROM peer_outbox WHERE state = 'pending'").get() as {
      t: number | null
    }
    return r.t ?? undefined
  }

  pendingFor(peer: string): OutboxRow[] {
    return this.db.query("SELECT * FROM peer_outbox WHERE state = 'pending' AND peer = ?").all(peer) as OutboxRow[]
  }

  /** The peer was removed here: what was still waiting for it is cancelled, so linking the same name again never sends it. */
  retirePending(peer: string): OutboxRow[] {
    return this.db.transaction(() => {
      const rows = this.pendingFor(peer)
      this.db
        .query("UPDATE peer_outbox SET state = 'revoked', detail = 'peer_removed' WHERE state = 'pending' AND peer = ?")
        .run(peer)
      return rows
    })()
  }

  /** Messages cancelled by a removal that the owner has not been told about yet (the bridge tells, then marks them). */
  removedUntold(): OutboxRow[] {
    return this.db
      .query("SELECT * FROM peer_outbox WHERE state = 'revoked' AND detail = 'peer_removed' ORDER BY created_at, id")
      .all() as OutboxRow[]
  }

  markRemovedTold(ids: string[]): void {
    for (const id of ids) this.db.query("UPDATE peer_outbox SET detail = 'peer_removed_told' WHERE id = ?").run(id)
  }

  /** Puts the mark back (the notice could not be posted): those rows are owed again. */
  markRemovedUntold(ids: string[]): void {
    for (const id of ids)
      this.db
        .query("UPDATE peer_outbox SET detail = 'peer_removed' WHERE id = ? AND detail = 'peer_removed_told'")
        .run(id)
  }

  outbox(id: string): OutboxRow | undefined {
    return (this.db.query('SELECT * FROM peer_outbox WHERE id = ?').get(id) as OutboxRow | null) ?? undefined
  }

  retryAt(id: string, at: number): void {
    this.db.query('UPDATE peer_outbox SET attempts = attempts + 1, next_at = ? WHERE id = ?').run(at, id)
  }

  finish(id: string, state: Exclude<OutboxState, 'pending'>, detail?: string): void {
    this.db
      .query('UPDATE peer_outbox SET state = ?, detail = ?, attempts = attempts + 1 WHERE id = ?')
      .run(state, detail ?? null, id)
  }

  /** The other install said its inbox is gone: nothing is sent to `peer` until `peer add` links it again. */
  setRevoked(peer: string, at: number): void {
    this.db.query('INSERT OR REPLACE INTO peer_state (peer, revoked_at) VALUES (?, ?)').run(peer, at)
  }

  clearRevoked(peer: string): void {
    this.db.query('DELETE FROM peer_state WHERE peer = ?').run(peer)
  }

  isRevoked(peer: string): boolean {
    return this.db.query('SELECT 1 FROM peer_state WHERE peer = ? AND revoked_at IS NOT NULL').get(peer) !== null
  }

  prune(now: number): void {
    const old = now - PEER_RECORD_KEEP_MS
    this.db.query('DELETE FROM peer_messages WHERE at < ?').run(old)
    // Keep the last chain even on a dormant thread: a new TASK continues it until the owner speaks.
    this.db
      .query(`
      DELETE FROM fleet_spoke WHERE at < ? AND rowid != (
        SELECT latest.rowid FROM fleet_spoke latest WHERE latest.thread = fleet_spoke.thread
        ORDER BY at DESC, chain DESC, rowid LIMIT 1
      )`)
      .run(old)
    this.db.query('DELETE FROM fleet_jobs WHERE at < ?').run(old)
    this.db.query("DELETE FROM peer_outbox WHERE state != 'pending' AND created_at < ?").run(old)
  }
}
