import { expect, test } from 'vitest'
import { recordMissFor } from '../../src/hooks/ingest.ts'

test('an unknown-connection flood from one address costs the same per request, not more and more', () => {
  const now = 1_000_000
  const rt = { now: () => now } as never
  const time = (n: number) => {
    const t0 = performance.now()
    for (let i = 0; i < n; i++) recordMissFor(rt, '203.0.113.9')
    return performance.now() - t0
  }
  const early = time(2000)
  time(40_000)
  const late = time(2000)
  expect(late).toBeLessThan(early * 5 + 5)
})

test('the 6th miss in a minute is over the limit, and stays over while the flood goes on', () => {
  let now = 1_000_000
  const rt = { now: () => now } as never
  const results = Array.from({ length: 8 }, () => recordMissFor(rt, '203.0.113.10'))
  expect(results).toEqual([false, false, false, false, false, true, true, true])
  now += 61_000
  expect(recordMissFor(rt, '203.0.113.10')).toBe(false)
})
