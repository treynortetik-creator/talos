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
import { FleetFollower } from '../../src/peer/fleet-follower.ts'
import { PeerLedger } from '../../src/peer/ledger.ts'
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
  test('a report from another machine, or for a job this machine did not send, changes nothing', () => {
    const { r, job } = sentRig()
    r.follower.onReport('gamma', report('gamma', job, 'unknown'), r.now.t)
    r.follower.onReport('gamma', report('gamma', job, 'unknown'), r.now.t)
    r.follower.onReport('beta', report('beta', newFleetJobId(), 'held'), r.now.t)
    expect(stateOf(r, job)).toMatchObject({ state: 'at far side' })
  })
})
