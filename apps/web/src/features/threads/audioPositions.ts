// Saved positions of the message audio player (audioPlayer.ts re-exports what the rest of the app reads): per media_id, newest 50.
// A convenience only: every storage call is guarded, and an in-memory copy keeps working when storage is blocked (private window).
export const MAX_SAVED = 50
/** A saved position this close to the end is not resumed: the clip is treated as heard. */
export const NEAR_END_S = 5
export const POSITIONS_KEY = 'talos.audio.pos'

/** The player's store bumps `rev` when a saved position changes, so rows showing one redraw. */
let changed: () => void = () => {}
export function onPositionsChanged(fn: () => void): void {
  changed = fn
}

type Saved = { t: number; at: number }
// The copy used while storage cannot be read, or holds changes it could not write (a private window, a full quota). Otherwise the
// stored value is the one truth: another tab saves into the same key, so every read and every change goes through storage again
// (read, merge one change, write).
let memory = new Map<string, Saved>()
let memoryOnly = false
// What this tab changed since its last good write: a clip and its new spot, or t null for a finish or an eviction. Only these may
// be put back into storage after a failed write; whatever else the copy holds was read from storage, so a clip missing there now was
// finished (or pushed out by the newest 50) in another tab and stays gone.
let unsaved = new Map<string, { t: number | null; at: number }>()
// The stored text as this tab last saw or wrote it; a different text later means another tab wrote in between.
let seenRaw: string | null = null

/** The stored map, read fresh; null when storage cannot be read. A damaged value reads as empty. */
function readStored(): { map: Map<string, Saved>; raw: string | null } | null {
  let text: string | null
  try {
    text = localStorage.getItem(POSITIONS_KEY)
  } catch {
    return null
  }
  const m = new Map<string, Saved>()
  try {
    const raw = JSON.parse(text ?? '[]') as unknown
    if (Array.isArray(raw))
      for (const e of raw) {
        if (Array.isArray(e) && typeof e[0] === 'string' && Number.isFinite(e[1]) && Number.isFinite(e[2]))
          m.set(e[0], { t: e[1], at: e[2] })
      }
  } catch {
    /* a damaged value: start empty */
  }
  return { map: m, raw: text }
}

/**
 * The stored map with this tab's unsaved changes put on top, per clip and by save time. A clip this tab finished is removed unless
 * storage has a newer save of it. An unsaved clip storage lacks is added back only when no other tab has written since this tab last
 * saw the key: if one has, it may have finished that clip, and storage cannot say (no tombstone is kept), so it is dropped. Losing an
 * old resume point is the cheaper mistake; bringing a finished clip back is the one the tabs must not make.
 */
function mergeUnsaved(read: { map: Map<string, Saved>; raw: string | null }): {
  map: Map<string, Saved>
  rest: Map<string, { t: number | null; at: number }>
} {
  const map = read.map
  const rest = new Map<string, { t: number | null; at: number }>()
  const quiet = read.raw === seenRaw
  for (const [id, u] of unsaved) {
    const there = map.get(id)
    if (u.t === null) {
      if (there && there.at <= u.at) map.delete(id)
      if (there && there.at > u.at) continue
      rest.set(id, u)
    } else if (there ? u.at > there.at : quiet) {
      map.set(id, { t: u.t, at: u.at })
      rest.set(id, u)
    }
  }
  return { map, rest }
}

/**
 * The positions as they are now, and which of them only this tab holds. While writes fail this is not a pure read: it also settles
 * `unsaved` and `seenRaw` against the text just read, so a read by a row and a read by a save leave the same state.
 */
function currentPositions(): { map: Map<string, Saved>; rest: Map<string, { t: number | null; at: number }> } {
  const read = readStored()
  if (!read) return { map: memory, rest: unsaved }
  if (!memoryOnly) {
    seenRaw = read.raw
    return { map: read.map, rest: unsaved }
  }
  const merged = mergeUnsaved(read)
  // The merge has taken what it could from this tab: what is left is this tab's to keep, and the text read is the one it has now
  // seen, so a clip saved from here on is not dropped for another tab's earlier write.
  unsaved = merged.rest
  seenRaw = read.raw
  return merged
}

/** Keeps the newest MAX_SAVED by save time; on a tie the one inserted later stays. */
function evictOldest(m: Map<string, Saved>, rest: Map<string, { t: number | null; at: number }>): void {
  if (m.size <= MAX_SAVED) return
  const oldest = [...m.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, m.size - MAX_SAVED)
  // An evicted clip goes the way of a finished one: its unsaved spot is not put back by a later merge, and neither is an older spot
  // storage may still hold from before this tab finished it.
  for (const [id, v] of oldest) {
    m.delete(id)
    rest.set(id, { t: null, at: v.at })
  }
}

function writeStored(m: Map<string, Saved>, rest: Map<string, { t: number | null; at: number }>): void {
  memory = m
  unsaved = rest
  try {
    const text = JSON.stringify([...m.entries()].map(([id, v]) => [id, v.t, v.at]))
    localStorage.setItem(POSITIONS_KEY, text)
    seenRaw = text
    unsaved = new Map()
    memoryOnly = false
  } catch {
    // private window, quota or blocked storage: the in-memory copy answers until a write gets through
    memoryOnly = true
  }
}

export function savedPosition(mediaId: string): number {
  return currentPositions().map.get(mediaId)?.t ?? 0
}

export function storePosition(mediaId: string, t: number | null): void {
  const { map: m, rest } = currentPositions()
  const at = Date.now()
  if (t === null) {
    if (!m.delete(mediaId)) return
    rest.set(mediaId, { t: null, at })
    evictOldest(m, rest)
  } else {
    // Re-insert so a tie in save time evicts the older insertion first.
    m.delete(mediaId)
    m.set(mediaId, { t, at })
    rest.set(mediaId, { t, at })
    evictOldest(m, rest)
  }
  writeStored(m, rest)
  changed()
}

/** Sign-out (audit D21): the positions say what he listened to, so they go with the chats. */
export function clearSavedPositions(): void {
  memory = new Map()
  unsaved = new Map()
  seenRaw = null
  memoryOnly = false
  try {
    localStorage.removeItem(POSITIONS_KEY)
  } catch {
    /* ignore */
  }
  changed()
}

/** Where a clip starts: the saved spot, unless it is close to the end (then from the top). */
export function resumeAt(mediaId: string, durationS: number): number {
  const t = savedPosition(mediaId)
  if (!(t > 0)) return 0
  if (durationS > 0 && durationS - t < NEAR_END_S) return 0
  return t
}

/** Test only: forget the in-memory copy, so the next read comes from storage. */
export function __resetPositionsForTests(): void {
  memory = new Map()
  unsaved = new Map()
  seenRaw = null
  memoryOnly = false
}
