import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PeerLedger } from '../../src/peer/ledger.ts'

const note = (job: string) => ({ content: `task ${job}`, meta: { kind: 'fleet', fleet_job: job } }) as never

test('a RESULT with no task id goes to a job the lead actually took, not one it never received', () => {
  const db = new Database(':memory:')
  const ledger = new PeerLedger(db)
  const t0 = Date.UTC(2026, 11, 16, 12)
  const j1 = {
    job: 'fj_01JAAAAAAAAAAAAAAAAAAAAAA1',
    dir: 'in' as const,
    peer: 'alpha',
    msg_id: 'msg_01JAAAAAAAAAAAAAAAAAAAAAA1',
    thread: 'trip',
    label: 'TASK' as const,
    at: t0,
  }
  const j2 = {
    job: 'fj_01JAAAAAAAAAAAAAAAAAAAAAA2',
    dir: 'in' as const,
    peer: 'alpha',
    msg_id: 'msg_01JAAAAAAAAAAAAAAAAAAAAAA2',
    thread: 'trip',
    label: 'TASK' as const,
    at: t0 + 1000,
  }
  expect(ledger.holdTask(j1, note(j1.job), 'default', false)).toBe(true)
  expect(ledger.holdTask(j2, note(j2.job), 'acceptEdits', false)).toBe(true)
  ledger.offerTasks('trip', t0 + 2000)
  expect(ledger.takeTask(j1.job, 'trip', t0 + 2000, 'acceptEdits', 'acceptEdits')).toBe(false)
  expect(ledger.takeTask(j2.job, 'trip', t0 + 2000, 'acceptEdits', 'acceptEdits')).toBe(true)
  expect(ledger.oldestOpenJobFrom('alpha')?.job).toBe(j2.job)
  // another thread's handed job is not this lead's
  expect(ledger.oldestOpenJobFrom('alpha', 'trip')?.job).toBe(j2.job)
  expect(ledger.oldestOpenJobFrom('alpha', 'other')).toBeUndefined()
})
