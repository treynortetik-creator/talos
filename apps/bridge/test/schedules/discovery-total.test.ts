// The whole discovery's budget: 10 s in the product; a test that widens the per-call budget gets twice that per-call budget
// when it is larger, so a starved machine is not cut short by the fixed total. `totalMs`, when given, always wins.
import { describe, expect, test } from 'bun:test'
import { discoveryTotalMs } from '../../src/schedules/discovery.ts'

describe('discoveryTotalMs', () => {
  test('no seam: the product total of 10 s', () => {
    expect(discoveryTotalMs({})).toBe(10_000)
  })
  test('a per-call budget of 3 s keeps the 10 s total', () => {
    expect(discoveryTotalMs({ timeoutMs: 3000 })).toBe(10_000)
  })
  test('a per-call budget of 15 s gives a 30 s total', () => {
    expect(discoveryTotalMs({ timeoutMs: 15_000 })).toBe(30_000)
  })
  test('an explicit totalMs wins over the per-call budget', () => {
    expect(discoveryTotalMs({ timeoutMs: 15_000, totalMs: 4000 })).toBe(4000)
  })
})
