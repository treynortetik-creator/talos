// The workers.status picture holds at most 40 threads; a thread with messages waiting for the owner is never the one cut off.
import { describe, expect, test } from 'bun:test'
import type { WorkerStatusItemT } from '@talos-app/protocol'
import { capThreads } from '../src/router/workers-status.ts'

const item = (n: number, waiting = false): WorkerStatusItemT =>
  ({
    thread_id: `t${n}`,
    state: 'live',
    ...(waiting ? { waiting: { count: 1, ids_hash: 'abc', oldest_at: '2026-12-15T10:00:00.000Z' } } : {}),
  }) as WorkerStatusItemT

describe('capThreads', () => {
  test('a short list is returned as it is', () => {
    const l = [item(1), item(2)]
    expect(capThreads(l)).toEqual(l)
  })

  test('a thread past the 40th with a waiting message stays; the order is kept', () => {
    const l = Array.from({ length: 45 }, (_, i) => item(i, i === 44))
    const out = capThreads(l)
    expect(out).toHaveLength(40)
    expect(out.map((i) => i.thread_id)).toContain('t44')
    expect(out.map((i) => i.thread_id)).not.toContain('t39') // one of the plain ones made room
    const ids = out.map((i) => Number(i.thread_id.slice(1)))
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
  })

  test('without waiting threads it is the first 40', () => {
    const l = Array.from({ length: 45 }, (_, i) => item(i))
    expect(capThreads(l).map((i) => i.thread_id)).toEqual(l.slice(0, 40).map((i) => i.thread_id))
  })
})
