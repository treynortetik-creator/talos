// Pure grouping for the Needs-you home (spec 8.2). Kept free of React so the order and counts are unit-testable.
import type { CardT, Host, InboxItemT, ThreadStatusT, ThreadT, WorkersStatusT } from '@talos-app/protocol'
import { liveSessionWait, ownValue, threadsWaitingWithoutCard } from '@talos-app/protocol'
import { finishedAt } from '../../lib/cardCache.ts'
import type { ClientState } from '../../lib/client.ts'
import { calendarDays } from '../../lib/format.ts'
import { freshStatus, STALE_STATUS_MS } from '../../lib/threadStatus.ts'
import { awaitsOwner, isAltered } from '../cards/logic.ts'
import { type MainWait, mainWaitThread } from '../thread-sessions/mainWait.ts'
import { sessionWords } from '../thread-sessions/words.ts'
import { cardBackAt, isSnoozed } from './snooze.ts'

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
      /** Main's own wait: it ends at the Mac, never by reading the thread. */
      mainWait?: true
      /** When what the thread waits for began: a snooze holds back this wait, not the thread's next one. */
      wait?: string
    }
  | { kind: 'snoozed'; id: string; item: InboxItemT; at: string }

export type HomeGroupId = 'flagged' | 'needs_you' | 'ready' | 'working' | 'done_today'
export type HomeGroup = { id: HomeGroupId; title: string; rows: HomeRow[] }

export type HomeModel = {
  groups: HomeGroup[]
  /** Pending, unexpired cards (minus locally snoozed ones) and needs-you threads without a card, Main's own wait included: the badge number. */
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

export function buildHome(
  s: Input,
  o: {
    nowMs: number
    /** The relay's clock, for whether a card has expired (`cardExpiryMs` is the relay's); `nowMs` when absent. */
    cardNowMs?: number
    /** The zone "Done today" counts its day in; this device's own when absent, as thread separators do. */
    timeZone?: string
    localSnoozed: ReadonlyMap<string, number>
    /** The agent's computer, for the words of a session's wait (the Mac's by default). */
    host?: Host | null
    /** Main's own session waits for the owner (thread-sessions/mainWait.ts); absent while the app or the Mac is offline. */
    mainWait?: MainWait | undefined
  },
): HomeModel {
  const thread = (id: string) => s.threads.find((t) => t.id === id)
  const snoozed = (id: string) => isSnoozed(o.localSnoozed, o.nowMs, id)
  const cardSnoozed = (c: CardT) => cardBackAt(o.localSnoozed, c, o.nowMs, o.cardNowMs ?? o.nowMs) !== undefined
  // working/queued only count while fresh; an old row reads as idle here (D17)
  const statusOf = (id: string) => freshStatus(ownValue(s.statuses, id), o.nowMs)
  const stateOf = (id: string): ThreadStatusT['state'] | undefined => statusOf(id)?.state

  // A card whose hash doesn't match what the owner would see is never an ordinary "Needs you" row and never counts.
  const flagged: HomeRow[] = s.cards
    .filter((c) => c.state === 'pending' && isAltered(c))
    .map((card) => ({ kind: 'card', id: card.id, card, thread: thread(card.thread_id), at: card.created_at }))

  const pending = s.cards
    .filter((c) => awaitsOwner(c, o.cardNowMs ?? o.nowMs) && !cardSnoozed(c))
    .sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at))
  const needs: HomeRow[] = pending.map((card) => ({
    kind: 'card',
    id: card.id,
    card,
    thread: thread(card.thread_id),
    at: card.created_at,
  }))

  const pendingThreads = new Set(pending.map((c) => c.thread_id))
  // `workers.status` outlives the connection: with this page or the Mac offline (or neither given) it is the last picture, not a live wait
  const mac_online = s.connection === 'online' && s.presence?.bridge_online === true
  // What a thread's own session waits on, said as the thread screen says it (`sessionWords`): only while the Mac is reporting.
  const sessionWait = (id: string): { reason: string; since: string } | undefined => {
    const w = s.workers
    const needs = liveSessionWait({ workers: w, mac_online }, id)
    if (!w || !needs) return undefined
    const words = sessionWords({
      item: w.threads.find((x) => x.thread_id === id),
      now: o.nowMs,
      supervisorOnline: w.supervisor_online,
      statusAt: w.at,
      governorResetsAt: w.governor.resets_at,
      timeZone: o.timeZone,
      host: o.host ?? null,
    })
    return { reason: words.short, since: needs.since }
  }
  // the agent's own wait first, else its session's
  const waitOf = (id: string): string | undefined => {
    const status = statusOf(id)
    return status?.state === 'needs_you' ? status.since : sessionWait(id)?.since
  }
  const threadSnoozed = (id: string) => isSnoozed(o.localSnoozed, o.nowMs, id, waitOf(id))
  // Main's own wait (a sign-in, its usage limit) is the same kind of row, on the thread Main answers in, with its reason. That
  // thread has one row: this one stands for its `needs_you` status too. The id names the wait, so a snooze hides this one only.
  const mainId = `main:${o.mainWait?.since}`
  const mainThread = mainWaitThread(o.mainWait, s.threads, s.cards, o.cardNowMs ?? o.nowMs)
  const mainRow = (wait: MainWait, t: ThreadT): HomeRow => ({
    kind: 'thread',
    id: mainId,
    thread: t,
    status: { thread_id: t.id, state: 'needs_you', since: wait.since, label: wait.label },
    unread: ownValue(s.unread, t.id) ?? 0,
    at: wait.since,
    reason: wait.label,
    mainWait: true,
  })
  // the thread whose row is Main's wait now: it is in no other list
  const waitRow = o.mainWait && mainThread && !snoozed(mainId) ? mainThread.id : undefined
  if (o.mainWait && mainThread && waitRow) {
    needs.push(mainRow(o.mainWait, mainThread))
    pendingThreads.add(mainThread.id)
  }
  // A thread waiting on the owner with no card: the agent marked it `needs_you` (set_status), or its own session sits at a
  // sign-in, a usage limit or a prompt at start (`workers.status`). The rule is the protocol's, shared with the app icon's number. A
  // thread with an open card is covered by it, snoozed or not: snoozing the card must not bring the thread back. The rows sit
  // under Needs you after the cards, with or without unread replies.
  const waiting = threadsWaitingWithoutCard(
    { cards: s.cards, threads: s.threads, statuses: s.statuses, workers: s.workers, mac_online },
    o.cardNowMs ?? o.nowMs,
  )
  const flaggedThreads: HomeRow[] = s.threads
    // Main's own row (above) stands for its thread too: that thread has one row
    .filter((t) => waiting.has(t.id) && !threadSnoozed(t.id) && t.id !== mainThread?.id)
    .map((t): HomeRow => {
      const status = statusOf(t.id)
      const wait = sessionWait(t.id)
      // working, queued or on a call: that status says nothing about this wait, so its label and time are not used
      const agentWaits = status?.state === 'needs_you'
      return {
        kind: 'thread',
        id: t.id,
        thread: t,
        status,
        unread: ownValue(s.unread, t.id) ?? 0,
        at: (agentWaits ? status?.since : wait?.since) ?? t.created_at,
        // the agent's own words first, then the session's cause, else a plain fallback
        reason: (agentWaits ? status?.label : undefined) ?? wait?.reason ?? 'Waiting for you',
        wait: waitOf(t.id),
      }
    })
  needs.push(...flaggedThreads)
  const listedAsNeeds = new Set(flaggedThreads.map((r) => r.id))
  if (waitRow) listedAsNeeds.add(waitRow)
  // Ready for review: the agent has said something, nothing is running and nothing is waiting on a card.
  const ready: HomeRow[] = s.threads
    .filter((t) => !t.archived && t.kind !== 'system')
    .filter((t) => (ownValue(s.unread, t.id) ?? 0) > 0 && !pendingThreads.has(t.id) && !listedAsNeeds.has(t.id))
    .filter((t) => {
      const st = stateOf(t.id)
      return (st === undefined || st === 'idle') && !threadSnoozed(t.id)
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
    .filter((t) => !t.archived && stateOf(t.id) === 'working' && !threadSnoozed(t.id) && !listedAsNeeds.has(t.id))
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
    .filter((t) => !t.archived && threadSnoozed(t.id))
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
        wait: waitOf(t.id),
      }
    })

  const done: HomeRow[] = s.cards
    .filter((c) => c.state !== 'pending')
    .map((card) => ({ card, at: finishedAt(card) }))
    .filter(({ at }) => calendarDays(Date.parse(at), o.nowMs, o.timeZone) === 0)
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
    // Main's own wait, snoozed: its row says when it comes back, and can bring it back
    ...(o.mainWait && mainThread && !waitRow ? [mainRow(o.mainWait, mainThread)] : []),
    ...snoozedThreads,
    ...s.inbox
      .filter((i) => i.state === 'snoozed')
      .map((item): HomeRow => ({ kind: 'snoozed', id: item.id, item, at: item.snooze_until ?? item.ts })),
    ...s.cards
      .filter((c) => awaitsOwner(c, o.cardNowMs ?? o.nowMs) && cardSnoozed(c))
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
