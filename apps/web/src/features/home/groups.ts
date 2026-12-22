// Pure grouping for the Needs-you home (spec 8.2). Kept free of React so the order and counts are unit-testable.
import type { CardT, Host, InboxItemT, ThreadStatusT, ThreadT, WorkersStatusT } from '@talos-app/protocol'
import { ownValue } from '@talos-app/protocol'
import { finishedAt } from '../../lib/cardCache.ts'
import type { ClientState } from '../../lib/client.ts'
import { freshStatus, STALE_STATUS_MS } from '../../lib/threadStatus.ts'
import { awaitsOwner, isAltered } from '../cards/logic.ts'
import { sessionWords } from '../thread-sessions/words.ts'

export type HomeRow =
  | { kind: 'card'; id: string; card: CardT; thread: ThreadT | undefined; at: string }
  | {
      kind: 'thread'
      id: string
      thread: ThreadT
      status: ThreadStatusT | undefined
      unread: number
      at: string
      /** Why a thread under Needs you waits, in plain words. Only set on those rows, and on one snoozed out of there. */
      reason?: string
    }
  | { kind: 'snoozed'; id: string; item: InboxItemT; at: string }

export type HomeGroupId = 'flagged' | 'needs_you' | 'ready' | 'working' | 'done_today'
export type HomeGroup = { id: HomeGroupId; title: string; rows: HomeRow[] }

export type HomeModel = {
  groups: HomeGroup[]
  /** Pending, unexpired cards (minus locally snoozed ones) and needs-you threads without a card: the badge number. */
  needsYouCount: number
  /** "Up next" tab: queued threads, and what the owner snoozed (threads, open cards, inbox items). */
  upNext: HomeRow[]
}

export { STALE_STATUS_MS }

type Input = Pick<ClientState, 'cards' | 'threads' | 'statuses' | 'unread' | 'inbox'> &
  Partial<Pick<ClientState, 'connection' | 'presence'>> & {
    /** The last `workers.status`: a thread's own session can wait on the owner (sign-in, usage limit, a start held at a prompt) without any thread status or card. */
    workers?: WorkersStatusT | undefined
  }

/** Calendar-day key in `timeZone`; "today" means the same key as `nowMs`. */
function dayKey(ms: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(ms))
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' }).format(new Date(ms))
  }
}

export function buildHome(
  s: Input,
  o: {
    nowMs: number
    /** The relay's clock, for whether a card has expired (`cardExpiryMs` is the relay's); `nowMs` when absent. */
    cardNowMs?: number
    timeZone: string
    localSnoozed: ReadonlyMap<string, number>
    /** The agent's computer, for the words of a session's wait (the Mac's by default). */
    host?: Host | null
  },
): HomeModel {
  const thread = (id: string) => s.threads.find((t) => t.id === id)
  const snoozed = (id: string) => (o.localSnoozed.get(id) ?? 0) > o.nowMs
  // working/queued only count while fresh; an old row reads as idle here (D17)
  const statusOf = (id: string) => freshStatus(ownValue(s.statuses, id), o.nowMs)
  const stateOf = (id: string): ThreadStatusT['state'] | undefined => statusOf(id)?.state

  // A card whose hash doesn't match what the owner would see is never an ordinary "Needs you" row and never counts.
  const flagged: HomeRow[] = s.cards
    .filter((c) => c.state === 'pending' && isAltered(c))
    .map((card) => ({ kind: 'card', id: card.id, card, thread: thread(card.thread_id), at: card.created_at }))

  const pending = s.cards
    .filter((c) => awaitsOwner(c, o.cardNowMs ?? o.nowMs) && !snoozed(c.id))
    .sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at))
  const needs: HomeRow[] = pending.map((card) => ({
    kind: 'card',
    id: card.id,
    card,
    thread: thread(card.thread_id),
    at: card.created_at,
  }))

  // A thread with any awaiting card is covered by that card, snoozed or not: snoozing the card must not bring the thread back.
  const pendingThreads = new Set(pending.map((c) => c.thread_id))
  const coveredThreads = new Set(s.cards.filter((c) => awaitsOwner(c, o.cardNowMs ?? o.nowMs)).map((c) => c.thread_id))
  for (const c of flagged) if (c.kind === 'card') coveredThreads.add(c.card.thread_id)
  // What a thread's own session waits on, said as the thread screen says it (`sessionWords`): only while the Mac is reporting.
  const sessionWait = (id: string): { reason: string; since: string } | undefined => {
    const w = s.workers
    const item = w?.threads.find((x) => x.thread_id === id)
    if (!w || !item?.needs_you) return undefined
    // `workers.status` outlives the connection: with this page or the Mac offline (or neither given) it is the last picture, not a live wait
    if (s.connection !== 'online' || !s.presence?.bridge_online) return undefined
    const words = sessionWords({
      item,
      now: o.nowMs,
      supervisorOnline: w.supervisor_online,
      statusAt: w.at,
      governorResetsAt: w.governor.resets_at,
      timeZone: o.timeZone,
      host: o.host ?? null,
    })
    return words.tone === 'needs' ? { reason: words.short, since: item.needs_you.since } : undefined
  }
  // A thread waiting on the owner with no card: the agent marked it `needs_you` (set_status), or its own session sits at a
  // sign-in, a usage limit or a prompt at start (`workers.status`). It sits under Needs you after the cards, with or without unread replies.
  const flaggedThreads: HomeRow[] = s.threads
    .filter((t) => !t.archived && t.kind !== 'system' && !coveredThreads.has(t.id) && !snoozed(t.id))
    .flatMap((t): HomeRow[] => {
      const status = statusOf(t.id)
      const wait = sessionWait(t.id)
      // working, queued or on a call: that status says nothing about this wait, so its label and time are not used
      const agentWaits = status?.state === 'needs_you'
      if (!agentWaits && wait === undefined) return []
      return [
        {
          kind: 'thread',
          id: t.id,
          thread: t,
          status,
          unread: ownValue(s.unread, t.id) ?? 0,
          at: (agentWaits ? status?.since : wait?.since) ?? t.created_at,
          // the agent's own words first, then the session's cause, else a plain fallback
          reason: (agentWaits ? status?.label : undefined) ?? wait?.reason ?? 'Waiting for you',
        },
      ]
    })
  needs.push(...flaggedThreads)
  const listedAsNeeds = new Set(flaggedThreads.map((r) => r.id))
  // Ready for review: the agent has said something, nothing is running and nothing is waiting on a card.
  const ready: HomeRow[] = s.threads
    .filter((t) => !t.archived && t.kind !== 'system')
    .filter((t) => (ownValue(s.unread, t.id) ?? 0) > 0 && !pendingThreads.has(t.id) && !listedAsNeeds.has(t.id))
    .filter((t) => {
      const st = stateOf(t.id)
      return (st === undefined || st === 'idle') && !snoozed(t.id)
    })
    .map((t) => ({
      kind: 'thread',
      id: t.id,
      thread: t,
      status: statusOf(t.id),
      unread: ownValue(s.unread, t.id) ?? 0,
      at: statusOf(t.id)?.since ?? t.created_at,
    }))

  // an archived thread is in no list, so it is not working or up next on Home either
  const working: HomeRow[] = s.threads
    .filter((t) => !t.archived && stateOf(t.id) === 'working' && !snoozed(t.id) && !listedAsNeeds.has(t.id))
    .map((t) => ({
      kind: 'thread',
      id: t.id,
      thread: t,
      status: statusOf(t.id),
      unread: ownValue(s.unread, t.id) ?? 0,
      at: statusOf(t.id)?.since ?? t.created_at,
    }))

  // A snoozed thread waits in Up next until its snooze runs out, whatever it does meanwhile: a reply that lands after a
  // Working row was snoozed must still be somewhere on Home. An open card already stands for its thread, as in Ready.
  const snoozedThreads: HomeRow[] = s.threads
    .filter((t) => !t.archived && snoozed(t.id))
    .filter((t) => {
      const st = stateOf(t.id)
      if (st === 'working') return true
      if (st === 'queued' || t.kind === 'system' || pendingThreads.has(t.id)) return false // queued is listed below anyway
      return st === 'needs_you' || sessionWait(t.id) !== undefined || (ownValue(s.unread, t.id) ?? 0) > 0
    })
    .map((t) => {
      const wait = sessionWait(t.id)
      return {
        kind: 'thread',
        id: t.id,
        thread: t,
        status: statusOf(t.id),
        unread: ownValue(s.unread, t.id) ?? 0,
        at: statusOf(t.id)?.since ?? t.created_at,
        ...(wait ? { reason: wait.reason } : {}),
      }
    })

  const today = dayKey(o.nowMs, o.timeZone)
  const done: HomeRow[] = s.cards
    .filter((c) => c.state !== 'pending')
    .map((card) => ({ card, at: finishedAt(card) }))
    .filter(({ at }) => dayKey(Date.parse(at), o.timeZone) === today)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map(({ card, at }) => ({ kind: 'card', id: card.id, card, thread: thread(card.thread_id), at }))

  const upNext: HomeRow[] = [
    ...s.threads
      .filter((t) => !t.archived && stateOf(t.id) === 'queued' && !listedAsNeeds.has(t.id))
      .map(
        (t): HomeRow => ({
          kind: 'thread',
          id: t.id,
          thread: t,
          status: statusOf(t.id),
          unread: ownValue(s.unread, t.id) ?? 0,
          at: statusOf(t.id)?.since ?? t.created_at,
        }),
      ),
    ...snoozedThreads,
    ...s.inbox
      .filter((i) => i.state === 'snoozed')
      .map((item): HomeRow => ({ kind: 'snoozed', id: item.id, item, at: item.snooze_until ?? item.ts })),
    ...s.cards
      .filter((c) => awaitsOwner(c, o.cardNowMs ?? o.nowMs) && snoozed(c.id))
      .map(
        (card): HomeRow => ({ kind: 'card', id: card.id, card, thread: thread(card.thread_id), at: card.created_at }),
      ),
  ]

  return {
    needsYouCount: needs.length,
    upNext,
    groups: [
      ...(flagged.length > 0 ? [{ id: 'flagged' as const, title: "Can't verify", rows: flagged }] : []),
      { id: 'needs_you', title: 'Needs you', rows: needs },
      { id: 'ready', title: 'Ready for review', rows: ready },
      { id: 'working', title: 'Working', rows: working },
      { id: 'done_today', title: 'Done today', rows: done },
    ],
  }
}
