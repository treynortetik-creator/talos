// The saved list of a job's steps (#1688), in history.sqlite beside the `wake_me` notes, so it outlives a restart. At most one
// open job per thread (a unique index, so two calls at once cannot both start one). A finished step is a note, never a permission.
import type { Database } from 'bun:sqlite'
import type { Logger } from '../log.ts'

export type StepJobState = 'open' | 'done' | 'ended' | 'stopped'
/** `result` is the agent's one line about a finished step; a step without one is not finished. */
export type JobStep = { text: string; result?: string }
export type StepJobRow = {
  id: string
  thread_id: string
  name: string
  steps: JobStep[]
  state: StepJobState
  started_at: number
  /** When a step was last finished (or the job started, or ended). */
  changed_at: number
  /** How often it was picked up after a restart since then. */
  wakes: number
  /** 1: the owner pressed Stop while it was open. It is not picked up again until the agent finishes a step. */
  held: number
  /** When a start of the bridge first found it open at this step, so the step may have been cut off in the middle; 0 once a step is finished. */
  cut: number
}
type Raw = Omit<StepJobRow, 'steps'> & { steps: string }

const SCHEMA = `CREATE TABLE IF NOT EXISTS step_jobs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  name TEXT NOT NULL,
  steps TEXT NOT NULL,
  state TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  wakes INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  cut INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS step_jobs_open ON step_jobs(thread_id) WHERE state = 'open';`

/** An ended job is kept this long, so an agent that asks later hears that it was stopped. */
const KEEP_MS = 14 * 24 * 3600_000
/** A job ended in a step that was cut off still counts as cut off this long: closing it, or starting another, must not lift the rule. */
export const CUT_AFTER_END_MS = 24 * 3600_000

/** A step counts as cut off this long at most: a job nobody goes on with must not make the owner answer for good. */
export const CUT_MAX_MS = 7 * 24 * 3600_000

/** The steps as saved, or why they cannot be read: fixed words, as the parser's message can quote the steps. */
function stepsOf(json: string): JobStep[] | 'not JSON' | 'not a list of steps' {
  try {
    const v = JSON.parse(json) as unknown
    const ok = Array.isArray(v) && v.length > 0 && v.every((s) => typeof (s as JobStep | null)?.text === 'string')
    return ok ? (v as JobStep[]) : 'not a list of steps'
  } catch {
    return 'not JSON'
  }
}

const COLUMNS = ['id', 'thread_id', 'name', 'steps', 'state', 'started_at', 'changed_at', 'wakes', 'held', 'cut']

/** A column an existing table lacks (a build in between made it). Such a table is left exactly as it is. */
function missingColumn(db: Database): string | undefined {
  const have = db.query("SELECT name FROM pragma_table_info('step_jobs')").all() as { name: string }[]
  return have.length ? COLUMNS.find((c) => !have.some((h) => h.name === c)) : undefined
}

/** The kv row the live bridge sets while it runs without jobs: it could not mark what its restart cut off. */
export const STEP_JOBS_OFF_KEY = 'step_jobs_off'

/**
 * The threads whose job was cut off in a step that nobody has finished since. A plain read of the shared database, for a thread session's
 * own process too; a database the live bridge never made the table in has no job. `undefined`: it cannot be told (jobs are off), so
 * the caller takes every thread as possibly cut off.
 */
export function cutOffThreads(db: Database, now: number): string[] | undefined {
  try {
    if (missingColumn(db) || db.query("SELECT 1 FROM kv WHERE key = ? AND value != ''").get(STEP_JOBS_OFF_KEY))
      return undefined
    const rows = db
      .query("SELECT DISTINCT thread_id FROM step_jobs WHERE cut > ? AND (state = 'open' OR changed_at > ?)")
      .all(now - CUT_MAX_MS, now - CUT_AFTER_END_MS) as { thread_id: string }[]
    return rows.map((r) => r.thread_id)
  } catch (e) {
    if (/no such table/i.test((e as Error).message)) return []
    throw e
  }
}

export class StepJobStore {
  constructor(
    private readonly db: Database,
    private readonly log: Pick<Logger, 'warn'>,
  ) {
    const gap = missingColumn(db) // before the schema, which would add its index to the table
    if (gap) throw new Error(`step_jobs has no column ${gap}`)
    db.exec(SCHEMA)
  }

  /** A row whose steps cannot be read is no job: it is closed with one log line, so it neither breaks the status nor blocks a new job. */
  private read(r: Raw | null): StepJobRow | undefined {
    if (!r) return undefined
    const steps = stepsOf(r.steps)
    if (typeof steps !== 'string') return { ...r, steps }
    if (r.state === 'open') {
      this.log.warn('a saved job could not be read; closed', { job: r.id, why: steps })
      this.end(r.id, 'ended', r.changed_at)
    }
    return undefined
  }

  /** False when the thread already has an open job (nothing is written). */
  add(job: Pick<StepJobRow, 'id' | 'thread_id' | 'name' | 'steps'>, now: number): boolean {
    this.db.query("DELETE FROM step_jobs WHERE state != 'open' AND changed_at < ?").run(now - KEEP_MS)
    const r = this.db
      .query(
        `INSERT OR IGNORE INTO step_jobs (id, thread_id, name, steps, state, started_at, changed_at)
         VALUES (?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(job.id, job.thread_id, job.name, JSON.stringify(job.steps), now, now)
    return r.changes === 1
  }

  get(id: string): StepJobRow | undefined {
    return this.read(this.db.query('SELECT * FROM step_jobs WHERE id = ?').get(id) as Raw | null)
  }

  open(thread: string): StepJobRow | undefined {
    return this.read(
      this.db.query("SELECT * FROM step_jobs WHERE thread_id = ? AND state = 'open'").get(thread) as Raw | null,
    )
  }

  /** The thread's newest job, whatever became of it. */
  latest(thread: string): StepJobRow | undefined {
    return this.read(
      this.db
        .query('SELECT * FROM step_jobs WHERE thread_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
        .get(thread) as Raw | null,
    )
  }

  allOpen(): StepJobRow[] {
    const rows = this.db.query("SELECT * FROM step_jobs WHERE state = 'open' ORDER BY started_at, id").all() as Raw[]
    return rows.flatMap((r) => this.read(r) ?? [])
  }

  /** Writes the steps of a job that is still open; false when it was ended meanwhile. */
  setSteps(id: string, steps: JobStep[], state: 'open' | 'done', now: number): boolean {
    const r = this.db
      .query(
        "UPDATE step_jobs SET steps = ?, state = ?, changed_at = ?, wakes = 0, held = 0, cut = 0 WHERE id = ? AND state = 'open'",
      )
      .run(JSON.stringify(steps), state, now, id)
    return r.changes === 1
  }

  /** Another plan for a job that is still open. No step was finished by that: a step a restart cut off, and the owner's Stop, stay on record. */
  changeSteps(id: string, steps: JobStep[]): boolean {
    return (
      this.db.query("UPDATE step_jobs SET steps = ? WHERE id = ? AND state = 'open'").run(JSON.stringify(steps), id)
        .changes === 1
    )
  }

  /** Ends an open job for good; false when it was not open. */
  end(id: string, state: 'ended' | 'stopped', now: number): boolean {
    return (
      this.db
        .query("UPDATE step_jobs SET state = ?, changed_at = ? WHERE id = ? AND state = 'open'")
        .run(state, now, id).changes === 1
    )
  }

  /** The owner stopped the session that has this job. */
  hold(id: string) {
    this.db.query('UPDATE step_jobs SET held = 1 WHERE id = ?').run(id)
  }

  /** The bridge has just started: every open job may have been cut off in the step it is at. */
  markCut(now: number) {
    this.db.query("UPDATE step_jobs SET cut = ? WHERE state = 'open' AND cut = 0").run(now)
  }

  countWake(id: string) {
    this.db.query('UPDATE step_jobs SET wakes = wakes + 1 WHERE id = ?').run(id)
  }

  /**
   * What the cards raised in the job's thread since it started say (the ledger's own rows, only read): is one still waiting for the owner,
   * did the newest one run out during this step, which were answered with nobody saying since how it went, and which ended as failed.
   */
  cards(job: StepJobRow): { waiting: boolean; ranOut: boolean; unreported: string[]; failed: string[] } {
    const rows = this.db
      .query('SELECT id, state, created_at FROM cards WHERE thread_id = ? AND created_at >= ? ORDER BY created_at')
      .all(job.thread_id, new Date(job.started_at).toISOString()) as { id: string; state: string; created_at: string }[]
    const last = rows.at(-1)
    return {
      waiting: rows.some((r) => r.state === 'pending'),
      ranOut: last?.state === 'expired' && Date.parse(last.created_at) >= job.changed_at,
      unreported: rows.filter((r) => r.state === 'resolved').map((r) => r.id),
      failed: rows.filter((r) => r.state === 'failed').map((r) => r.id),
    }
  }
}
