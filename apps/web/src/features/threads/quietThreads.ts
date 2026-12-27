// Ported from t3code apps/server/src/orchestration-v2/ThreadSettlementService.ts, commit b5f6e1c8d40b9361d9fc890f48066ac1fd64b8f0, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// (threadActivityAtMs, isAutoSettlementCandidate and the seven days of resolveAutoSettlementAt; the closed group still shows the
// thread on screen, as routeThreadOnly in packages/client-runtime/src/state/threadList.ts does.)
//
// Quiet threads: one nobody has used for a week is listed in a folded group at the end of the thread lists. The relay
// says when each was last used and which ones the owner put to sleep (sleep.tsx); a new message brings a thread back by itself,
// and the Mac, the agent and the archive know nothing of it. When this device cannot tell, the thread stays where it is.
import {
  type CardT,
  cardExpiryMs,
  type MessageT,
  ownValue,
  type ThreadT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { useMemo, useSyncExternalStore } from 'react'
import { cardSeqOf } from '../../lib/cardCache.ts'
import { type ClientState, useTalos } from '../../lib/client.ts'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { cardUsedMs, isoMs, rowsUsedMs } from '../../lib/lastUsed.ts'
import { freshStatus } from '../../lib/threadStatus.ts'
import { useRelayNow } from '../cards/util.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { groupSubThreads, type ThreadGroup } from './subThreads.ts'

/** A thread is quiet after this long without use. */
const QUIET_AFTER_MS = 7 * 86_400_000

type QuietState = Pick<
  ClientState,
  'threads' | 'messages' | 'unread' | 'statuses' | 'cards' | 'lastUsed' | 'missedBefore' | 'threadUse'
> & {
  /** The main thread's id; undefined until the settings have arrived. */
  mainThread: string | undefined
  workers: WorkersStatusT | undefined
  /** Ids of the owner's messages that are waiting to be sent, or did not go through. */
  unsent: ReadonlySet<string>
}

type RowFacts = {
  /** The time of the newest row. */
  usedAt: number
  /** The relay's number of the newest row. */
  seq: number
  /** One of the owner's messages never reached the agent: it waits for Edit or Delete, whatever was said after it. */
  lost: boolean
}

/** What a thread's rows say. A list never changes in place, so each one is looked through once. */
const factsOf = new WeakMap<readonly MessageT[], RowFacts>()
function rowFacts(rows: readonly MessageT[]): RowFacts {
  let facts = factsOf.get(rows)
  if (!facts) {
    facts = {
      usedAt: rowsUsedMs(rows),
      seq: rows.reduce((n, m) => Math.max(n, m.seq ?? 0), 0),
      lost: rows.some((m) => m.receipt === 'not_delivered'),
    }
    factsOf.set(rows, facts)
  }
  return facts
}

/** The thread waits for the owner, or something in it is still going on. */
function isOpen(s: QuietState, id: string, rows: readonly MessageT[], cards: readonly CardT[], now: number): boolean {
  if ((ownValue(s.unread, id) ?? 0) > 0) return true
  if ((freshStatus(ownValue(s.statuses, id), now)?.state ?? 'idle') !== 'idle') return true
  if (cards.some((c) => c.state === 'pending' && !(cardExpiryMs(c) <= now))) return true
  // any row, not only the newest: the app's own note about a failed message comes after it
  if (rowFacts(rows).lost || (s.unsent.size > 0 && rows.some((m) => s.unsent.has(m.id)))) return true
  const w = s.workers?.threads.find((x) => x.thread_id === id)
  if (!w) return false
  // its own session: at work, about to be, or stopped by something the owner has to see
  if (w.state === 'starting' || w.state === 'busy' || w.state === 'failed') return true
  return !!(w.turn_started_at || w.needs_you || w.waiting || w.deaf || w.error || w.wakes?.length || w.wakes_total)
}

type UsedState = Pick<
  QuietState,
  'messages' | 'statuses' | 'cards' | 'lastUsed' | 'missedBefore' | 'threadUse' | 'workers'
>
/** When the thread was last used (ms), as far as this device knows. */
export function threadUsedMs(s: UsedState, t: ThreadT): number {
  const use = s.threadUse
  return Math.max(
    rowFacts(ownValue(s.messages, t.id) ?? []).usedAt,
    ownValue(s.lastUsed ?? {}, t.id) ?? 0,
    // the relay knows every use since it began to; without it, it may have been used in rows this device never got
    use ? isoMs(ownValue(use.used, t.id)) || isoMs(use.since) : (s.missedBefore ?? 0),
    isoMs(t.created_at),
    isoMs(ownValue(s.statuses, t.id)?.since),
    isoMs(s.workers?.threads.find((x) => x.thread_id === t.id)?.last_turn_at),
    ...s.cards.filter((c) => c.thread_id === t.id).map(cardUsedMs),
  )
}

function isQuiet(s: QuietState, t: ThreadT, now: number): boolean {
  if (t.id === s.mainThread || t.kind === 'system') return false
  const rows = ownValue(s.messages, t.id) ?? []
  const noted = ownValue(s.lastUsed ?? {}, t.id) ?? 0
  const use = s.threadUse
  // without the relay's word, a device that never loaded this thread cannot know when it was last used
  if (!use && rows.length === 0 && noted === 0) return false
  const cards = s.cards.filter((c) => c.thread_id === t.id)
  if (isOpen(s, t.id, rows, cards, now)) return false
  // put to sleep by hand: until something newer is in it
  const slept = ownValue(use?.asleep ?? {}, t.id)
  if (slept !== undefined && rowFacts(rows).seq <= slept && cards.every((c) => (cardSeqOf(c) ?? 0) <= slept))
    return true
  return threadUsedMs(s, t) < now - QUIET_AFTER_MS
}

/** The quiet threads. A parent and its sub-threads are one: they are quiet together, or none of them is. */
export function quietThreadIds(s: QuietState, now: number): string[] {
  if (s.mainThread === undefined) return []
  return groupSubThreads(s.threads.filter((t) => !t.archived))
    .map((g) => [g.thread, ...g.subs])
    .filter((all) => all.every((t) => isQuiet(s, t, now)))
    .flatMap((all) => all.map((t) => t.id))
}

function useUnsent(): ReadonlySet<string> {
  const queued = useConnectionMeta((m) => m.queuedIds)
  const failed = useConnectionMeta((m) => m.failed)
  return useMemo(() => new Set([...queued, ...Object.keys(failed)]), [queued, failed])
}

/** Work goes on in the thread or a side chat of it, or something there waits for the owner. Unread replies alone do not count. */
export function useBusyThread(id: string): boolean {
  const now = useRelayNow(30_000)
  const workers = useWorkersStatus()
  const unsent = useUnsent()
  return useTalos((s) => {
    const q = { ...s, unread: {}, mainThread: undefined, workers, unsent }
    return s.threads.some(
      (t) =>
        (t.id === id || (t.parent_id === id && !t.archived)) &&
        isOpen(
          q,
          t.id,
          ownValue(s.messages, t.id) ?? [],
          s.cards.filter((c) => c.thread_id === t.id),
          now,
        ),
    )
  })
}

export function useQuietThreadIds(): ReadonlySet<string> {
  const now = useRelayNow(30_000)
  const workers = useWorkersStatus()
  const unsent = useUnsent()
  // one string, so a message that changes nothing here re-renders nothing
  const ids = useTalos((s) =>
    quietThreadIds({ ...s, mainThread: s.config?.default_thread, workers, unsent }, now).join('\n'),
  )
  return useMemo(() => new Set(ids ? ids.split('\n') : []), [ids])
}

/** The groups that stay in the list, and the quiet ones that go under it. */
export function splitQuiet<T extends ThreadGroup<Pick<ThreadT, 'id' | 'parent_id'>>>(
  groups: readonly T[],
  quiet: ReadonlySet<string>,
): { live: T[]; quiet: T[] } {
  return {
    live: groups.filter((g) => !quiet.has(g.thread.id)),
    quiet: groups.filter((g) => quiet.has(g.thread.id)),
  }
}

// ---- whether the group is open (per device) -------------------------------------------------------------------------------

export const QUIET_OPEN_KEY = 'talos-quiet-open'

const listeners = new Set<() => void>()
function read(): boolean {
  try {
    return localStorage.getItem(QUIET_OPEN_KEY) === '1'
  } catch {
    return false
  }
}
let open = typeof window === 'undefined' ? false : read()

function show(next: boolean) {
  open = next
  for (const l of listeners) l()
}

export function setQuietOpen(next: boolean) {
  try {
    if (next) localStorage.setItem(QUIET_OPEN_KEY, '1')
    else localStorage.removeItem(QUIET_OPEN_KEY)
  } catch {}
  show(next)
}

/** Another tab on this device opened or closed it: follow. */
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === QUIET_OPEN_KEY || e.key === null) show(read())
  })
}

export function useQuietOpen(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    () => open,
    () => open,
  )
}
