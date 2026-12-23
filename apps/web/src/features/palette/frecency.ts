// Ported from t3code packages/shared/src/paletteSearch.ts, commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Which threads the owner uses most on this device, and what they typed to find them: the palette lists recent threads first
// and ranks matches by it. T3 keeps this on its server; here it stays in this browser's storage and goes at sign-out.
import {
  foldQueryWords,
  matchSearchFields,
  PICK_PREFIX_MIN_LENGTH,
  type WeightedSearchField,
  WHOLE_NAME,
} from '../../lib/paletteSearch.ts'
import { OPENS_KEY } from './opensKey.ts'

const DAY_MS = 24 * 60 * 60 * 1000
/** Open counts halve every two weeks. */
export const SEARCH_RECENCY_HALF_LIFE_MS = 14 * DAY_MS
/**
 * Opens closer together than this count once toward `score`, so flipping
 * between threads is not frequency. `openedAt` still advances so recency
 * survives reloads.
 */
export const THREAD_OPEN_DEDUPE_MS = 10 * 60 * 1000
const THREAD_SEARCH_PICK_LIMIT = 3
/** Picked queries are stored this long. */
const THREAD_SEARCH_PICK_MAX_LENGTH = 32
// Picks expire from the pick time; opening a thread another way must not extend their priority.
// They reorder word matches within a group, never the groups themselves.
const PICK_WINDOW_MS = 21 * DAY_MS

export type ThreadOpenStats = {
  readonly openedAt: number
  /** When `score` last went up, if that was not at `openedAt`. */
  readonly scoredAt?: number
  readonly score: number
  readonly picks: ReadonlyArray<{ readonly query: string; readonly at: number }>
}

/**
 * `query` as a pick is stored and compared: folded, then cut to the stored
 * length without splitting an emoji in two, so a long pick matches its query again.
 */
export function pickedQuery(query: string): string {
  // Without an exact query's quotes: the cut could keep one and drop the other.
  const cut = foldQueryWords(query).slice(0, THREAD_SEARCH_PICK_MAX_LENGTH)
  return (/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut).trim()
}

function decay(ageMs: number): number {
  return 2 ** (-Math.max(0, ageMs) / SEARCH_RECENCY_HALF_LIFE_MS)
}

/**
 * Next open stats after an open at `at`. `query` is the palette query that
 * picked the thread, when it was opened from search.
 */
export function recordThreadOpen(
  previous: ThreadOpenStats | null,
  at: number,
  query: string | undefined,
): ThreadOpenStats {
  const pick = pickedQuery(query ?? '')
  // Picks that no longer count are not kept.
  const earlier = (previous?.picks ?? []).filter((entry) => at - entry.at <= PICK_WINDOW_MS)
  const picks = pick
    ? [{ query: pick, at }, ...earlier.filter((entry) => entry.query !== pick)].slice(0, THREAD_SEARCH_PICK_LIMIT)
    : earlier
  const openedAt = previous === null ? at : Math.max(previous.openedAt, at)
  const lastScoredAt = previous === null ? null : (previous.scoredAt ?? previous.openedAt)
  if (previous !== null && lastScoredAt !== null && at - lastScoredAt < THREAD_OPEN_DEDUPE_MS) {
    return {
      ...previous,
      openedAt,
      ...(lastScoredAt !== openedAt ? { scoredAt: lastScoredAt } : {}),
      picks,
    }
  }
  const score = previous === null || lastScoredAt === null ? 1 : previous.score * decay(at - lastScoredAt) + 1
  return { openedAt, ...(at !== openedAt ? { scoredAt: at } : {}), score, picks }
}

export interface ThreadSearchSubject {
  readonly title: string
  /** Where it lives, shown beside it (a card's thread): it helps a match and never leads one. */
  readonly context?: string | undefined
  readonly opens?: ThreadOpenStats | undefined
}

// Use reorders matches of about the same quality but never turns a mid-word
// hit on a busy thread into a better result than a whole word on a quiet one.
const USE_BOOST_LIMIT = 2.5

/** Use before the cap: it orders threads whose capped scores tie. */
function threadUse(thread: ThreadSearchSubject, now: number): number {
  const opens = thread.opens ? thread.opens.score * decay(now - (thread.opens.scoredAt ?? thread.opens.openedAt)) : 0
  return 1 + 0.5 * Math.log2(1 + opens)
}

/** The latest pick of the thread for this query, while it lasts. */
function activePick(
  thread: ThreadSearchSubject,
  normalizedQuery: string,
  now: number,
): ThreadOpenStats['picks'][number] | undefined {
  // Stored picks are cut to a length, so compare the query cut the same way.
  const query = pickedQuery(normalizedQuery)
  const prefix = query.length >= PICK_PREFIX_MIN_LENGTH
  // The latest exact pick, else the latest pick the query starts.
  let exact: ThreadOpenStats['picks'][number] | undefined
  let latest: ThreadOpenStats['picks'][number] | undefined
  for (const pick of thread.opens?.picks ?? []) {
    if (now - pick.at > PICK_WINDOW_MS) continue
    if (pick.query === query && (exact === undefined || pick.at > exact.at)) exact = pick
    const matches = pick.query === query || (prefix && pick.query.startsWith(query))
    if (matches && (latest === undefined || pick.at > latest.at)) latest = pick
  }
  return exact ?? latest
}

/** Scores a thread (or a card, by its title and thread) for a folded query, or null when it does not match. */
export function scoreThreadSearch(
  normalizedQuery: string,
  thread: ThreadSearchSubject,
  now: number,
  options?: { readonly typos?: boolean },
) {
  const fields: WeightedSearchField[] = [{ value: thread.title, weight: 1, midWord: true }]
  if (thread.context) fields.push({ value: thread.context, weight: 0.25, context: true })
  const match = matchSearchFields(normalizedQuery, fields, options)
  if (match === null) return null
  const pick = activePick(thread, normalizedQuery, now)
  const use = threadUse(thread, now)
  return {
    score: match.quality * Math.min(USE_BOOST_LIMIT, use),
    use,
    quality: match.quality,
    wholeWords: match.wholeWords,
    // A thread's whole title never lifts its group over a command of that name.
    groupQuality: Math.min(match.quality, WHOLE_NAME - 0.01),
    strong: match.strong,
    ...(pick ? { pickedAt: pick.at } : {}),
    ...(pick?.query === pickedQuery(normalizedQuery) ? { pickedExactly: true } : {}),
  }
}

// ---- this device's copy ---------------------------------------------------------------------------------------------------

const OPENS_LIMIT = 200

const isStats = (v: unknown): v is ThreadOpenStats => {
  if (typeof v !== 'object' || v === null) return false
  const s = v as Record<string, unknown>
  return (
    Number.isFinite(s['openedAt']) &&
    Number.isFinite(s['score']) &&
    (s['scoredAt'] === undefined || Number.isFinite(s['scoredAt'])) &&
    Array.isArray(s['picks']) &&
    s['picks'].every((p) => typeof p?.query === 'string' && Number.isFinite(p?.at))
  )
}

/** What this device remembers. Blocked storage, or anything unreadable in it, counts as nothing. */
export function readOpens(): Map<string, ThreadOpenStats> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(OPENS_KEY) ?? '{}')
    return new Map(Object.entries(raw ?? {}).filter((e): e is [string, ThreadOpenStats] => isStats(e[1])))
  } catch {
    return new Map()
  }
}

/** Each thread with what this device remembers about opening it, and whether it is the one on screen (`viewing`). */
export function withOpens(threads: ReadonlyArray<{ id: string; name: string }>, viewing: string | null) {
  const opens = readOpens()
  return threads.map((t) => ({ id: t.id, name: t.name, opens: opens.get(t.id), onScreen: t.id === viewing }))
}

/** Notes that a thread was opened, with the palette query that found it. `existing` are the threads there are now: any other is forgotten. */
export function recordOpen(
  threadId: string,
  existing: ReadonlyArray<{ id: string }>,
  query?: string,
  at = Date.now(),
): void {
  const opens = readOpens()
  opens.set(threadId, recordThreadOpen(opens.get(threadId) ?? null, at, query))
  const keep = new Set(existing.map((t) => t.id))
  const kept = [...opens]
    .filter(([id]) => keep.has(id))
    .sort(([, a], [, b]) => b.openedAt - a.openedAt)
    .slice(0, OPENS_LIMIT)
  try {
    localStorage.setItem(OPENS_KEY, JSON.stringify(Object.fromEntries(kept)))
  } catch {
    // private window or full storage: nothing is remembered
  }
}
