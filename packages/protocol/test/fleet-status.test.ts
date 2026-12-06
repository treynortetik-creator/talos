// The job-status frame between fleet machines (peer.ts): a request with a job id, a report with a job state, and nothing that
// changes what an older frame means.
import { describe, expect, test } from 'vitest'
import { newFleetJobId, newPeerMessageId, PEER_KIND_FLEET_STATUS, parsePeerMessage } from '../src/index.ts'

const base = () => ({
  v: 1,
  id: newPeerMessageId(),
  from: 'linked',
  text: 'job status?',
  chain: 0,
  from_peer_task: false,
  sent_at: new Date().toISOString(),
})

describe('the job-status frame', () => {
  const K = PEER_KIND_FLEET_STATUS
  test('a request carries kind and the job ids; a report carries one state per job', () => {
    const jobs = [newFleetJobId(), newFleetJobId()]
    expect(parsePeerMessage({ ...base(), kind: K, jobs }).success).toBe(true)
    const job_states = ['held', 'answered', 'blocked', 'unknown'].map((state) => ({ job: newFleetJobId(), state }))
    expect(parsePeerMessage({ ...base(), kind: K, job_states }).success).toBe(true)
  })
  test('at most 20 jobs a frame, at least one, and no id twice-shaped wrong', () => {
    const many = (n: number) => Array.from({ length: n }, () => newFleetJobId())
    expect(parsePeerMessage({ ...base(), kind: K, jobs: many(20) }).success).toBe(true)
    expect(parsePeerMessage({ ...base(), kind: K, jobs: many(21) }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), kind: K, jobs: [] }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), kind: K, jobs: ['fj_nope'] }).success).toBe(false)
    const states = (n: number) => many(n).map((job) => ({ job, state: 'held' }))
    expect(parsePeerMessage({ ...base(), kind: K, job_states: states(20) }).success).toBe(true)
    expect(parsePeerMessage({ ...base(), kind: K, job_states: states(21) }).success).toBe(false)
  })
  test('a state a newer machine adds degrades that entry only: the frame still parses and keeps the value', () => {
    const job_states = [
      { job: newFleetJobId(), state: 'held' },
      { job: newFleetJobId(), state: 'paused_for_review' },
    ]
    const p = parsePeerMessage({ ...base(), kind: K, job_states })
    expect(p.success && p.data.job_states?.map((e) => e.state)).toEqual(['held', 'paused_for_review'])
  })
  test('it is a request or a report, never both or neither; no label, no single job id; jobs belong to no other kind', () => {
    const jobs = [newFleetJobId()]
    const job_states = [{ job: jobs[0], state: 'held' }]
    expect(parsePeerMessage({ ...base(), kind: K }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), kind: K, jobs, job_states }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), kind: K, jobs, label: 'TASK' }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), kind: K, job: jobs[0] }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), kind: K, jobs, job: jobs[0] }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), kind: 'fleet', label: 'TASK', job: jobs[0], jobs }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), jobs }).success).toBe(false)
    expect(parsePeerMessage({ ...base(), job_states }).success).toBe(false)
  })
  test('an ordinary message and a fleet TASK parse as before', () => {
    expect(parsePeerMessage(base()).success).toBe(true)
    expect(parsePeerMessage({ ...base(), kind: 'fleet', label: 'TASK', job: newFleetJobId() }).success).toBe(true)
    expect(parsePeerMessage({ ...base(), kind: 'fleet', job: newFleetJobId() }).success).toBe(false)
  })
})
