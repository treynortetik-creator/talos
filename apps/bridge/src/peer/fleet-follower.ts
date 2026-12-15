// The fleet job follower. A fleet_send TASK is a job whose id is also the far machine's idempotency key (fleet-arrival.ts keeps one
// job per id). Until the job is answered, the sending bridge follows it: it asks the far machine, now and then, what it knows of its
// jobs, over the same signed peer route. The ask is ONE read-only frame per MACHINE (`kind=fleet_status`, packages/protocol peer.ts):
// a request lists the open jobs to that machine (`jobs`, at most 20) and the report carries one state per job (`job_states`). The
// relay counts every frame against the link's daily cap, so the asking is paced per machine, not per job: the first ask 5 minutes
// after the first open job, the next 30 minutes later, then every 3 hours, at most 8 a UTC day, and `fleet_status` may ask for news
// at most every 10 minutes. The follower keeps what it learned in the same database as the rest of the peer records, so it survives
// a restart, and it rebuilds its list from the jobs on file.
//
// An unreachable far machine is "no news": the ask is dropped after a short while and made again later. A machine that has not
// answered 3 asks in a row (an older Talos that drops or refuses the frame, or a link the far side has not marked fleet) is not asked
// any more (no_status); the jobs just wait for their RESULT, and any later report or RESULT from it asks again. Only a final refusal
// ends a follow with a reason: the link was revoked or is not a fleet link any more, the task was refused or given up before it left,
// the far machine says twice that it has no such job, the sending thread is no longer the fleet lead, or 7 days. `fleetStatusText`
// is what the `fleet_status` tool says.
import type { Database } from 'bun:sqlite'
import {
  FLEET_STATUS_JOBS_MAX,
  FleetJobState,
  type FleetJobStateT,
  newPeerMessageId,
  PEER_KIND_FLEET_STATUS,
  type PeerMessageT,
  parsePeerMessage,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import type { FleetJob, OutboxRow, PeerLedger } from './ledger.ts'

const MIN = 60_000
const DAY_MS = 24 * 3600_000
/** The gap before the first ask (from the first open job), then after the first ask, then after every later one. */
const FIRST_ASK_MS = 5 * MIN
const SECOND_ASK_MS = 30 * MIN
const LATER_ASK_MS = 3 * 3600_000
/** At most this many asks to one machine in a UTC day, however they were triggered (each costs a frame on both sides of the cap). */
const ASKS_PER_DAY = 8
/** `fleet_status` may bring an ask forward for a machine at most this often. */
const DEMAND_GAP_MS = 10 * MIN
/** An ask the sender could not get out in this time is dropped as "no news" (the next one is made later), never retried for a day. */
const ASK_TTL_MS = 10 * MIN
/** This many asks in a row with no report from the machine: it is not asked any more. */
const UNANSWERED_MAX = 3
/** A job with no answer after this long stops being followed. */
const FOLLOW_MAX_MS = 7 * DAY_MS
/** Two reports of "no such job" in a row end the follow: one alone may be a TASK still on its way. */
const UNKNOWN_STRIKES = 2
/** The timer never asks to be woken sooner than this after "now", whatever a stale row says. */
const WAKE_FLOOR_MS = MIN
const SENDER_NAME = 'linked'

const SCHEMA = `
DROP TABLE IF EXISTS fleet_follow;
CREATE TABLE IF NOT EXISTS fleet_follow_job (
  job TEXT PRIMARY KEY,
  peer TEXT NOT NULL,
  thread TEXT NOT NULL,
  far TEXT,
  far_at INTEGER,
  far_sent_at INTEGER,
  why TEXT,
  ended_at INTEGER,
  unknown_n INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS fleet_follow_peer (
  peer TEXT PRIMARY KEY,
  ask_id TEXT,
  next_at INTEGER NOT NULL,
  asks INTEGER NOT NULL DEFAULT 0,
  day INTEGER NOT NULL DEFAULT 0,
  day_asks INTEGER NOT NULL DEFAULT 0,
  unanswered INTEGER NOT NULL DEFAULT 0,
  no_status INTEGER NOT NULL DEFAULT 0,
  demand_at INTEGER,
  want_at INTEGER
);
`

type FollowRow = {
  job: string
  peer: string
  thread: string
  far: FleetJobStateT | null
  far_at: number | null
  /** When the far machine wrote the report that the `far` state came from (its own clock); an older report never replaces it. */
  far_sent_at: number | null
  why: string | null
  ended_at: number | null
  unknown_n: number
}
type PeerRow = {
  peer: string
  ask_id: string | null
  next_at: number
  asks: number
  day: number
  day_asks: number
  unanswered: number
  no_status: number
  demand_at: number | null
  want_at: number | null
}

/** What the follower says of one job. */
export type FollowState = 'queued' | 'at far side' | 'running' | 'answered' | 'failed'

/** The refusals of the sender that no later ask can change. Anything else a refused ask says only means the far side cannot report. */
const FINAL_REFUSALS = ['needs_relink', 'not_fleet', 'not_linked', 'blocked_address']

const gapAfter = (asks: number): number => (asks <= 1 ? SECOND_ASK_MS : LATER_ASK_MS)
const dayOf = (t: number): number => Math.floor(t / DAY_MS)

export type FollowerDeps = {
  db: Database
  ledger: PeerLedger
  now: () => number
  /** The configured link of a machine (its address, and whether it is a fleet link), read fresh. */
  peer: (name: string) => { url: string; fleet?: true | undefined } | undefined
  /** The thread that is the fleet lead now, read fresh (undefined when there is none). */
  lead: () => string | undefined
  log: { warn(msg: string, extra?: Record<string, unknown>): void }
}

export class FleetFollower {
  constructor(private readonly d: FollowerDeps) {
    d.db.exec(SCHEMA)
    // a database from before the report time was kept (fresh ones have the column from SCHEMA): added once; old rows have none, so
    // their next report counts. Two starters (the bridge and a worker) can race here: the loser's "duplicate column" is a success.
    const cols = d.db.query('PRAGMA table_info(fleet_follow_job)').all() as Array<{ name: string }>
    if (!cols.some((c) => c.name === 'far_sent_at')) {
      try {
        d.db.exec('ALTER TABLE fleet_follow_job ADD COLUMN far_sent_at INTEGER')
      } catch (e) {
        if (!/duplicate column name: far_sent_at/.test((e as Error).message)) throw e
      }
    }
  }

  now(): number {
    return this.d.now()
  }

  private rows(): FollowRow[] {
    return this.d.db.query('SELECT * FROM fleet_follow_job WHERE ended_at IS NULL ORDER BY job').all() as FollowRow[]
  }

  private end(job: string, why: string | null, now: number): void {
    this.d.db.query('UPDATE fleet_follow_job SET ended_at = ?, why = ? WHERE job = ?').run(now, why, job)
  }

  private peerRow(peer: string): PeerRow | undefined {
    return (this.d.db.query('SELECT * FROM fleet_follow_peer WHERE peer = ?').get(peer) as PeerRow | null) ?? undefined
  }

  /** A machine that answered (a report, or the RESULT of a job) is asked again, and its count of unanswered asks starts over. */
  private heard(peer: string): void {
    this.d.db.query('UPDATE fleet_follow_peer SET unanswered = 0, no_status = 0 WHERE peer = ?').run(peer)
  }

  /** Follows every job this machine sent that has no answer: the jobs on file are the list, so a restart loses nothing. Returns asks queued. */
  tick(now: number): number {
    const db = this.d.db
    db.query(
      "INSERT OR IGNORE INTO fleet_follow_job (job, peer, thread) SELECT job, peer, thread FROM fleet_jobs WHERE dir = 'out' AND answered_at IS NULL",
    ).run()
    db.query("DELETE FROM fleet_follow_job WHERE job NOT IN (SELECT job FROM fleet_jobs WHERE dir = 'out')").run()
    for (const f of this.rows()) {
      try {
        this.check(f, now)
      } catch (e) {
        this.d.log.warn('fleet follow step failed', { error: (e as Error).message })
      }
    }
    const open = new Set(this.rows().map((f) => f.peer))
    // Once the last job ends, restart the polling schedule for the next job. Keep the machine's daily and demand budgets.
    const idlePeers = 'next_at != 0 AND peer NOT IN (SELECT peer FROM fleet_follow_job WHERE ended_at IS NULL)'
    db.transaction(() => {
      db.query(
        `UPDATE peer_outbox SET state = 'gave_up', detail = 'no_news' WHERE state = 'pending'
         AND id IN (SELECT ask_id FROM fleet_follow_peer WHERE ${idlePeers})`,
      ).run()
      db.query(
        `UPDATE fleet_follow_peer SET next_at = 0, ask_id = NULL, asks = 0, unanswered = 0, no_status = 0, want_at = NULL
         WHERE ${idlePeers}`,
      ).run()
    })()
    db.query('DELETE FROM fleet_follow_peer WHERE next_at = 0 AND day < ? AND COALESCE(demand_at, 0) <= ?').run(
      dayOf(now),
      now - DEMAND_GAP_MS,
    )
    let queued = 0
    for (const peer of open) {
      try {
        if (this.stepPeer(peer, now)) queued++
      } catch (e) {
        this.d.log.warn('fleet follow step failed', { error: (e as Error).message })
      }
    }
    return queued
  }

  /** The end conditions of one job (nothing here asks anything). */
  private check(f: FollowRow, now: number): void {
    const job = this.d.ledger.job(f.job, 'out')
    if (!job) return
    if (job.answered_at !== null) {
      this.end(f.job, null, now)
      this.heard(f.peer) // a RESULT or BLOCK came from it: it can speak
      return
    }
    if (this.d.lead() !== job.thread) {
      this.end(f.job, 'the thread that sent it is no longer the fleet lead', now)
      return
    }
    const cfg = this.d.peer(f.peer)
    if (!cfg) {
      this.end(f.job, `${f.peer} is no longer linked`, now)
      return
    }
    if (cfg.fleet !== true) {
      this.end(f.job, `the link to ${f.peer} is not a fleet link any more`, now)
      return
    }
    if (this.d.ledger.isRevoked(f.peer)) {
      this.end(f.job, `${f.peer} no longer accepts messages (the link was revoked)`, now)
      return
    }
    if (now - job.at > FOLLOW_MAX_MS) {
      this.end(f.job, 'no answer after 7 days', now)
      return
    }
    const task = this.d.ledger.outbox(job.msg_id)
    if (task && task.state !== 'pending' && task.state !== 'sent')
      this.end(f.job, `the task did not reach ${f.peer} (${task.detail ?? task.state})`, now)
  }

  /** The jobs of one machine that can be asked about now: open, their TASK out, and no answer known to be on its way. Oldest news first, at most 20. */
  private askable(peer: string): FollowRow[] {
    const out: FollowRow[] = []
    const rows = this.d.db
      .query(
        'SELECT * FROM fleet_follow_job WHERE ended_at IS NULL AND peer = ? ORDER BY far_at IS NOT NULL, far_at, job',
      )
      .all(peer) as FollowRow[]
    for (const f of rows) {
      if (f.far === 'answered' || f.far === 'blocked') continue // its answer is on the way: nothing to ask
      const job = this.d.ledger.job(f.job, 'out')
      if (!job || job.answered_at !== null) continue
      const task = this.d.ledger.outbox(job.msg_id)
      if (task && task.state !== 'sent') continue
      out.push(f)
      if (out.length === FLEET_STATUS_JOBS_MAX) break
    }
    return out
  }

  /** One machine with open jobs. True when an ask was queued. */
  private stepPeer(peer: string, now: number): boolean {
    const db = this.d.db
    const first = db
      .query(
        "SELECT MIN(j.at) AS at FROM fleet_follow_job f JOIN fleet_jobs j ON j.job = f.job AND j.dir = 'out' WHERE f.peer = ? AND f.ended_at IS NULL",
      )
      .get(peer) as { at: number | null }
    db.query(
      'INSERT INTO fleet_follow_peer (peer, next_at) VALUES (?, ?) ON CONFLICT(peer) DO UPDATE SET next_at = excluded.next_at WHERE next_at = 0',
    ).run(peer, (first.at ?? now) + FIRST_ASK_MS)
    let p = this.peerRow(peer) as PeerRow
    if (p.ask_id !== null) {
      const ask = this.d.ledger.outbox(p.ask_id)
      if (ask?.state === 'pending') {
        if (now - ask.created_at <= ASK_TTL_MS) return false
        this.d.ledger.finish(ask.id, 'gave_up', 'no_news') // unreachable: no news, not an error
      }
      db.query('UPDATE fleet_follow_peer SET ask_id = NULL WHERE peer = ?').run(peer)
      const state = ask?.state ?? 'gave_up'
      if (state === 'revoked')
        return this.failPeer(peer, `${peer} no longer accepts messages (the link was revoked)`, now)
      if (state === 'refused' && ask?.detail && FINAL_REFUSALS.includes(ask.detail))
        return this.failPeer(peer, `the link to ${peer} refuses messages (${ask.detail})`, now)
      // any other refusal (an older Talos that does not know the frame) or a drop: no news, and counted in `unanswered`
      p = this.peerRow(peer) as PeerRow
    }
    const cfg = this.d.peer(peer)
    const jobs = this.askable(peer)
    if (!cfg || p.no_status !== 0 || jobs.length === 0) {
      if (p.want_at !== null) db.query('UPDATE fleet_follow_peer SET want_at = NULL WHERE peer = ?').run(peer)
      return false
    }
    if (p.unanswered >= UNANSWERED_MAX) {
      db.query('UPDATE fleet_follow_peer SET no_status = 1, want_at = NULL WHERE peer = ?').run(peer)
      return false
    }
    const today = dayOf(now)
    const spent = p.day === today ? p.day_asks : 0
    if (spent >= ASKS_PER_DAY) {
      db.query('UPDATE fleet_follow_peer SET want_at = NULL, next_at = MAX(next_at, ?) WHERE peer = ?').run(
        (today + 1) * DAY_MS,
        peer,
      )
      return false
    }
    if (p.want_at === null && now < p.next_at) return false
    this.ask(p, jobs, cfg.url, now, spent)
    return true
  }

  private failPeer(peer: string, why: string, now: number): false {
    for (const f of this.rows()) if (f.peer === peer) this.end(f.job, why, now)
    return false
  }

  private ask(p: PeerRow, jobs: FollowRow[], url: string, now: number, spent: number): void {
    const id = newPeerMessageId()
    const body = statusBody({ id, now, jobs: jobs.map((f) => f.job) })
    if (!body) return
    this.d.ledger.queueQuiet({ id, peer: p.peer, at: now }, body, url)
    this.d.db
      .query(
        'UPDATE fleet_follow_peer SET ask_id = ?, asks = ?, day = ?, day_asks = ?, unanswered = unanswered + 1, want_at = NULL, next_at = ? WHERE peer = ?',
      )
      .run(id, p.asks + 1, dayOf(now), spent + 1, now + gapAfter(p.asks + 1), p.peer)
  }

  /**
   * `fleet_status` asks for news: each machine with a job open and no ask out is asked at the next pass of the loop, but a machine
   * is brought forward at most every 10 minutes, and the day's budget still holds. Returns the machines it will ask.
   */
  demand(now: number, machine?: string): string[] {
    const db = this.d.db
    const out: string[] = []
    for (const p of db.query('SELECT * FROM fleet_follow_peer WHERE next_at != 0 ORDER BY peer').all() as PeerRow[]) {
      if (machine !== undefined && p.peer !== machine) continue
      if (p.ask_id !== null || p.no_status !== 0) continue
      if (p.unanswered >= UNANSWERED_MAX || (p.day === dayOf(now) && p.day_asks >= ASKS_PER_DAY)) continue
      if (this.askable(p.peer).length === 0) continue
      if (p.demand_at !== null && now - p.demand_at < DEMAND_GAP_MS) continue
      db.query('UPDATE fleet_follow_peer SET want_at = ?, demand_at = ? WHERE peer = ?').run(now, now, p.peer)
      out.push(p.peer)
    }
    return out
  }

  /**
   * When the follower next has something to do (an ask due, or an ask to drop), or undefined when it has nothing to wake for. Never
   * a time at or before now: a follow that cannot act yet (its TASK still waiting to go, a machine that is not asked any more) says
   * nothing, because the sender loop already wakes for the TASK's own retry; one that is due has just been dealt with.
   */
  nextAt(): number | undefined {
    const now = this.d.now()
    let at: number | undefined
    const wake = (t: number): void => {
      const when = t <= now ? now + WAKE_FLOOR_MS : t
      at = at === undefined ? when : Math.min(at, when)
    }
    for (const p of this.d.db.query('SELECT * FROM fleet_follow_peer').all() as PeerRow[]) {
      if (p.next_at === 0 || p.no_status !== 0) continue
      if (p.ask_id !== null) {
        const ask = this.d.ledger.outbox(p.ask_id)
        wake(ask?.state === 'pending' ? ask.created_at + ASK_TTL_MS + 1 : now)
        continue
      }
      if (this.askable(p.peer).length === 0) continue
      const spent = p.day === dayOf(now) ? p.day_asks : 0
      wake(spent >= ASKS_PER_DAY ? Math.max(p.next_at, (dayOf(now) + 1) * DAY_MS) : p.next_at)
    }
    return at
  }

  /**
   * The far machine's report: each state is kept, and two "no such job" for a job in a row end its follow. An entry for a job this
   * machine did not send that machine, or with a state this version does not know, is skipped; the rest of the report still counts.
   */
  onReport(peer: string, msg: PeerMessageT, now: number): void {
    if (msg.job_states === undefined) return
    this.heard(peer)
    const sentAt = Number.isFinite(Date.parse(msg.sent_at)) ? Date.parse(msg.sent_at) : null
    for (const e of msg.job_states) {
      const state = FleetJobState.safeParse(e.state)
      if (!state.success) continue
      const mine = this.d.ledger.job(e.job, 'out')
      if (!mine || mine.peer !== peer) continue
      const f = this.d.db.query('SELECT * FROM fleet_follow_job WHERE job = ?').get(e.job) as FollowRow | null
      if (!f || f.ended_at !== null) continue
      // a report that was delayed on the way can arrive after a newer one: it says nothing new about the job
      if (f.far_sent_at !== null && sentAt !== null && sentAt < f.far_sent_at) continue
      const unknown = state.data === 'unknown' ? f.unknown_n + 1 : 0
      this.d.db
        .query('UPDATE fleet_follow_job SET far = ?, far_at = ?, far_sent_at = ?, unknown_n = ? WHERE job = ?')
        .run(state.data, now, sentAt ?? f.far_sent_at, unknown, e.job)
      if (unknown >= UNKNOWN_STRIKES) this.end(e.job, `${peer} has no job with this id`, now)
    }
  }

  /** One row per job this machine sent, newest last, optionally of one machine. */
  view(machine?: string): Array<{ job: FleetJob; state: FollowState; why: string | null; far: string | null }> {
    const jobs = this.d.db.query("SELECT * FROM fleet_jobs WHERE dir = 'out' ORDER BY at, job").all() as FleetJob[]
    const out: ReturnType<FleetFollower['view']> = []
    for (const job of jobs) {
      if (machine !== undefined && job.peer !== machine) continue
      const f = this.d.db.query('SELECT * FROM fleet_follow_job WHERE job = ?').get(job.job) as FollowRow | null
      const task: OutboxRow | undefined = this.d.ledger.outbox(job.msg_id)
      let state: FollowState
      let why: string | null = null
      if (job.answered_at !== null) {
        state = 'answered'
        why = job.answer
      } else if (f?.ended_at != null && f.why !== null) {
        state = 'failed'
        why = f.why
      } else if (task?.state === 'pending' || (task === undefined && f === null)) state = 'queued'
      else if (f?.far === 'held') state = 'running'
      else {
        state = 'at far side'
        if (f?.far === 'answered' || f?.far === 'blocked')
          why = 'it has sent its answer; the answer has not arrived here yet'
      }
      out.push({ job, state, why, far: f?.far ?? null })
    }
    return out
  }
}

/** The signed body of a request (`jobs`) or a report (`states`). Null if it does not parse, which would be a bug here. */
function statusBody(a: {
  id: string
  now: number
  jobs?: string[]
  states?: Array<{ job: string; state: FleetJobStateT }>
}): string | null {
  const parsed = parsePeerMessage({
    v: 1,
    id: a.id,
    from: SENDER_NAME,
    text: a.states === undefined ? 'job status?' : 'job status',
    chain: 0,
    from_peer_task: false,
    sent_at: new Date(a.now).toISOString(),
    kind: PEER_KIND_FLEET_STATUS,
    ...(a.states === undefined ? { jobs: a.jobs } : { job_states: a.states }),
  })
  return parsed.success ? JSON.stringify(parsed.data) : null
}

/** True for the stored body of a job-status frame (a request or a report): the sender loop says nothing to the owner of its refusal. */
export function isStatusBody(body: string): boolean {
  try {
    return (JSON.parse(body) as { kind?: unknown }).kind === PEER_KIND_FLEET_STATUS
  } catch {
    return false
  }
}

/** What this machine tells about a job another machine sent it. Never reads or says anything of a job of a third machine. */
export function reportState(ledger: PeerLedger, peer: string, job: string): FleetJobStateT {
  const j = ledger.job(job, 'in')
  if (!j || j.peer !== peer) return 'unknown'
  if (j.answered_at === null) return 'held'
  return j.answer === 'BLOCK' ? 'blocked' : 'answered'
}

/**
 * A job-status frame arrived (`kind=fleet_status`) over a link. A request is answered with one report for all its jobs, queued to the same machine;
 * a report goes to the follower. Only over a link this machine marked fleet; anything else is dropped, quietly (it carries no words
 * and shows nothing to the owner).
 */
export function landFleetStatus(
  ctx: BridgeContext,
  svc: { ledger: PeerLedger; follower: FleetFollower; drain(): Promise<void> },
  a: { peer: string; msg: PeerMessageT },
): void {
  const { peer, msg } = a
  ctx.config.refresh()
  const cfg = ctx.config.config.peers.find((p) => p.name === peer)
  if (cfg?.fleet !== true) return
  const now = svc.follower.now() // the sender loop's own clock: the row is due by the time the loop reads
  if (msg.job_states !== undefined) {
    svc.follower.onReport(peer, msg, now)
    return
  }
  if (msg.jobs === undefined || svc.ledger.isRevoked(peer)) return
  const id = newPeerMessageId()
  const states = [...new Set(msg.jobs)].map((job) => ({ job, state: reportState(svc.ledger, peer, job) }))
  const body = statusBody({ id, now, states })
  if (!body) return
  svc.ledger.queueQuiet({ id, peer, at: now }, body, cfg.url)
  void svc.drain()
}

/** The words of the `fleet_status` tool: the follower's view of every job this machine sent, per machine. */
export function fleetStatusText(follower: FleetFollower, machine?: string): string {
  const rows = follower.view(machine)
  if (rows.length === 0) return machine ? `No fleet jobs sent to ${machine}.` : 'No fleet jobs sent.'
  const by = new Map<string, typeof rows>()
  for (const r of rows) by.set(r.job.peer, [...(by.get(r.job.peer) ?? []), r])
  const lines: string[] = []
  for (const [peer, list] of by) {
    lines.push(`${peer}:`)
    for (const r of list)
      lines.push(
        `  job ${r.job.job} (sent ${new Date(r.job.at).toISOString()}): ${r.state}${r.why ? ` (${r.why})` : ''}`,
      )
  }
  return lines.join('\n')
}
