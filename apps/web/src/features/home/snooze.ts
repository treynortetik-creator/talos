// Local snoozes on this device, shared by Home and the nav badge so the two counts cannot drift: a snooze made on Home
// reaches every reader at once. The stored text is the truth; the map is parsed from it and kept while the text is unchanged.
import { useSyncExternalStore } from 'react'

const SNOOZE_KEY = 'talos.home.snoozed'

const listeners = new Set<() => void>()
/** Held only while storage is blocked (reads throw), so a snooze still lasts until the page is closed. */
let memoryRaw: string | null = null

function readRaw(): string {
  // a failed write left newer text here than storage holds (a full disk reads fine, with the old text)
  if (memoryRaw !== null) return memoryRaw
  try {
    return localStorage.getItem(SNOOZE_KEY) ?? '{}'
  } catch {
    return '{}'
  }
}

function parse(raw: string, nowMs: number): Map<string, number> {
  const out = new Map<string, number>()
  try {
    const value = JSON.parse(raw) as unknown
    if (value && typeof value === 'object' && !Array.isArray(value))
      for (const [id, until] of Object.entries(value))
        if (typeof until === 'number' && until > nowMs) out.set(id, until)
  } catch {
    /* unreadable: start empty */
  }
  return out
}

/** Snoozes kept on this device, minus any that already ran out. A bad or missing store reads as none. */
export function loadSnoozed(nowMs: number): Map<string, number> {
  return parse(readRaw(), nowMs)
}

export function saveSnoozed(map: ReadonlyMap<string, number>, nowMs: number): void {
  const raw = JSON.stringify(Object.fromEntries([...map].filter(([, until]) => until > nowMs)))
  try {
    localStorage.setItem(SNOOZE_KEY, raw)
    memoryRaw = null
  } catch {
    memoryRaw = raw // no storage: the snooze holds until he leaves the page
  }
  for (const l of listeners) l()
}

let cache: { raw: string; map: ReadonlyMap<string, number> } | null = null
function snapshot(): ReadonlyMap<string, number> {
  const raw = readRaw()
  if (cache?.raw !== raw) cache = { raw, map: parse(raw, 0) }
  return cache.map
}
export function subscribeSnoozed(fn: () => void): () => void {
  listeners.add(fn)
  globalThis.addEventListener?.('storage', fn) // the pet's feed also runs without a window
  return () => {
    listeners.delete(fn)
    globalThis.removeEventListener?.('storage', fn)
  }
}

/** The live snoozes (entries that ran out are still in the map; `buildHome` compares each to the clock). */
export function useLocalSnoozed(): ReadonlyMap<string, number> {
  return useSyncExternalStore(subscribeSnoozed, snapshot, snapshot)
}
