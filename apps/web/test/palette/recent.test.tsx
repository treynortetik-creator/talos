// The palette with an empty box starts with the threads opened last; typing forgives a slip or a missing accent; and what this
import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { readOpens, recordOpen, withOpens } from '../../src/features/palette/frecency.ts'
import { buildItems, type ItemInput } from '../../src/features/palette/items.ts'
import { OPENS_KEY } from '../../src/features/palette/opensKey.ts'
import { usePalette } from '../../src/features/palette/store.ts'
import { DEFAULT_KEYMAP } from '../../src/lib/keymap.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

const NOW = Date.UTC(2026, 9, 23)
const MIN = 60_000
const NAMES = ['Garden', 'Reseña del libro', 'Taxes', 'Release list', 'Relay notes']
const threads = NAMES.map((name, n) => ({ id: `t${n}`, name }))
const base: ItemInput = {
  mode: 'palette',
  query: '',
  keymap: DEFAULT_KEYMAP,
  macApp: false,
  mac: true,
  showKeys: true,
  threads,
  cards: [],
  currentThreadId: null,
  commands: [],
  hasSession: false,
  hasSidebar: false,
}
const items = (over: Partial<ItemInput> = {}) => {
  const i = { ...base, ...over }
  return buildItems({ ...i, now: NOW, threads: withOpens(i.threads, i.currentThreadId) })
}
const labels = (over: Partial<ItemInput> = {}) => items(over).map((i) => i.label)

const realMatchMedia = window.matchMedia
beforeEach(() => localStorage.clear())
afterEach(() => {
  act(() => usePalette.getState().close())
  cleanup()
  localStorage.clear()
  window.matchMedia = realMatchMedia
  vi.restoreAllMocks()
})

describe('an empty box', () => {
  it('lists the threads opened last first, each thread once, without the one on screen', () => {
    recordOpen('t0', threads, undefined, NOW - 3 * MIN)
    recordOpen('t2', threads, undefined, NOW - 2 * MIN)
    recordOpen('t4', threads, undefined, NOW - MIN)
    const got = labels({ currentThreadId: 't4' })
    expect(got.slice(0, 2)).toEqual(['Taxes', 'Garden'])
    for (const n of NAMES)
      expect(
        got.filter((l) => l === n),
        n,
      ).toHaveLength(1)
    expect(got.at(-1)).toBe(DEFAULT_KEYMAP.find((e) => e.id === 'searchMessages')?.label)
  })
})

describe('what this device remembers', () => {
  it('forgets a thread that was archived or deleted', () => {
    recordOpen('t0', threads)
    recordOpen('t1', threads.slice(1, 3))
    expect([...readOpens().keys()]).toEqual(['t1'])
  })
  it('is emptied at sign-out', async () => {
    recordOpen('t0', threads, 'gar')
    await clearLocalData(createMemoryStorage())
    expect(localStorage.getItem(OPENS_KEY)).toBeNull()
  })
})
