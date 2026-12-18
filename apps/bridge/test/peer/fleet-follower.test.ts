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
  FLEET_STATUS_JOBS_MAX,
  type FleetJobStateT,
  newFleetJobId,
  newPeerMessageId,
  PEER_KIND_FLEET_STATUS,
  type PeerMessageT,
  parsePeerMessage,
} from '@talos-app/protocol'
import { FleetFollower, fleetStatusText, landFleetStatus, reportState } from '../../src/peer/fleet-follower.ts'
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
const bodyOf = (a: { body: string } | undefined) => parsePeerMessage(JSON.parse(a?.body ?? '{}'))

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
  test('nothing is asked while the TASK is still queued; once it is sent and 5 minutes have gone, one frame lists the job', () => {
    const r = fresh()
    const { job, id } = sendTask(r)
    r.now.t += 6 * MIN
    expect(r.follower.tick(r.now.t)).toBe(0) // the TASK has not left yet
    expect(stateOf(r, job)?.state).toBe('queued')
    r.ledger.finish(id, 'sent')
    r.now.t -= 2 * MIN // sent, but only 4 minutes after the job: not yet
    expect(r.follower.tick(r.now.t)).toBe(0)
    r.now.t += 2 * MIN
    expect(r.follower.tick(r.now.t)).toBe(1)
    const [ask] = asks(r)
    const body = bodyOf(ask)
    expect(body.success && body.data).toMatchObject({ kind: 'fleet_status', jobs: [job] })
    expect(body.success && body.data.job_states).toBeUndefined() // a request, not a report
    expect(body.success && body.data.job).toBeUndefined()
    expect(ask?.url).toBe('https://x.example.com/p')
    expect(stateOf(r, job)?.state).toBe('at far side')
  })

  test('one ask for the machine, not one per job: three open jobs go in one frame', () => {
    const r = fresh()
    const sent = [sendTask(r), sendTask(r), sendTask(r)]
    for (const t of sent) r.ledger.finish(t.id, 'sent')
    r.now.t += 6 * MIN
    expect(r.follower.tick(r.now.t)).toBe(1)
    expect(asks(r)).toHaveLength(1)
    const body = bodyOf(asks(r)[0])
    expect(body.success && [...(body.data.jobs ?? [])].sort()).toEqual(sent.map((t) => t.job).sort())
  })

  test('one ask at a time: a tick with the ask still waiting asks nothing more', () => {
    const { r } = sentRig()
    r.follower.tick(r.now.t)
    r.now.t += MIN
    expect(r.follower.tick(r.now.t)).toBe(0)
    expect(asks(r)).toHaveLength(1)
  })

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

  test('a job whose far side says it has sent its answer is not asked about again; the other jobs still are', () => {
    const r = fresh()
    const a = sendTask(r)
    const b = sendTask(r)
    r.ledger.finish(a.id, 'sent')
    r.ledger.finish(b.id, 'sent')
    r.now.t += 6 * MIN
    r.follower.tick(r.now.t)
    r.ledger.finish(asks(r)[0]?.id as string, 'sent')
    r.follower.onReport(
      'beta',
      reportOf([
        [a.job, 'answered'],
        [b.job, 'held'],
      ]),
      r.now.t,
    )
    r.now.t += 31 * MIN
    expect(r.follower.tick(r.now.t)).toBe(1)
    const body = bodyOf(asks(r)[1])
    expect(body.success && body.data.jobs).toEqual([b.job])
  })
})

describe('the pace of the asks', () => {
  test('the daily ask budget survives gaps between jobs', () => {
    const r = fresh()
    for (let i = 0; i < 9; i++) {
      const { job, id } = sendTask(r)
      r.ledger.finish(id, 'sent')
      r.now.t += 6 * MIN
      r.follower.tick(r.now.t)
      r.ledger.answerJob(job, 'out', 'RESULT', r.now.t)
      r.follower.tick(r.now.t)
    }
    expect(asks(r)).toHaveLength(8)
    r.now.t += 24 * 60 * MIN
    const { id } = sendTask(r)
    r.ledger.finish(id, 'sent')
    r.now.t += 6 * MIN
    expect(r.follower.tick(r.now.t)).toBe(1)
  })

  test('5 minutes after the first open job, then 30 minutes, then every 3 hours', () => {
    const r = fresh()
    const { job, id } = sendTask(r)
    r.ledger.finish(id, 'sent')
    const at: number[] = []
    r.follower.tick(r.now.t) // the loop's first pass: the follow starts
    for (let i = 0; i < 5; i++) {
      const due = r.follower.nextAt() as number
      r.now.t = due
      expect(r.follower.tick(r.now.t)).toBe(1)
      at.push(r.now.t)
      r.ledger.finish(asks(r).at(-1)?.id as string, 'sent')
      // each ask is answered, so the machine is never given up on
      r.follower.onReport('beta', report('beta', job, 'held'), r.now.t)
      r.follower.tick(r.now.t)
    }
    expect(at.map((t, i) => (i === 0 ? t - T0 : t - (at[i - 1] as number)))).toEqual([
      5 * MIN,
      30 * MIN,
      180 * MIN,
      180 * MIN,
      180 * MIN,
    ])
  })

  test('the first ask counts from the job, so a TASK that goes out late is asked about at once', () => {
    const r = fresh()
    const { id } = sendTask(r)
    r.now.t += 60 * MIN
    r.ledger.finish(id, 'sent')
    expect(r.follower.tick(r.now.t)).toBe(1)
  })

  test('worst case over a day: one machine with 20 open jobs, asked for on demand every 10 minutes, gets at most 8 asks and 8 reports', () => {
    // This simulation checks the daily budget across ticks, so neither ledger needs disk persistence.
    using nearDb = new Database(':memory:')
    using farDb = new Database(':memory:')
    const near = boot(nearDb)
    const far = boot(farDb)
    const sent = Array.from({ length: 22 }, () => sendTask(near))
    for (const t of sent) near.ledger.finish(t.id, 'sent')
    // the far machine holds every job: the same ledger rows, as `in` jobs from `alpha`
    for (const t of sent)
      far.ledger.openJob({ job: t.job, dir: 'in', peer: 'alpha', msg_id: t.id, thread: 'trip', label: 'TASK', at: T0 })
    const svc = { ledger: far.ledger, follower: far.follower, drain: async () => {} }
    const ctx = {
      config: { refresh() {}, config: { peers: [{ name: 'alpha', url: 'https://y.example.com/p', fleet: true }] } },
    } as never
    let nAsks = 0
    const sizes: number[] = []
    const DAY = 86_400_000
    for (let m = 0; m < 3 * 24 * 12; m++) {
      near.now.t += 5 * MIN
      far.now.t = near.now.t
      if (m % 2 === 0) near.follower.demand(near.now.t) // the lead keeps calling fleet_status
      near.follower.tick(near.now.t)
      for (const ask of asks(near).slice(nAsks)) {
        nAsks++
        near.ledger.finish(ask.id, 'sent')
        const req = parsePeerMessage(JSON.parse(ask.body))
        if (!req.success) throw new Error('the ask does not parse')
        sizes.push(req.data.jobs?.length ?? 0)
        landFleetStatus(ctx, svc, { peer: 'alpha', msg: req.data })
      }
      // the report goes back over the link
      const out = far.db.query("SELECT id, body FROM peer_outbox WHERE state = 'pending'").all() as Array<{
        id: string
        body: string
      }>
      for (const rep of out) {
        far.ledger.finish(rep.id, 'sent')
        const msg = parsePeerMessage(JSON.parse(rep.body))
        if (msg.success) near.follower.onReport('beta', msg.data, near.now.t)
      }
    }
    const perDay = (db: Database, where: string): number[] => {
      const n = new Map<number, number>()
      for (const r of db.query(`SELECT created_at FROM peer_outbox WHERE ${where}`).all() as Array<{
        created_at: number
      }>)
        n.set(Math.floor(r.created_at / DAY), (n.get(Math.floor(r.created_at / DAY)) ?? 0) + 1)
      return [...n.values()]
    }
    const askDays = perDay(near.db, 'job IS NULL')
    const reportDays = perDay(far.db, "body LIKE '%job_states%'")
    expect(askDays.length).toBeGreaterThanOrEqual(3) // three UTC days (the run starts mid-day)
    expect(Math.max(...askDays)).toBe(8) // the demand really pushed it to the cap, and no further
    expect(Math.max(...reportDays)).toBe(8)
    expect(reportDays.reduce((a, b) => a + b, 0)).toBe(nAsks) // one report per ask, nothing more
    expect(Math.max(...sizes)).toBe(FLEET_STATUS_JOBS_MAX)
  })

  for (const [unanswered, dayAsks] of [
    [3, 3],
    [0, 8],
  ] as const)
    test(`fleet_status skips demand after ${unanswered} unanswered asks or ${dayAsks} asks today`, () => {
      const { r } = sentRig()
      r.follower.tick(r.now.t)
      r.ledger.finish(asks(r)[0]!.id, 'sent')
      r.follower.tick(r.now.t)
      r.db
        .query("UPDATE fleet_follow_peer SET unanswered = ?, day_asks = ? WHERE peer = 'beta'")
        .run(unanswered, dayAsks)
      expect(r.follower.demand(r.now.t)).toEqual([])
    })

  test('fleet_status asks on demand at most every 10 minutes per machine, and not while an ask is out', () => {
    const { r } = sentRig()
    r.follower.tick(r.now.t) // the first ask, out and pending
    expect(r.follower.demand(r.now.t)).toEqual([]) // an ask is already on its way
    r.ledger.finish(asks(r)[0]?.id as string, 'sent')
    r.follower.tick(r.now.t)
    expect(r.follower.demand(r.now.t)).toEqual(['beta'])
    expect(r.follower.tick(r.now.t)).toBe(1) // asked now, not at the next timer
    r.ledger.finish(asks(r)[1]?.id as string, 'sent')
    r.follower.tick(r.now.t)
    r.now.t += 9 * MIN
    expect(r.follower.demand(r.now.t)).toEqual([])
    r.now.t += 2 * MIN
    expect(r.follower.demand(r.now.t)).toEqual(['beta'])
    expect(r.follower.demand(r.now.t, 'gamma')).toEqual([])
  })
})

describe('a follow that cannot act does not spin the timer', () => {
  test('while the TASK is pending, nextAt is never at or before now, and a day of wakes is a handful', () => {
    const r = fresh()
    const { job, id } = sendTask(r)
    // the far machine is off (or the TASK waits on the daily cap until midnight): the sender loop retries it by its own row
    const midnight = Math.floor(T0 / 86_400_000) * 86_400_000 + 86_400_000
    r.ledger.retryAt(id, midnight)
    r.now.t += 10 * MIN // past the first ask time of a follow that has nothing to ask yet
    r.follower.tick(r.now.t)
    const n = r.follower.nextAt()
    expect(n === undefined || n > r.now.t).toBe(true)
    // the sender loop's timer, as service.arm() sets it: the earlier of its own next row and the follower's
    let wakes = 0
    while (r.now.t < midnight + 3 * 3600_000 && wakes < 1000) {
      const own = r.ledger.nextDueAt()
      const mine = r.follower.nextAt()
      const next = own === undefined ? mine : mine === undefined ? own : Math.min(own, mine)
      if (next === undefined) break
      r.now.t = Math.max(next, r.now.t + 1)
      wakes++
      if (r.now.t >= midnight) r.ledger.finish(id, 'sent') // the cap resets: the TASK goes
      r.follower.tick(r.now.t)
      for (const a of asks(r)) if (a.state === 'pending') r.ledger.finish(a.id, 'sent')
    }
    expect(wakes).toBeLessThan(10)
    expect(stateOf(r, job)?.state).toBe('at far side')
  })

  test('a day with the machine off: the ask is dropped as no news, then the asks stop at 3 and the timer goes quiet', () => {
    const { r } = sentRig()
    let wakes = 0
    const end = r.now.t + 2 * 24 * 60 * MIN
    while (wakes < 1000) {
      r.follower.tick(r.now.t)
      const next = r.follower.nextAt()
      if (next === undefined || next > end) break
      expect(next).toBeGreaterThan(r.now.t)
      r.now.t = next
      wakes++
    }
    expect(wakes).toBeLessThan(40)
    expect(asks(r)).toHaveLength(3)
    expect(asks(r).every((a) => a.state === 'gave_up')).toBe(true)
    expect(r.follower.nextAt()).toBeUndefined()
  })
})

describe('restart mid-follow', () => {
  test('closing and reopening the ledger preserves the first task and its terminal answer', () => {
    const first = fresh()
    const file = fileOf(first)
    const row = {
      job: newFleetJobId(),
      dir: 'in',
      peer: 'peer',
      msg_id: newPeerMessageId(),
      thread: 'trip',
      label: 'TASK',
      at: T0,
    } as const
    try {
      expect(first.ledger.openJob(row)).toBe(true)
      expect(first.ledger.answerJob(row.job, 'in', 'RESULT', T0 + 1)).toBe(true)
    } finally {
      first.db.close()
    }
    const reopened = boot(openDb(file))
    try {
      expect(reopened.ledger.openJob({ ...row, at: T0 + 2 })).toBe(false)
      expect(reopened.ledger.job(row.job, 'in')).toMatchObject({ ...row, answer: 'RESULT', answered_at: T0 + 1 })
      expect(reopened.ledger.oldestOpenJobFrom(row.peer)).toBeUndefined()
    } finally {
      reopened.db.close()
    }
  })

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

  test('a job sent before the follower existed (no follow rows yet) is picked up from the jobs on file', () => {
    const r = fresh()
    const { job, id } = sendTask(r)
    r.ledger.finish(id, 'sent')
    r.db.exec('DROP TABLE fleet_follow_job; DROP TABLE fleet_follow_peer')
    const again = boot(openDb(fileOf(r)), r.now)
    r.now.t += 6 * MIN
    expect(again.follower.tick(r.now.t)).toBe(1)
    expect(asks(again)[0]?.body).toContain(job)
  })
})

describe('unreachable, then back', () => {
  test('an ask that cannot get out is dropped as no news (not a failure), asked again later, and a report then lands', () => {
    const { r, job } = sentRig()
    r.follower.tick(r.now.t)
    // the far machine is asleep: the sender loop keeps retrying; the ask is still pending and nothing is asked twice
    r.now.t += 5 * MIN
    expect(r.follower.tick(r.now.t)).toBe(0)
    expect(asks(r)[0]?.state).toBe('pending')
    // after its time is up it is dropped; the job is neither failed nor ended
    r.now.t += 6 * MIN
    r.follower.tick(r.now.t)
    expect(asks(r)[0]).toMatchObject({ state: 'gave_up' })
    expect(stateOf(r, job)).toMatchObject({ state: 'at far side', why: null })
    expect(r.follower.nextAt()).toBeGreaterThan(r.now.t) // waiting, with a time to ask again
    // later still it asks again
    r.now.t += 30 * MIN
    expect(r.follower.tick(r.now.t)).toBe(1)
    expect(asks(r)).toHaveLength(2)
    // the machine is back: the ask goes, the report says held
    r.ledger.finish(asks(r)[1]?.id as string, 'sent')
    r.follower.onReport('beta', report('beta', job, 'held'), r.now.t)
    expect(stateOf(r, job)?.state).toBe('running')
  })
})

describe('what ends a follow', () => {
  test('a revoked link ends it with the reason, and nothing more is asked', () => {
    const { r, job } = sentRig()
    r.ledger.setRevoked('beta', r.now.t)
    r.follower.tick(r.now.t)
    expect(stateOf(r, job)).toMatchObject({ state: 'failed' })
    expect(stateOf(r, job)?.why).toContain('revoked')
    expect(asks(r)).toHaveLength(0)
  })

  test('a link the owner unmarked, or removed, ends it', () => {
    const a = sentRig()
    a.r.cfg.beta = { url: 'https://x.example.com/p' }
    a.r.follower.tick(a.r.now.t)
    expect(stateOf(a.r, a.job)?.why).toContain('not a fleet link')
    const b = sentRig()
    b.r.cfg.beta = undefined
    b.r.follower.tick(b.r.now.t)
    expect(stateOf(b.r, b.job)?.why).toContain('no longer linked')
  })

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

  test('a TASK that was refused or given up before it left is failed with the sender detail', () => {
    const r = fresh()
    const { job, id } = sendTask(r)
    r.ledger.finish(id, 'gave_up', 'network')
    r.follower.tick(r.now.t)
    expect(stateOf(r, job)).toMatchObject({ state: 'failed', why: 'the task did not reach beta (network)' })
  })

  test('the far machine saying "no such job" once is not final; twice in a row is; a held in between resets the count', () => {
    const { r, job } = sentRig()
    r.follower.tick(r.now.t)
    r.follower.onReport('beta', report('beta', job, 'unknown'), r.now.t)
    expect(stateOf(r, job)?.state).not.toBe('failed')
    r.follower.onReport('beta', report('beta', job, 'held'), r.now.t)
    r.follower.onReport('beta', report('beta', job, 'unknown'), r.now.t)
    expect(stateOf(r, job)?.state).not.toBe('failed')
    r.follower.onReport('beta', report('beta', job, 'unknown'), r.now.t)
    expect(stateOf(r, job)).toMatchObject({ state: 'failed', why: 'beta has no job with this id' })
  })

  test('a refusal of the link itself is final for every job to that machine', () => {
    const r = fresh()
    const a = sendTask(r)
    const b = sendTask(r)
    r.ledger.finish(a.id, 'sent')
    r.ledger.finish(b.id, 'sent')
    r.now.t += 6 * MIN
    r.follower.tick(r.now.t)
    r.ledger.finish(asks(r)[0]?.id as string, 'refused', 'needs_relink')
    r.follower.tick(r.now.t)
    expect(stateOf(r, a.job)?.state).toBe('failed')
    expect(stateOf(r, b.job)?.state).toBe('failed')
  })

  test('a report from another machine, or for a job this machine did not send, changes nothing', () => {
    const { r, job } = sentRig()
    r.follower.onReport('gamma', report('gamma', job, 'unknown'), r.now.t)
    r.follower.onReport('gamma', report('gamma', job, 'unknown'), r.now.t)
    r.follower.onReport('beta', report('beta', newFleetJobId(), 'held'), r.now.t)
    expect(stateOf(r, job)).toMatchObject({ state: 'at far side' })
  })

  test('a state this version does not know skips that entry only; the others in the report still land', () => {
    const r = fresh()
    const a = sendTask(r)
    const b = sendTask(r)
    r.follower.tick(r.now.t)
    r.follower.onReport(
      'beta',
      reportOf([
        [a.job, 'paused_for_review'],
        [b.job, 'held'],
      ]),
      r.now.t,
    )
    const far = new Map(r.follower.view().map((v) => [v.job.job, v.far]))
    expect(far.get(a.job)).toBeNull()
    expect(far.get(b.job)).toBe('held')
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

  test('a report that arrives later clears it, and the job is asked about again', () => {
    const { r, job } = sentRig()
    expect(run(r, 'sent', 2)).toBe(3)
    r.follower.onReport('beta', report('beta', job, 'held'), r.now.t)
    r.now.t += 4 * 60 * MIN
    expect(r.follower.tick(r.now.t)).toBe(1)
    expect(asks(r)).toHaveLength(4)
  })

  test('a RESULT from it clears it for its other jobs', () => {
    const r = fresh()
    const a = sendTask(r)
    const b = sendTask(r)
    r.ledger.finish(a.id, 'sent')
    r.ledger.finish(b.id, 'sent')
    r.now.t += 6 * MIN
    expect(run(r, 'sent', 2)).toBe(3)
    r.ledger.answerJob(a.job, 'out', 'RESULT', r.now.t)
    r.follower.tick(r.now.t)
    r.now.t += 4 * 60 * MIN
    expect(r.follower.tick(r.now.t)).toBe(1)
    expect(asks(r)).toHaveLength(4)
  })

  test('a report between the asks keeps the count at zero: it is never marked', () => {
    const { r, job } = sentRig()
    for (let i = 0; i < 6; i++) {
      r.follower.tick(r.now.t)
      const a = asks(r).at(-1)
      r.ledger.finish(a?.id as string, 'sent')
      r.follower.onReport('beta', report('beta', job, 'held'), r.now.t)
      r.follower.tick(r.now.t)
      r.now.t = r.follower.nextAt() as number
    }
    expect(asks(r)).toHaveLength(6)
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

  test('the same job id recorded twice (a duplicate send) is one job, and is followed and asked about once', () => {
    const r = fresh()
    const { job, id } = sendTask(r)
    expect(
      r.ledger.openJob({
        job,
        dir: 'out',
        peer: 'beta',
        msg_id: newPeerMessageId(),
        thread: 'trip',
        label: 'TASK',
        at: T0,
      }),
    ).toBe(false)
    r.ledger.finish(id, 'sent')
    r.now.t += 6 * MIN
    r.follower.tick(r.now.t)
    r.follower.tick(r.now.t)
    expect(r.follower.view()).toHaveLength(1)
    expect(asks(r)).toHaveLength(1)
  })

  test('fleet_status words: per machine, one line per job with its state and why', () => {
    const r = fresh()
    const a = sendTask(r)
    const b = sendTask(r)
    r.ledger.finish(a.id, 'gave_up', 'network')
    r.follower.tick(r.now.t)
    const text = fleetStatusText(r.follower)
    expect(text).toContain('beta:')
    expect(text).toContain(`job ${a.job}`)
    expect(text).toContain('failed (the task did not reach beta (network))')
    expect(text).toContain(`job ${b.job} (sent 2026-11-02T10:00:00.000Z): queued`)
    expect(fleetStatusText(r.follower, 'gamma')).toBe('No fleet jobs sent to gamma.')
  })
})

test('a completed job leaves no status request queued for retry', async () => {
  const { r, job } = sentRig()
  expect(r.follower.tick(r.now.t)).toBe(1)
  const request = asks(r)[0]!
  r.ledger.retryAt(request.id, r.now.t + MIN)
  r.ledger.answerJob(job, 'out', 'RESULT', r.now.t)
  r.follower.tick(r.now.t)
  r.now.t += 11 * MIN
  r.follower.tick(r.now.t)
  expect(r.ledger.due(r.now.t).map((row) => row.id)).not.toContain(request.id)
})

test('fleet status only announces a refresh when it can queue a request', async () => {
  const { fleetStatusTool } = await import('../../src/tools/fleet.ts')
  const { fleetConfig } = await import('./fleet-helpers.ts')
  const { text } = await import('./helpers.ts')
  const r = fresh()
  sendTask(r)
  r.follower.tick(r.now.t)
  const ctx = {
    worker: { thread: 'trip' },
    store: { db: r.db },
    clock: { now: () => r.now.t },
    config: { refresh() {}, config: fleetConfig({ threads: [] }) },
    log: logs,
  }
  const message = text(await fleetStatusTool.handler(ctx as never, { machine: 'beta' }))
  expect(message).toContain('queued')
  expect(r.follower.tick(r.now.t)).toBe(0)
  expect(asks(r)).toHaveLength(0)
  expect(message).not.toContain('Asking beta for news now')
})

test('a delayed held report preserves a newer answered report', () => {
  const { r, job } = sentRig()
  try {
    r.follower.tick(r.now.t)
    const older = report('beta', job, 'held')
    const newer = { ...report('beta', job, 'answered'), sent_at: new Date(T0 + MIN).toISOString() }
    r.follower.onReport('beta', newer, r.now.t)
    expect(fleetStatusText(r.follower)).toContain('it has sent its answer')
    r.follower.onReport('beta', older, r.now.t + MIN)
    expect(fleetStatusText(r.follower)).toContain('it has sent its answer')
  } finally {
    r.db.close()
  }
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

test('a second starter that adds far_sent_at between the check and the ALTER does not fail', () => {
  const db = oldDb()
  try {
    // this starter's first check sees no column, as if another starter had not yet added it; the other one then adds it.
    // Only the first check races: a later check (inside the upgrade's write transaction) reads the table as it is.
    let raced = false
    const racing = new Proxy(db, {
      get(target, key) {
        if (key === 'query')
          return (sql: string) => {
            if (raced || !sql.includes('table_info(fleet_follow_job)')) return target.query(sql)
            raced = true
            const seen = target.query(sql).all()
            target.exec('ALTER TABLE fleet_follow_job ADD COLUMN far_sent_at INTEGER')
            return { all: () => seen }
          }
        const v = Reflect.get(target, key)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
    expect(() => followerOn(racing)).not.toThrow()
    expect(hasCol(db)).toBe(true)
  } finally {
    db.close()
  }
})
