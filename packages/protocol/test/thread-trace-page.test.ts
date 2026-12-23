// The "Behind the curtain" read pages backwards and carries the streaming text (frames-thread-trace.ts, feature thread-trace-page/1).
// An old request (no `before_seq`, no `live`) and an old answer (none of the new fields) must still parse; the new fields have bounds.
import { describe, expect, it } from 'vitest'
import { ThreadTraceRequestFrame, ThreadTraceResponseFrame } from '../src/index.ts'

const env = { v: 1, id: '01JBF3V7Q8K2M4N6P8R0S2T4AB', ts: '2026-10-28T15:32:10.120Z' }
const owner = { device_id: 'd_aaaaaaaaaaaaaaaaaaaa', osig: 'A'.repeat(86) }
const ulid = '01JBF3V7Q8K2M4N6P8R0S2T4AC'
const req = {
  ...env,
  ...owner,
  type: 'thread.trace.request',
  request_id: ulid,
  thread_id: 'general',
  after_seq: 0,
  limit: 50,
}
const res = {
  ...env,
  type: 'thread.trace.response',
  request_id: ulid,
  thread_id: 'general',
  events: [],
  next_seq: 0,
  has_more: false,
}

describe('thread.trace.request paging fields', () => {
  it('an older request without the new fields still parses', () => {
    expect(ThreadTraceRequestFrame.safeParse(req).success).toBe(true)
  })
})

describe('thread.trace.response paging fields', () => {
  it('an older answer without the new fields still parses', () => {
    expect(ThreadTraceResponseFrame.safeParse(res).success).toBe(true)
  })
  it('an answer with a field this build does not know still parses (an older app reading a newer bridge)', () => {
    expect(ThreadTraceResponseFrame.safeParse({ ...res, later_field: 1 }).success).toBe(true)
  })
})
