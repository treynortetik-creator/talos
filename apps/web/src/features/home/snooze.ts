// The snoozes as this device shows them, shared by Home and the nav badge so the two counts cannot drift: a snooze made on Home
// reaches every reader at once. The stored text is what is drawn; the map is parsed from it and kept while the text is unchanged.
// The owner's other devices get them through the config (SnoozeSync.tsx sends and takes them over).
// Rows named `hint:*` are not snoozes: they remember which first-use hints this person has seen (features/hints), far in the
// future, so every device knows it. Nothing on Home or the bell looks them up, since those read rows by a card's or thread's id.
import { type AgentConfigT, type CardT, cardExpiryMs, type SnoozeT } from '@talos-app/protocol'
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

function put(map: Map<string, number>, id: string, s: SnoozeT | null): void {
  map.delete(id)
  for (const key of [...map.keys()]) if (key.startsWith(waitPrefix(id))) map.delete(key)
  if (!s) return
  map.set(id, Date.parse(s.until))
  if (s.wait !== undefined) map.set(waitPrefix(id) + s.wait, Date.parse(s.until))
}

/** Keeps, or with no time ends, the snooze of one row, over what is stored now. `wait` is `HomeRow.wait`. */
export function setSnooze(id: string, until: number | undefined, wait?: string): void {
  const nowMs = Date.now()
  const s =
    until === undefined ? null : { until: new Date(until).toISOString(), ...(wait === undefined ? {} : { wait }) }
  saveUnshared({ ...loadUnshared(), [id]: { s } }) // first: the save below tells SnoozeSync there is something to send
  const map = loadSnoozed(nowMs)
  put(map, id, s)
  saveSnoozed(map, nowMs)
}

const UNSHARED_KEY = 'talos.home.snoozed.unshared'
/**
 * A change made here that the owner's config does not show yet: the snooze, or null for one ended. `rev`: it was handed over
 * while the config stood there, and the Mac has not answered. Once the config has moved on, the config is right.
 */
export type Unshared = Record<string, { s: SnoozeT | null; rev?: number }>
let memoryUnshared: string | null = null

/** With nothing stored yet, every snooze kept here is from before snoozes were shared, so none is in the config. */
export function loadUnshared(): Unshared {
  try {
    const raw = memoryUnshared ?? localStorage.getItem(UNSHARED_KEY)
    if (raw !== null) return (JSON.parse(raw) as Unshared | null) ?? {}
  } catch {
    return {}
  }
  const map = loadSnoozed(Date.now())
  const out: Unshared = {}
  for (const [id, until] of map) {
    if (id.startsWith('wait:')) continue
    const wait = [...map.keys()].find((key) => key.startsWith(waitPrefix(id)))?.slice(waitPrefix(id).length)
    out[id] = { s: { until: new Date(until).toISOString(), ...(wait === undefined ? {} : { wait }) } }
  }
  return out
}

export function saveUnshared(rows: Unshared): void {
  const raw = JSON.stringify(rows)
  try {
    localStorage.setItem(UNSHARED_KEY, raw)
    memoryUnshared = null
  } catch {
    memoryUnshared = raw
  }
}

/** At sign-out: a snooze made for this Talos, sent or not, never reaches the next one paired in this browser. */
export function forgetSnoozes(): void {
  memoryRaw = null
  memoryUnshared = null
  try {
    localStorage.removeItem(SNOOZE_KEY)
    localStorage.removeItem(UNSHARED_KEY)
  } catch {}
  for (const l of listeners) l()
}

/** Takes over the snoozes of the owner's config, with this device's own changes that are not in it yet on top. */
export function takeShared(config: Pick<AgentConfigT, 'rev' | 'snoozed'>): void {
  const nowMs = Date.now()
  const unshared = Object.fromEntries(
    Object.entries(loadUnshared()).filter(([, c]) => c.rev === undefined || c.rev === config.rev),
  )
  saveUnshared(unshared)
  const map = new Map<string, number>()
  for (const [id, s] of Object.entries(config.snoozed ?? {})) put(map, id, s)
  for (const [id, c] of Object.entries(unshared)) put(map, id, c.s)
  const now = loadSnoozed(nowMs)
  const next = [...map].filter(([, until]) => until > nowMs)
  if (next.length !== now.size || next.some(([key, until]) => now.get(key) !== until)) saveSnoozed(map, nowMs)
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

/**
 * When a held-back card is back, on this device's clock; undefined when it is not held back. The snooze may come from a device
 * whose clock is ahead, so its end alone is not trusted: `SNOOZE_LEAD_MS` before the card expires (the relay's clock) it is back,
 * whatever the snooze says.
 */
export function cardBackAt(
  map: ReadonlyMap<string, number>,
  card: Pick<CardT, 'id' | 'expires_at' | 'relay_expires_at'>,
  nowMs: number,
  relayNowMs: number,
): number | undefined {
  const back = Math.min(map.get(card.id) ?? 0, nowMs + cardExpiryMs(card) - relayNowMs - SNOOZE_LEAD_MS)
  return back > nowMs ? back : undefined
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
