// The fleet job follower (peer/fleet-follower.ts) on a real ledger and a real SQLite file: it asks each machine, in one frame for all
// its open jobs, until the jobs are answered, survives a restart (a new follower and ledger over the same file), reads an
// unreachable machine as no news, keeps to a daily budget, and ends only on a final refusal. The sender loop is played by the test:
// it marks the ask rows sent, given up or refused. The far side's own answer is the real `landFleetStatus` on a second ledger.

import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type FleetJobStateT,
  newFleetJobId,
  newPeerMessageId,
  PEER_KIND_FLEET_STATUS,
  type PeerMessageT,
  parsePeerMessage,
} from '@talos-app/protocol'
import { FleetFollower, reportState } from '../../src/peer/fleet-follower.ts'
import { PEER_RECORD_KEEP_MS, PeerLedger } from '../../src/peer/ledger.ts'
import { applySqliteTestSeam } from '../../src/sqlite-test-seam.ts'

const MIN = 60_000
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Rig = {
  db: Database
  ledger: PeerLedger
  follower: FleetFollower
  now: { t: number }
  cfg: Record<string, unknown>
  /** The thread that is the fleet lead (the test can change it). */
  lead: { id: string | undefined }
}
/** A file database opened as the bridge opens its own (WAL, then the test seam's synchronous = NORMAL): a plain open
 * syncs at every commit, which on a slow disk pushed this file's tests past their 5 s (#2061). */
function openDb(file: string): Database {
  const db = new Database(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  applySqliteTestSeam(db)
  return db
}
const T0 = Date.parse('2026-11-02T10:00:00.000Z')
const logs = { warn() {} }

/** A machine: the database file, a ledger and a follower on it, and a link config the test can change. */
function boot(
  db: Database,
  now = { t: T0 },
  cfg: Record<string, unknown> = { beta: { url: 'https://x.example.com/p', fleet: true } },
): Rig {
  const ledger = new PeerLedger(db)
  const lead = { id: 'trip' as string | undefined }
  const follower = new FleetFollower({
    db,
    ledger,
    now: () => now.t,
    peer: (n) => cfg[n] as never,
    lead: () => lead.id,
    log: logs,
  })
  return { db, ledger, follower, now, cfg, lead }
}
const fresh = (): Rig => {
  const d = mkdtempSync(join(tmpdir(), 'follower-'))
  dirs.push(d)
  return boot(openDb(join(d, 'h.sqlite')))
}
const fileOf = (r: Rig): string => r.db.filename

/** The sender side of `fleet_send` for a TASK: the outbox row and the job on file, in one write. */
function sendTask(r: Rig, peer = 'beta'): { job: string; id: string } {
  const job = newFleetJobId()
  const id = newPeerMessageId()
  r.ledger.queue(
    { id, peer, dir: 'out', label: 'TASK', chain: 0, in_reply_to: null, at: r.now.t },
    JSON.stringify({ kind: 'fleet', job }),
    'https://x.example.com/p',
    { job, thread: 'trip', open: { job, dir: 'out', peer, msg_id: id, thread: 'trip', label: 'TASK', at: r.now.t } },
  )
  return { job, id }
}
const asks = (r: Rig) =>
  r.db.query('SELECT * FROM peer_outbox WHERE job IS NULL ORDER BY created_at, id').all() as Array<{
    id: string
    peer: string
    body: string
    state: string
    url: string
  }>
const reportOf = (states: Array<[string, string]>): PeerMessageT => {
  const p = parsePeerMessage({
    v: 1,
    id: newPeerMessageId(),
    from: 'linked',
    text: 'job status',
    chain: 0,
    from_peer_task: false,
    sent_at: new Date(T0).toISOString(),
    kind: PEER_KIND_FLEET_STATUS,
    job_states: states.map(([job, state]) => ({ job, state })),
  })
  if (!p.success) throw new Error('bad test report')
  return p.data
}
const report = (_peer: string, job: string, state: FleetJobStateT): PeerMessageT => reportOf([[job, state]])
const stateOf = (r: Rig, job: string) => r.follower.view().find((v) => v.job.job === job)

const sentRig = () => {
  const r = fresh()
  const t = sendTask(r)
  r.ledger.finish(t.id, 'sent')
  r.now.t += 6 * MIN
  return { r, ...t }
}

test('pruning drops expired fleet history while preserving the last chain for each thread', () => {
  const { ledger, db } = fresh()
  for (const [i, thread] of ['trip', 'garden', 'garden', 'trip'].entries()) {
    const at = i === 3 ? T0 : T0 - PEER_RECORD_KEEP_MS - 10 + i
    ledger.noteFleetSpoke({ msg_id: String(i), thread, peer: 'beta', chain: i, at })
  }
  ledger.prune(T0)
  expect(db.query('SELECT msg_id FROM fleet_spoke ORDER BY msg_id').all()).toEqual([{ msg_id: '2' }, { msg_id: '3' }])
  db.close()
})

describe('the follower asks about the sent jobs of a machine', () => {
  test('the report makes the job running; the answer arriving ends the follow as answered', () => {
    const { r, job } = sentRig()
    r.follower.tick(r.now.t)
    r.ledger.finish(asks(r)[0]?.id as string, 'sent')
    r.follower.onReport('beta', report('beta', job, 'held'), r.now.t)
    expect(stateOf(r, job)?.state).toBe('running')
    // the RESULT lands (fleet-arrival.ts calls answerJob)
    r.ledger.answerJob(job, 'out', 'RESULT', r.now.t)
    r.follower.tick(r.now.t)
    expect(stateOf(r, job)).toMatchObject({ state: 'answered', why: 'RESULT' })
    r.now.t += 6 * 60 * MIN
    expect(r.follower.tick(r.now.t)).toBe(0) // an answered job is followed no more
    expect(r.follower.nextAt()).toBeUndefined()
  })
})

describe('restart mid-follow', () => {
  test('a new follower on the same file keeps the follow: no second ask for the ask already out, the report still lands, the later ask is made', () => {
    const { r, job } = sentRig()
    r.follower.tick(r.now.t)
    const first = asks(r)[0]?.id
    const file = fileOf(r)
    r.db.close()
    // the bridge restarts: new database handle, new ledger, new follower, the same clock reading
    const again = boot(openDb(file), r.now)
    expect(asks(again)).toHaveLength(1)
    expect(again.follower.tick(again.now.t)).toBe(0)
    again.follower.onReport('beta', report('beta', job, 'held'), again.now.t)
    expect(stateOf(again, job)?.state).toBe('running')
    again.ledger.finish(first as string, 'sent')
    again.follower.tick(again.now.t) // the loop sees the ask went out
    again.now.t += 31 * MIN
    expect(again.follower.tick(again.now.t)).toBe(1) // next ask, after the wait
    expect(asks(again)).toHaveLength(2)
    expect(asks(again)[1]?.id).not.toBe(first)
  })
})

describe('what ends a follow', () => {
  test('the sending thread no longer being the fleet lead, or being gone, ends it', () => {
    const a = sentRig()
    a.r.lead.id = 'garden'
    a.r.follower.tick(a.r.now.t)
    expect(stateOf(a.r, a.job)).toMatchObject({
      state: 'failed',
      why: 'the thread that sent it is no longer the fleet lead',
    })
    expect(asks(a.r)).toHaveLength(0)
    const b = sentRig()
    b.r.lead.id = undefined
    b.r.follower.tick(b.r.now.t)
    expect(stateOf(b.r, b.job)?.state).toBe('failed')
    expect(asks(b.r)).toHaveLength(0)
  })

  test('a report from another machine, or for a job this machine did not send, changes nothing', () => {
    const { r, job } = sentRig()
    r.follower.onReport('gamma', report('gamma', job, 'unknown'), r.now.t)
    r.follower.onReport('gamma', report('gamma', job, 'unknown'), r.now.t)
    r.follower.onReport('beta', report('beta', newFleetJobId(), 'held'), r.now.t)
    expect(stateOf(r, job)).toMatchObject({ state: 'at far side' })
  })
})

describe('a machine that does not answer', () => {
  /** Plays the sender loop: every ask that is pending gets the state `how`. Returns the asks made over `days` days. */
  const run = (r: Rig, how: 'sent' | 'refused', days: number): number => {
    const end = r.now.t + days * 24 * 60 * MIN
    for (let i = 0; i < 5000 && r.now.t < end; i++) {
      r.follower.tick(r.now.t)
      for (const a of asks(r))
        if (a.state === 'pending')
          how === 'refused' ? r.ledger.finish(a.id, 'refused', 'bad_body') : r.ledger.finish(a.id, 'sent')
      r.follower.tick(r.now.t)
      const next = r.follower.nextAt()
      if (next === undefined) break
      r.now.t = next
    }
    return asks(r).length
  }

  test('three asks with no report mark it no_status: nothing more is asked, however long the job waits, and it is no failure', () => {
    for (const how of ['sent', 'refused'] as const) {
      const { r, job } = sentRig()
      expect(run(r, how, 4)).toBe(3)
      expect(stateOf(r, job)).toMatchObject({ state: 'at far side', why: null })
      expect(r.follower.nextAt()).toBeUndefined() // not even a timer to wake for
    }
  })
})

describe('what the far machine says, and duplicate sends', () => {
  test('reportState: held while open, answered or blocked after it was sent, unknown for no job or for another machine’s job', () => {
    const r = fresh()
    const job = newFleetJobId()
    const open = (peer: string) =>
      r.ledger.openJob({ job, dir: 'in', peer, msg_id: newPeerMessageId(), thread: 'trip', label: 'TASK', at: T0 })
    expect(reportState(r.ledger, 'alpha', job)).toBe('unknown')
    open('alpha')
    expect(reportState(r.ledger, 'alpha', job)).toBe('held')
    expect(reportState(r.ledger, 'other', job)).toBe('unknown')
    r.ledger.answerJob(job, 'in', 'RESULT', T0)
    expect(reportState(r.ledger, 'alpha', job)).toBe('answered')
    const blocked = newFleetJobId()
    r.ledger.openJob({
      job: blocked,
      dir: 'in',
      peer: 'alpha',
      msg_id: newPeerMessageId(),
      thread: 't',
      label: 'TASK',
      at: T0,
    })
    r.ledger.answerJob(blocked, 'in', 'BLOCK', T0)
    expect(reportState(r.ledger, 'alpha', blocked)).toBe('blocked')
  })
})

/** The table as it was before `far_sent_at` was kept. */
const OLD_TABLE = `CREATE TABLE fleet_follow_job (
  job TEXT PRIMARY KEY, peer TEXT NOT NULL, thread TEXT NOT NULL, far TEXT, far_at INTEGER, why TEXT, ended_at INTEGER,
  unknown_n INTEGER NOT NULL DEFAULT 0)`
const hasCol = (db: Database) =>
  (db.query('PRAGMA table_info(fleet_follow_job)').all() as Array<{ name: string }>).some(
    (c) => c.name === 'far_sent_at',
  )
const oldDb = () => {
  const d = mkdtempSync(join(tmpdir(), 'follower-'))
  dirs.push(d)
  const db = openDb(join(d, 'h.sqlite'))
  db.exec(OLD_TABLE)
  db.query("INSERT INTO fleet_follow_job (job, peer, thread, far) VALUES ('fj_old', 'beta', 'trip', 'held')").run()
  return db
}
const followerOn = (db: Database) =>
  new FleetFollower({
    db,
    ledger: new PeerLedger(db),
    now: () => T0,
    peer: () => undefined as never,
    lead: () => 'trip',
    log: logs,
  })

test('the far_sent_at migration of an older database keeps its rows and can run twice', () => {
  const db = oldDb()
  try {
    followerOn(db)
    followerOn(db)
    expect(hasCol(db)).toBe(true)
    expect(db.query('SELECT job, far, far_sent_at FROM fleet_follow_job').all()).toEqual([
      { job: 'fj_old', far: 'held', far_sent_at: null },
    ])
  } finally {
    db.close()
  }
})
