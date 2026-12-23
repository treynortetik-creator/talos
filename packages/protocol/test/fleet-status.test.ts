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
  test('a state a newer machine adds degrades that entry only: the frame still parses and keeps the value', () => {
    const job_states = [
      { job: newFleetJobId(), state: 'held' },
      { job: newFleetJobId(), state: 'paused_for_review' },
    ]
    const p = parsePeerMessage({ ...base(), kind: K, job_states })
    expect(p.success && p.data.job_states?.map((e) => e.state)).toEqual(['held', 'paused_for_review'])
  })
})
