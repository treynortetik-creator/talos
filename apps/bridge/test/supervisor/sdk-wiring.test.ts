// The SDK runner's thread list is read from config.json only when it changed (or after a while, for the plugin files beside it), not
// every second: the pane lifecycle reads it each pass already, and the runner's tick must not double that for every owner.
import { describe, expect, it } from 'bun:test'
import { cachedThreads } from '../../src/supervisor/sdk-wiring.ts'

describe('cachedThreads', () => {
  it('reads once while the file’s stamp is the same, again when it changes, and again after the age limit', () => {
    let reads = 0
    let stamp = 'a'
    let now = 0
    const get = cachedThreads(
      () => [`read ${++reads}`],
      () => stamp,
      () => now,
      1_000,
    )
    expect(get()).toEqual(['read 1'])
    expect(get()).toEqual(['read 1'])
    expect(reads).toBe(1)
    stamp = 'b'
    expect(get()).toEqual(['read 2'])
    now = 999
    expect(get()).toEqual(['read 2'])
    now = 1_001
    expect(get()).toEqual(['read 3'])
    expect(reads).toBe(3)
  })

  it('never keeps an unreadable answer: null is asked again next time', () => {
    let reads = 0
    const get = cachedThreads(
      () => (++reads === 1 ? null : ['ok']),
      () => 'same',
      () => 0,
    )
    expect(get()).toBeNull()
    expect(get()).toEqual(['ok'])
    expect(get()).toEqual(['ok'])
    expect(reads).toBe(2)
  })
})
