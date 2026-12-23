// Local snoozes on this device, shared by Home and the nav badge so the two counts cannot drift: a snooze made on Home
// reaches every reader at once. The stored text is the truth; the map is parsed from it and kept while the text is unchanged.
import { type CardT, cardExpiryMs } from '@talos-app/protocol'
import { useSyncExternalStore } from 'react'

const SNOOZE_KEY = 'talos.home.snoozed'

export const SNOOZE_MS = 60 * 60_000
/** A snoozed card is back under Needs you at least this long before it expires, so there is time to answer it. */
const SNOOZE_LEAD_MS = 5 * 60_000
/** A shorter snooze than this is not worth offering. */
const SNOOZE_MIN_MS = 60_000

/**
 * When a card snoozed now comes back, on this device's clock: at `untilMs` (the time the owner chose, else in an hour),
 * or `SNOOZE_LEAD_MS` before it expires if that is sooner. Null when too little time is left to snooze it. The expiry is on the relay's clock, so it is measured from `relayNowMs`.
 */
export function cardSnoozeEnd(
  card: Pick<CardT, 'expires_at' | 'relay_expires_at'>,
  nowMs: number,
  relayNowMs: number,
  untilMs = nowMs + SNOOZE_MS,
): number | null {
  const room = cardExpiryMs(card) - relayNowMs - SNOOZE_LEAD_MS
  return room >= SNOOZE_MIN_MS ? Math.min(untilMs, nowMs + room) : null
}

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

// Beside a snoozed thread's own entry stands the wait it was snoozed for, under a key no id can have.
const waitPrefix = (id: string) => `wait:${id}@`

/** Keeps, or with no time ends, this device's snooze of one row, over what is stored now. `wait` is `HomeRow.wait`. */
export function setSnooze(id: string, until: number | undefined, wait?: string): void {
  const nowMs = Date.now()
  const map = loadSnoozed(nowMs)
  map.delete(id)
  for (const key of [...map.keys()]) if (key.startsWith(waitPrefix(id))) map.delete(key)
  if (until !== undefined) {
    map.set(id, until)
    if (wait !== undefined) map.set(waitPrefix(id) + wait, until)
  }
  saveSnoozed(map, nowMs)
}

/**
 * Whether a row is held back now. A thread snoozed while it waited is held back for that wait only: when it waits for
 * something new, that shows at once.
 */
export function isSnoozed(map: ReadonlyMap<string, number>, nowMs: number, id: string, wait?: string): boolean {
  if ((map.get(id) ?? 0) <= nowMs) return false
  if (wait === undefined || map.has(waitPrefix(id) + wait)) return true
  return ![...map.keys()].some((key) => key.startsWith(waitPrefix(id)))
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
