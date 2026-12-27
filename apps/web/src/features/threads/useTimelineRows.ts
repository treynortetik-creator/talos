// The rows a thread shows, in order (Timeline.tsx draws them).
import { type CardT, cardExpiryMs, type MessageT, ownValue } from '@talos-app/protocol'
import { useMemo } from 'react'
import { useTalos, useTalosShallow } from '../../lib/client.ts'
import { useShownThread } from '../../lib/threadWindow.ts'
import { placedAt } from '../cards/logic.ts'
import { useRelayNow } from '../cards/util.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { collapseNoticeBursts } from './noticeBursts.ts'
import { answeredNotices, isAhead, orderTimelineRows, type Row } from './timelineRows.ts'
import { useWaitingKey } from './waitingCards.ts'
import { useWaitingEditStore } from './waitingEditStore.ts'

const EMPTY: MessageT[] = []

type TimelineRows = { rows: Row[]; messages: MessageT[]; cards: CardT[]; waiting: string }
/** The thread's rows: its messages plus its cards, ordered by `orderTimelineRows`; `waiting`: waitingCards.ts. */
export function useTimelineRows(threadId: string): TimelineRows {
  useShownThread(threadId)
  const messages = useTalos((s) => ownValue(s.messages, threadId)) ?? EMPTY
  // Shallow-equal: a card changing in another thread leaves this thread's list as it was, so this timeline stays put.
  const cards = useTalosShallow((s) => s.cards.filter((c) => c.thread_id === threadId))
  // A pending card passes its expiry with no frame to say so: the signature changes when one does, so the rows re-sort.
  const now = useRelayNow() // a card's expiry is on the relay's clock
  const lapsed = cards.map((c) => (c.state === 'pending' && cardExpiryMs(c) <= now ? 1 : 0)).join('')
  // `now` stands still while the window is hidden, so a reply that lands meanwhile looks ahead of it until the next tick.
  // The count drops when `now` passes such a row, and the day headings are worked out again.
  const ahead = useMemo(
    () =>
      messages.filter((m) => isAhead(Date.parse(m.created_at), now)).length +
      cards.filter((c) => isAhead(Date.parse(placedAt(c)), now)).length,
    [messages, cards, now],
  )
  const inStrip = useWaitingEditStore((s) => ownValue(s.inStrip, threadId)) // they wait above the message box instead
  const waitingSince = useWorkersStatus()?.threads.find((t) => t.thread_id === threadId)?.waiting?.oldest_at
  const over = useMemo(() => answeredNotices(messages, waitingSince), [messages, waitingSince])
  // biome-ignore lint/correctness/useExhaustiveDependencies: `lapsed` and `ahead` stand for `now`, which would re-sort every tick
  const rows = useMemo(
    () =>
      collapseNoticeBursts(
        orderTimelineRows(messages, cards, now).filter(
          (r) => !inStrip?.includes(r.message?.id ?? '') && !over.has(r.message?.id ?? ''),
        ),
      ),
    [messages, cards, lapsed, ahead, inStrip, over],
  )
  return { rows, messages, cards, waiting: useWaitingKey(rows, cards, now) }
}

/** The rows as the count of new ones wants them (jumpToLatest.ts). */
export const asSeen = (rows: readonly Row[]) =>
  rows.map((r) => ({ key: r.key, author: r.message?.author, seq: r.message?.seq, at: Date.parse(r.at) }))
