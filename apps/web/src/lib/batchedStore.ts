// A zustand vanilla store whose subscribers can be told once about a run of changes.
// Idea after pingdotgg/t3code packages/client-runtime/src/state/threads.ts `receiveItems` (replayed items applied in one
// state change), MIT, Copyright (c) 2026 T3 Tools Inc.
import { createStore, type StoreApi } from 'zustand/vanilla'

export function createBatchedStore<T extends object>(
  init: () => T,
): { store: StoreApi<T>; batch: (fn: () => void) => void } {
  const raw = createStore<T>(init)
  const subs = new Set<(s: T, prev: T) => void>()
  let depth = 0
  let heldPrev: T | undefined
  raw.subscribe((s, prev) => {
    if (depth > 0) {
      heldPrev ??= prev
      return
    }
    for (const l of [...subs]) l(s, prev)
  })
  const store: StoreApi<T> = {
    ...raw,
    subscribe: (l) => {
      subs.add(l)
      return () => {
        subs.delete(l)
      }
    },
  }
  const batch = (fn: () => void) => {
    depth++
    try {
      fn()
    } finally {
      depth--
      if (depth === 0 && heldPrev !== undefined) {
        const prev = heldPrev
        heldPrev = undefined
        const s = raw.getState()
        // nothing changed in the end (every key is the same value): nobody is told
        const same = (Object.keys(s) as (keyof T)[]).every((k) => Object.is(s[k], prev[k]))
        if (!same) for (const l of [...subs]) l(s, prev)
      }
    }
  }
  return { store, batch }
}
