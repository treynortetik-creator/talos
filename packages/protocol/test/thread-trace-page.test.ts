// The "Behind the curtain" read pages backwards and carries the streaming text (frames-thread-trace.ts, feature thread-trace-page/1).
// An old request (no `before_seq`, no `live`) and an old answer (none of the new fields) must still parse; the new fields have bounds.
import { describe, expect, it } from 'vitest'
import {
  THREAD_TRACE_LIMIT_MAX,
  THREAD_TRACE_LIVE_MAX,
  THREAD_TRACE_PAGE_FEATURE,
  ThreadTraceRequestFrame,
  ThreadTraceResponseFrame,
} from '../src/index.ts'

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
const item = (seq: number) => ({ seq, at: '2026-01-01T00:00:00.000Z', kind: 'assistant_message', text: 'hi' })

describe('thread.trace.request paging fields', () => {
  it('the feature name is its own', () => expect(THREAD_TRACE_PAGE_FEATURE).toBe('thread-trace-page/1'))
  it('an older request without the new fields still parses', () => {
    expect(ThreadTraceRequestFrame.safeParse(req).success).toBe(true)
  })
  it('before_seq 0 (from the newest) and live parse', () => {
    expect(ThreadTraceRequestFrame.safeParse({ ...req, before_seq: 0, live: true }).success).toBe(true)
  })
  it.each([
    ['a negative before_seq', { before_seq: -1 }],
    ['a fractional before_seq', { before_seq: 1.5 }],
    ['a string before_seq', { before_seq: '3' }],
    ['a non-boolean live', { live: 1 }],
    ['a limit over the cap', { limit: THREAD_TRACE_LIMIT_MAX + 1 }],
    ['an unknown field (the request stays strict)', { extra: 1 }],
  ])('refuses %s', (_n, bad) => {
    expect(ThreadTraceRequestFrame.safeParse({ ...req, ...bad }).success).toBe(false)
  })
})

describe('thread.trace.response paging fields', () => {
  it('an older answer without the new fields still parses', () => {
    expect(ThreadTraceResponseFrame.safeParse(res).success).toBe(true)
  })
  it('prev_seq, has_older and live parse', () => {
    const r = ThreadTraceResponseFrame.safeParse({
      ...res,
      events: [item(3)],
      prev_seq: 3,
      has_older: true,
      live: [item(4)],
    })
    expect(r.success).toBe(true)
  })
  it('an answer with a field this build does not know still parses (an older app reading a newer bridge)', () => {
    expect(ThreadTraceResponseFrame.safeParse({ ...res, later_field: 1 }).success).toBe(true)
  })
  it.each([
    ['a negative prev_seq', { prev_seq: -1 }],
    ['a non-boolean has_older', { has_older: 'yes' }],
    [
      'more live items than the cap',
      { live: Array.from({ length: THREAD_TRACE_LIVE_MAX + 1 }, (_, i) => item(i + 1)) },
    ],
    ['a live item with no seq', { live: [{ at: 'x', kind: 'text' }] }],
  ])('refuses %s', (_n, bad) => {
    expect(ThreadTraceResponseFrame.safeParse({ ...res, ...bad }).success).toBe(false)
  })
})
