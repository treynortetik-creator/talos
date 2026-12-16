// "Have Main take it" from the thread's own line (no automatic hand-over to Main, 12-15): a thread whose messages are parked shows a line
// with the count, and a button that sends `main_take` with the hash of the list the owner saw. Pure schema checks: an older page keeps
// every other field, an older relay is never sent the action (it is behind MAIN_TAKE_FEATURE), and the action names its list or nothing.
import { describe, expect, it } from 'vitest'
import { MAIN_TAKE_FEATURE, ThreadSessionControlFrame, WorkerStatusItem } from '../src/index.ts'

const at = '2026-12-15T12:00:00.000Z'
const waiting = { count: 2, ids_hash: 'a'.repeat(16), oldest_at: at }

describe('WorkerStatusItem.waiting', () => {
  it('an item without it (an older bridge) parses as before; one with it keeps it', () => {
    expect(WorkerStatusItem.parse({ thread_id: 'trip', state: 'live' })).toEqual({ thread_id: 'trip', state: 'live' })
    const full = { thread_id: 'trip', state: 'live', waiting }
    expect(WorkerStatusItem.parse(full)).toEqual(full)
  })

  it('a value this build cannot read costs only that field, never the item', () => {
    for (const bad of [
      { count: 0, ids_hash: 'a', oldest_at: at },
      { count: 2, ids_hash: '', oldest_at: at },
      { count: 2, ids_hash: 'a', oldest_at: 'soon' },
      { count: 'two', ids_hash: 'a', oldest_at: at },
      'waiting',
    ])
      expect(WorkerStatusItem.parse({ thread_id: 'trip', state: 'live', waiting: bad })).toEqual({
        thread_id: 'trip',
        state: 'live',
      })
  })

  it('an older page (no field in its schema) drops it and keeps the rest', () => {
    // what an older build does with a field it does not know: the object schema is not strict, so the key is stripped
    const older = WorkerStatusItem.omit({ waiting: true })
    expect(older.parse({ thread_id: 'trip', state: 'live', waiting })).toEqual({ thread_id: 'trip', state: 'live' })
  })
})

describe('thread.session.control main_take', () => {
  const base = {
    v: 1,
    type: 'thread.session.control',
    id: '01JBF3V7Q8K2M4N6P8R0S1T2V3',
    ts: at,
    device_id: 'd_abcdefghijklmnopqrst',
    osig: 'A'.repeat(86),
    control_id: '01JBF3V7Q8K2M4N6P8R0S1T2V4',
    thread_id: 'trip',
  }
  it('carries the hash of the list the owner saw', () => {
    const r = ThreadSessionControlFrame.safeParse({ ...base, action: 'main_take', ids_hash: waiting.ids_hash })
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true)
  })
  it('a main_take with no list, or another action naming one, is refused', () => {
    expect(ThreadSessionControlFrame.safeParse({ ...base, action: 'main_take' }).success).toBe(false)
    expect(ThreadSessionControlFrame.safeParse({ ...base, action: 'park', ids_hash: 'x' }).success).toBe(false)
    expect(ThreadSessionControlFrame.safeParse({ ...base, action: 'park' }).success).toBe(true)
  })
  it('the feature has its own name, versioned', () => {
    expect(MAIN_TAKE_FEATURE).toBe('main-take/1')
  })
})
