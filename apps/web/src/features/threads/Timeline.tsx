import type { AttachmentRefT, CardT, InboxItemT, MessageT } from '@talos-app/protocol'
import { cardExpiryMs, ownValue, REWIND_FEATURE } from '@talos-app/protocol'
import { Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { TalosClientError, useTalos, useTalosClient, useTalosShallow } from '../../lib/client.ts'
import { dayLabel } from '../../lib/format.ts'
import { byPlace, placeSeqOf } from '../../lib/historyPlace.ts'
import { editingInside } from '../../lib/keyboardViewport.ts'
import { playChatSound, unlockChatAudio } from '../../lib/platform.ts'
import { heldShift, passPlaces, restartWaits, sweepPlaces } from '../../lib/pressArm.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/dialog.tsx'
import { RowErrorBoundary, rowRevision } from '../../ui/ErrorBoundary.tsx'
import { IconArrowDown } from '../../ui/icons.tsx'
import { Button } from '../../ui/index.ts'
import { Mascot } from '../../ui/Mascot.tsx'
import { PotteryFrieze } from '../../ui/Meander.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { needsOwnerNow, placedAt } from '../cards/logic.ts'
import { useRelayNow } from '../cards/util.ts'
import { isCovered, whenUncovered } from '../look/idle/cover.ts'
import { hasSdkSession, useThreadSessionsController } from '../thread-sessions/store.ts'
import { ImageViewer, useVoiceOrder, VoiceOrderContext } from './Attachments.tsx'
import { shownChoicesIds } from './ChoiceButtons.tsx'
import {
  FOLLOW_NEW_TEXT,
  isFollowing,
  isNearBottom,
  jumpLabel,
  keepPlace,
  movedByLayout,
  NEAR_TOP_PX,
  newArrivals,
  OWN_CHANGE_MS,
  type Seen,
  SHORT_THREAD_ROWS,
  seenOf,
  unreadMarker,
} from './jumpToLatest.ts'
import { hasLanded, type Landing, noteLanding, pictureSettling, startLanding } from './landing.ts'
import { MessageView, TimelineCard } from './MessageView.tsx'
import { collapseNoticeBursts } from './noticeBursts.ts'
import { outlineTurns } from './outlineTurns.ts'
import { clearOwnerScroll, ownerMayScroll, watchOwnerScroll } from './ownerScroll.ts'
import { TurnOutline } from './TurnOutline.tsx'
import { useImageViewer } from './useImageViewer.ts'
import { useAgentName, useThreadName } from './useThreads.ts'

type Row = { key: string; at: string; message?: MessageT; card?: CardT; repeat?: number }

const EMPTY: MessageT[] = []
// What a row that shows no card, or no inbox item, is handed: the same empty list every time, so memo() sees no change.
const NO_CARDS: CardT[] = []
const NO_INBOX: InboxItemT[] = []

/**
 * Messages plus any card of this thread that has no card message of its own, in order. Pure, so a test can drive it.
 */
export function orderTimelineRows(messages: MessageT[], cards: CardT[], nowMs: number = Date.now()): Row[] {
  const withMessage = new Set(messages.filter((m) => m.kind === 'card' && m.card_id).map((m) => m.card_id))
  // Stored messages, including pending cards, follow the relay's sequence. Local messages and waiting cards without
  // a sequence follow the stored rows. Decided cards sit in history at their action time (or creation time if nobody
  // acted), and that same time puts the day divider in the right place.
  const stored: Row[] = []
  const local: Row[] = []
  const notices: Row[] = [] // the app's own notes: placed by their time, not after the stored rows
  const past: Row[] = []
  const byId = new Map(cards.map((c) => [c.id, c]))
  const waiting = (c: CardT | undefined) => c !== undefined && needsOwnerNow(c, nowMs)
  for (const m of messages) {
    const c = m.kind === 'card' && m.card_id ? byId.get(m.card_id) : undefined
    const row = { key: m.id, at: m.created_at, message: m }
    // A sequenced card stays in place until we know its state has left pending.
    if (placeSeqOf(m) !== undefined && (c === undefined || c.state === 'pending')) stored.push(row)
    else if (m.kind === 'card' && m.card_id && !waiting(c)) past.push({ ...row, at: c ? placedAt(c) : row.at })
    else if (m.author === 'system' && m.kind === 'text') notices.push(row)
    else local.push(row)
  }
  for (const c of cards) {
    if (withMessage.has(c.id)) continue
    if (waiting(c)) local.push({ key: c.id, at: c.created_at, card: c })
    else past.push({ key: c.id, at: placedAt(c), card: c })
  }
  stored.sort((a, b) => byPlace(a.message as MessageT, b.message as MessageT))
  // Local messages keep the order they were added: a clock moved back between two sends must not swap them. A message
  // never sorts earlier than the local message added before it; cards still go by their own time.
  let latestLocal = Number.NEGATIVE_INFINITY
  const localAt = new Map<Row, number>()
  for (const r of local) {
    let t = Date.parse(r.at)
    if (r.message && !r.card) {
      t = Math.max(t, latestLocal)
      latestLocal = t
    }
    localAt.set(r, t)
  }
  local.sort((a, b) => (localAt.get(a) as number) - (localAt.get(b) as number)) // stable: ties keep insertion order
  past.sort((a, b) => {
    const byTime = Date.parse(a.at) - Date.parse(b.at)
    if (byTime) return byTime
    // A card's ID stays the same when its history message arrives. Use it to break time ties across sources.
    const aId = a.message?.card_id ?? a.key
    const bId = b.message?.card_id ?? b.key
    if (aId === bId) return 0
    return aId < bId ? -1 : 1
  })
  const merged: Row[] = []
  let i = 0
  for (const r of stored) {
    while (i < past.length && Date.parse((past[i] as Row).at) < Date.parse(r.at)) merged.push(past[i++] as Row)
    merged.push(r)
  }
  const out = [...merged, ...past.slice(i)]
  // A notice (no sequence) is about the moment it names, which may be hours before the newest stored row: it goes before
  // the first row that is later than it, never blindly last. Equal times keep arrival order.
  notices.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  for (const n of notices) {
    const t = Date.parse(n.at)
    let at = out.length
    while (at > 0 && Date.parse((out[at - 1] as Row).at) > t) at--
    out.splice(at, 0, n)
  }
  out.push(...local)
  // A row can be older than the row above it: a card kept at the bottom, or an owner message that waited in the outbox
  // (it keeps the time Send was pressed, stored or not). The row time the day heading reads never goes earlier than the
  // row above it, for every row: no "Yesterday" heading after "Today". The bubble keeps its own time.
  let top = Number.NEGATIVE_INFINITY
  return out.map((r) => {
    const t = Date.parse(r.at)
    if (t < top) return { ...r, at: new Date(top).toISOString() }
    if (t > top) top = t
    return r
  })
}

/** Key of the oldest stored message row: it changes on every page of older messages, even when a card stays first. */
export function oldestStoredKey(rows: Row[]): string | undefined {
  let oldest: string | undefined
  let firstSeq = Infinity
  for (const row of rows) {
    const seq = row.message?.seq
    if (seq !== undefined && seq < firstSeq) {
      firstSeq = seq
      oldest = row.key
    }
  }
  return oldest
}

/** The thread's rows: its messages plus its cards, ordered by `orderTimelineRows`. */
export function useTimelineRows(threadId: string): { rows: Row[]; messages: MessageT[]; cards: CardT[] } {
  const messages = useTalos((s) => ownValue(s.messages, threadId)) ?? EMPTY
  // Shallow-equal: a card changing in another thread leaves this thread's list as it was, so this timeline stays put.
  const cards = useTalosShallow((s) => s.cards.filter((c) => c.thread_id === threadId))
  // A pending card passes its expiry with no frame to say so: the signature changes when one does, so the rows re-sort.
  const now = useRelayNow() // a card's expiry is on the relay's clock
  const lapsed = cards.map((c) => (c.state === 'pending' && cardExpiryMs(c) <= now ? 1 : 0)).join('')
  // biome-ignore lint/correctness/useExhaustiveDependencies: `lapsed` stands for `now`, which would re-sort every tick
  const rows = useMemo(() => collapseNoticeBursts(orderTimelineRows(messages, cards, now)), [messages, cards, lapsed])
  return { rows, messages, cards }
}

/** Each rewind keeps its own interval, so continuing the chat does not bring back an older discarded stretch. */
export function rewoundMessages(messages: readonly MessageT[]): Set<string> {
  const ranges = messages.flatMap((m) =>
    m.author === 'system' && m.seq !== undefined && m.rewind_after_seq !== undefined
      ? [{ after: m.rewind_after_seq, before: m.seq }]
      : [],
  )
  return new Set(
    messages
      .filter(
        (m) =>
          m.rewind_after_seq === undefined &&
          m.seq !== undefined &&
          ranges.some((range) => m.seq! > range.after && m.seq! < range.before),
      )
      .map((m) => m.id),
  )
}

// scrollTop can have fractional pixels while the heights are rounded.
const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= 1

export function Timeline({
  threadId,
  highlightCard,
  onOpenItem,
  scrollRef,
  turnsHost,
  footer,
  visit,
}: {
  threadId: string
  highlightCard?: string | undefined
  onOpenItem: (i: InboxItemT) => void
  scrollRef: React.RefObject<HTMLDivElement | null>
  turnsHost?: HTMLElement | null
  /**
   * Shown after the last row, inside the scroll area (the working line). It is not a row: rows, their keys and the follow
   * logic above know nothing of it. Growth from it is followed by the ResizeObserver like a streaming reply: at the end the
   * view stays at the end, a few lines up it does not move.
   */
  footer?: ReactNode
  /** Changes each time the owner opens this thread while it is on screen (its row, a notification): lib/threadOpens.ts. */
  visit?: unknown
}) {
  const client = useTalosClient()
  useEffect(() => {
    window.addEventListener('click', unlockChatAudio)
    window.addEventListener('keydown', unlockChatAudio)
    const off = client.onFrame('reply', (frame, meta) => {
      if (
        !document.hidden &&
        !meta?.catchup &&
        !frame.silent &&
        frame.message.author === 'agent' &&
        frame.message.thread_id === threadId
      )
        playChatSound('reply')
    })
    return () => {
      off()
      window.removeEventListener('click', unlockChatAudio)
      window.removeEventListener('keydown', unlockChatAudio)
    }
  }, [client, threadId])
  const agent = useAgentName()
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const inbox = useTalos((s) => s.inbox)
  // The Inbox (a system thread) shares its screen with the event list, so its empty copy differs. Its conversation below
  // is real history like any thread's: only the empty copy knows the difference.
  const system = useTalos((s) => s.threads.find((t) => t.id === threadId)?.kind === 'system')
  const threadName = useThreadName(threadId)
  const { rows, messages, cards } = useTimelineRows(threadId)
  const dimmed = useMemo(() => rewoundMessages(messages), [messages])
  const session = useThreadSessionsController()
  const workerStatus = useStore(session.store, (s) => s.status)
  const thread = useTalos((s) => s.threads.find((t) => t.id === threadId))
  const rewindEnabled = useFeature(REWIND_FEATURE) === 'on' && hasSdkSession(thread, workerStatus)
  const [rewindTarget, setRewindTarget] = useState<MessageT | null>(null)
  const [rewindBusy, setRewindBusy] = useState(false)
  const [rewindError, setRewindError] = useState('')
  const confirmRewind = async () => {
    if (!rewindTarget || rewindBusy) return
    setRewindBusy(true)
    setRewindError('')
    const result = await session.control(threadId, 'rewind', rewindTarget.id)
    setRewindBusy(false)
    if (result.ok) setRewindTarget(null)
    else setRewindError(result.text)
  }
  const turns = useMemo(() => outlineTurns(rows), [rows])
  const order = useVoiceOrder(messages)
  const { viewer, openViewer, closeViewer } = useImageViewer()
  // A rebuilt callback would re-render every memoized row: the rows get ones that never change and read the latest through a ref.
  const openViewerRef = useRef(openViewer)
  openViewerRef.current = openViewer
  const openImage = useCallback((a: AttachmentRefT) => openViewerRef.current(a), [])
  const openItemRef = useRef(onOpenItem)
  openItemRef.current = onOpenItem
  const openItem = useCallback((i: InboxItemT) => openItemRef.current(i), [])
  const startRewind = useCallback((m: MessageT) => {
    setRewindError('')
    setRewindTarget(m)
  }, [])
  // Whether the Mac may hold earlier messages. True until a successful answer says otherwise: a device that has
  // never loaded this thread knows nothing, so "nothing here" must never be assumed.
  const [hasMore, setHasMore] = useState(true)
  const [older, setOlder] = useState<'idle' | 'loading' | 'mac_offline' | 'failed'>('idle')
  // Counts finished loads. An answer that lands in the same frame as the ask leaves `older` where it was, and the next
  // page must still be considered.
  const [loads, setLoads] = useState(0)
  // Rows to hold the owner's place when older ones are prepended: scroll geometry from just before the load.
  const anchor = useRef<{ height: number; top: number } | null>(null)
  const autoTried = useRef<string | null>(null)
  const loading = useRef(false)
  // Why the last scroll-back failed when the Mac said so itself (clock off, update the app), shown until the next try.
  const [olderError, setOlderError] = useState<string | null>(null)
  const stick = useRef(true)
  const content = useRef<HTMLDivElement>(null)
  /**
   * The owner scrolled up away from the end and has not come back: growth inside the thread does not follow. Set from the
   * owner's own movement (a scroll that went UP), never from a gap worked out against content that has just grown: the
   * page growing under a view that has not caught up yet is not the owner leaving.
   */
  const leftEnd = useRef(false)
  const lastTop = useRef(0)
  /** The box's size when the view was last seen at the end; null when it was last seen away from it. */
  const endBox = useRef<{ scrollHeight: number; clientHeight: number } | null>(null)
  const noteEnd = useCallback((el: HTMLElement) => {
    endBox.current = atBottom(el) ? { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } : null
  }, [])
  /**
   * A card link (/card/:id) stays in the address while the owner goes on in the thread. 'waiting': its card is not drawn yet.
   * 'open': the view went to the card, and goes back to it when rows still arrive (a cold launch catching up). 'done': the
   * owner did something since, so the thread follows its normal rules again.
   */
  const cardLink = useRef<'waiting' | 'open' | 'done'>('done')
  const linked = useRef<HTMLElement | null>(null)
  const viewerOpen = useRef(false)
  viewerOpen.current = viewer !== null
  // Jump-to-latest: shown while scrolled away from the end; counts what arrived meanwhile.
  const [away, setAway] = useState(false)
  const [fresh, setFresh] = useState(0)
  const seen = useRef<Seen | null>(null)
  const live = useRef<HTMLDivElement>(null)

  // Mark read while the thread is open and visible.
  const lastSeq = messages.reduce((n, m) => Math.max(n, m.seq ?? 0), 0)
  // The Inbox thread also holds webhook items (shown in the list above its conversation). They count as unread on the relay
  // but are not messages, so a read mark that stopped at the last message would leave them unread there for good, and the
  // app icon would keep their number. Opening the Inbox is seeing them: its mark goes up to the newest frame this device has.
  const inboxSeq = useTalos((s) => (threadId === 'inbox' ? s.lastSeq : 0))
  const unreadHere = useTalos((s) => ownValue(s.unread, threadId) ?? 0)
  const readUptoHere = useTalos((s) => ownValue(s.readUpto, threadId))
  const readySeq = useTalos((s) => s.readySeq)
  const connection = useTalos((s) => s.connection)
  const devicePinned = useTalos((s) => s.devicePinned)
  // A cached snapshot never decides what was unread: on a cold launch the counts are from when the app last ran, and only
  // the first `ready` says what they are now. A warm app already had one.
  const settledNow = readySeq !== undefined || connection === 'online'
  // What was unread when the thread opened (the count and the relay's read mark), frozen once settled: reading clears the
  // live count at once, and the "New messages" line must not move as replies arrive.
  const [opened, setOpened] = useState({
    thread: threadId,
    settled: settledNow,
    unread: unreadHere,
    readUpto: readUptoHere,
  })
  // The line, once it can be placed. It stays on the message it first named, however many replies land after it.
  const [pin, setPin] = useState<{ thread: string; key: string | null }>({ thread: threadId, key: null })
  // Stored rows seen last render. Fewer now means the relay wiped the window under an open thread (`catchup.reset`).
  const storedCount = rows.filter((r) => r.message?.seq !== undefined).length
  const [prevStored, setPrevStored] = useState(storedCount)
  // Bumped when the open starts over, so the refs below start over with it.
  const [generation, setGeneration] = useState(0)
  const restart = (settled: boolean) => {
    setOpened({ thread: threadId, settled, unread: unreadHere, readUpto: readUptoHere })
    setPin({ thread: threadId, key: null })
    setHasMore(true)
    setOlder('idle')
    setGeneration((g) => g + 1)
  }
  if (opened.thread !== threadId) {
    restart(settledNow)
    setPrevStored(storedCount)
  } else if (storedCount < prevStored) {
    // Rows were wiped: whatever "no more" and "nothing unread" said was about rows that are gone. Ask again.
    restart(settledNow)
    setPrevStored(storedCount)
  } else if (storedCount !== prevStored) {
    setPrevStored(storedCount)
  } else if (!opened.settled) {
    if (settledNow || opened.unread !== unreadHere || opened.readUpto !== readUptoHere)
      setOpened({ thread: threadId, settled: settledNow, unread: unreadHere, readUpto: readUptoHere })
  }
  const marker = useMemo(
    () =>
      opened.settled
        ? unreadMarker(
            rows.map((r) => ({ key: r.key, author: r.message?.author, via: r.message?.via, seq: r.message?.seq })),
            opened.unread,
            opened.readUpto,
            hasMore,
          )
        : { key: null, needMore: false },
    [rows, opened, hasMore],
  )
  if (pin.thread === threadId && pin.key === null && marker.key !== null) setPin({ thread: threadId, key: marker.key })
  const unreadKey = pin.thread === threadId ? pin.key : null
  // Unread messages that are not loaded yet: page back until the line can be placed, within reason.
  const autoPages = useRef(0)
  const pageCap = Math.min(10, Math.ceil(opened.unread / SHORT_THREAD_ROWS) + 1)
  const paging = hasMore && marker.needMore && autoPages.current < pageCap
  useEffect(() => {
    const mark = () => {
      if (document.hidden) return
      // The idle scene hides this thread: what arrives behind it is not read until it is uncovered and painted (see below)
      if (isCovered(threadId)) return
      // Nothing on screen yet while the Mac may hold unread messages: they have not been seen, so they stay unread. This
      // sits here, not around the first call, so a tab switch cannot clear them either.
      const shown = lastSeq > 0 || messages.length > 0 || !hasMore
      if (!shown || paging) return
      client.markThreadRead(threadId, Math.max(lastSeq, inboxSeq) || client.store.getState().lastSeq)
    }
    mark()
    document.addEventListener('visibilitychange', mark)
    // once the idle scene has gone and the thread has painted, the normal check runs again; a thread left behind drops its own
    const offUncovered = whenUncovered(threadId, mark)
    return () => {
      document.removeEventListener('visibilitychange', mark)
      offUncovered()
    }
  }, [client, threadId, lastSeq, inboxSeq, hasMore, messages.length, paging])

  // Older rows were prepended: keep the owner on the message they were reading, not at the top of the new page.
  // A decided card older than the loaded window can be the first row and stay it through a prepend, so the first stored
  // message is watched too: its key changes with every page.
  const firstStoredKey = oldestStoredKey(rows)
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the first row changes
  useLayoutEffect(() => {
    const el = scrollRef.current
    const a = anchor.current
    if (!el || !a || stick.current) return
    const top = keepPlace(a, el.scrollHeight)
    if (top !== a.top) {
      el.scrollTop = top
      sweepPlaces(true)
      anchor.current = null
    }
  }, [rows[0]?.key, firstStoredKey, scrollRef])

  const pinToBottom = useCallback(
    (el: HTMLDivElement) => {
      el.scrollTop = el.scrollHeight
      // The scroll event can arrive after another layout change, or after the owner's first scroll up.
      lastTop.current = el.scrollTop
      noteEnd(el)
      leftEnd.current = false
      stick.current = true
      held.current = false
      finger.current = false
      sweepPlaces(true)
      setAway(false)
      setFresh(0)
    },
    [noteEnd],
  )

  // Following new content must not move an answer button the owner has in view, and nothing moves under a finger that is
  // down: such a button is kept where it is (content growing above it scrolls along) and Jump offers what came below.
  // Not while the thread is still landing after an open, nor behind another window: then the end wins.
  const finger = useRef(false)
  const held = useRef(false)
  const landing = useRef<Landing | null>(null)
  const online = useRef(true)
  online.current = connection === 'online'
  const landsOnEnd = useCallback((el: HTMLDivElement): boolean => {
    if (held.current || leftEnd.current) return false
    // the keyboard is on something in the thread: the owner is aiming at it, as with a press
    const at = document.activeElement
    if (at !== el && el.contains(at)) landing.current = null
    const l = landing.current
    if (l && online.current && hasLanded(l)) landing.current = null
    else if (l) noteLanding(l, el)
    return landing.current !== null || document.hidden
  }, [])
  const follow = useCallback(
    (el: HTMLDivElement) => {
      const landsNow = landsOnEnd(el)
      const shift = heldShift(el)
      if ((shift === null || landsNow) && !finger.current) {
        const from = el.scrollTop
        pinToBottom(el)
        // Landing moved the button on screen. Steps too small for the button to notice add up, so its wait starts again here.
        if (shift !== null && Math.abs(el.scrollTop - from - shift) > 0.5) restartWaits()
        return
      }
      if (shift) {
        el.scrollTop += shift
        turnScrollTop.current = el.scrollTop // our own scroll: it says nothing about the owner leaving the end
        sweepPlaces(true)
      }
      // also when the browser's own anchoring moved it down; a move up that is not ours is the owner's, and onScroll must see it
      lastTop.current = shift ? el.scrollTop : Math.max(lastTop.current, el.scrollTop)
      stick.current = true
      noteEnd(el)
      held.current = !atBottom(el)
      if (held.current) setAway(true)
    },
    [pinToBottom, noteEnd, landsOnEnd],
  )
  const lifted = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(lifted.current), [])
  const fingerDown = () => {
    clearTimeout(lifted.current)
    finger.current = true
    landing.current = null // the owner is aiming at something here
  }
  const fingerUp = () => {
    if (!finger.current) return
    finger.current = false
    // after the click this lift makes, which is aimed at what is under the finger now
    lifted.current = setTimeout(() => {
      if (viewerOpen.current || Date.now() - expandedAt.current < OWN_CHANGE_MS) return
      const el = scrollRef.current
      if (el && stick.current && !leftEnd.current && !editingInside(el)) follow(el)
    }, 50)
  }

  // A touch ends at the element it began on. When a new row replaced that element the end never bubbles up here, so it is
  // listened for there.
  const liftOf = (target: EventTarget) => {
    const done = (e: Event) => {
      if (e.type === 'touchend' && (e as TouchEvent).touches?.length > 0) return
      target.removeEventListener('touchend', done)
      target.removeEventListener('touchcancel', done)
      fingerUp()
    }
    target.addEventListener('touchend', done)
    target.addEventListener('touchcancel', done)
  }

  // Before the open below, so the first frame is watched too.
  useLayoutEffect(() => (scrollRef.current ? watchOwnerScroll(scrollRef.current) : undefined), [scrollRef])

  // Opening a thread always lands on its newest row. This component stays mounted when the route changes thread, so the
  // previous thread's scroll offset, "left the end" flags and held reading place would otherwise carry over to the next
  // one (and to a thread returned to). Start the open over before the first paint; the follow logic below then keeps it
  // at the end through late rows, images and cards until the owner scrolls up. The unread line is only drawn, never a target.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per open, not when pinToBottom's inputs change
  useLayoutEffect(() => {
    anchor.current = null
    turnScrollTop.current = null
    finger.current = false
    clearOwnerScroll() // the tap that opened this thread
    const el = scrollRef.current
    if (!el) return
    pinToBottom(el)
    landing.current = startLanding(el)
  }, [threadId, visit])

  // Back online, or back from another app: rows catch up now, as after an open. A thread left scrolled up, or held still for a
  // button the owner had in view, stays where it is.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each `ready` starts a catch-up
  useEffect(() => {
    const again = () => {
      const el = scrollRef.current
      if (el && !document.hidden && stick.current && !leftEnd.current && !held.current)
        landing.current = startLanding(el)
    }
    if (connection === 'online') again()
    document.addEventListener('visibilitychange', again)
    return () => document.removeEventListener('visibilitychange', again)
  }, [connection, readySeq, scrollRef])

  // buttons wait for this run's first `ready`: a cached snapshot can hold a question already answered elsewhere
  const choicesIds = shownChoicesIds(messages, readySeq !== undefined && connection === 'online')
  const question = choicesIds.at(-1)
  // A question that comes while the view is at the end shows its buttons whole, also past the buttons of an earlier one: it lands
  // like an open. Before the rows below are followed.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && question && stick.current && !leftEnd.current && !held.current) landing.current = startLanding(el)
  }, [question, scrollRef])

  // Keep the bottom in view unless the owner scrolled up. The owner's own new message always goes there (FOLLOW_NEW_TEXT).
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on every new row
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const newest = rows[rows.length - 1]
    const justSent =
      FOLLOW_NEW_TEXT &&
      newest?.message?.author === 'owner' &&
      newest.message.seq === undefined && // sent from this screen (not yet stored), not from another of the owner's devices
      seen.current !== null &&
      !seen.current.keys.has(newest.key)
    if (justSent) cardLink.current = 'done'
    if (!stick.current && !justSent) return
    // A card field is being edited: a new row must not scroll it away. Leave the owner where they are and offer Jump.
    if (editingInside(el)) {
      stick.current = false
      setAway(true)
      return
    }
    if (justSent) {
      clearOwnerScroll()
      pinToBottom(el)
    } else follow(el)
  }, [rows.length, scrollRef, pinToBottom, follow])

  // Rows that arrive while the owner is scrolled away are counted on the jump button.
  useLayoutEffect(() => {
    const view = rows.map((r) => ({ key: r.key, author: r.message?.author, seq: r.message?.seq, at: Date.parse(r.at) }))
    if (!stick.current) {
      const n = newArrivals(seen.current, view)
      if (n > 0) setFresh((c) => c + n)
    }
    seen.current = seenOf(view)
  }, [rows])

  // The viewport changes with the keyboard. The content also changes size without a DOM mutation
  // (images decoding, fonts loading, cards and code blocks settling). Observe both before the first paint.
  const expandedAt = useRef(0)
  useLayoutEffect(() => {
    const el = scrollRef.current
    const body = content.current
    if (!el || !body || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (viewerOpen.current || editingInside(el)) return
      if (cardLink.current === 'open' && linked.current?.isConnected) {
        // the card and what is above it take their height after the jump
        linked.current.scrollIntoView({ block: 'center' })
        sweepPlaces(true)
        return
      }
      if (leftEnd.current) {
        // The thread can fit again after a resize without firing a scroll event.
        if (atBottom(el)) pinToBottom(el)
        return
      }
      // Leave an expanded row where the owner opened it.
      if (Date.now() - expandedAt.current < OWN_CHANGE_MS) return
      // The view itself got shorter or taller (the message box, the window) while it was at the end: the end stays in it, and its
      // buttons with it. Only what comes into the thread is held off a button.
      const end = endBox.current
      if (end && end.clientHeight !== el.clientHeight && end.scrollHeight === el.scrollHeight && !finger.current) {
        pinToBottom(el)
        restartWaits()
        return
      }
      follow(el)
    })
    ro.observe(el)
    ro.observe(body)
    return () => ro.disconnect()
  }, [scrollRef, pinToBottom, follow])

  // A new open restarts history paging. The unread line marks a row without moving the viewport.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the open starts over with `generation`
  useEffect(() => {
    autoTried.current = null
    autoPages.current = 0
  }, [generation, threadId])

  // A card link holds the view only until the owner's next press, key or wheel, anywhere on the page (the message box too).
  // Declared above the jump: a new link is open again before the jump reads it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `visit` is the same link opened again
  useEffect(() => {
    if (!highlightCard) return
    cardLink.current = 'waiting'
    const acted = () => {
      if (cardLink.current === 'open') cardLink.current = 'done'
    }
    const kinds = ['pointerdown', 'keydown', 'wheel'] as const
    for (const kind of kinds) document.addEventListener(kind, acted, { capture: true, passive: true })
    return () => {
      for (const kind of kinds) document.removeEventListener(kind, acted, { capture: true })
    }
  }, [highlightCard, visit])

  // Deep link: scroll to and highlight a card for 1.2 s (re-run when rows arrive so the card exists).
  // biome-ignore lint/correctness/useExhaustiveDependencies: rows.length retriggers the lookup
  useEffect(() => {
    if (!highlightCard || cardLink.current === 'done') return
    const el = document.getElementById(`card-${highlightCard}`)
    if (!el) return
    cardLink.current = 'open'
    linked.current = el
    stick.current = false
    leftEnd.current = true
    el.scrollIntoView({ block: 'center' })
    sweepPlaces(true)
    el.classList.add('highlight-pulse')
    const t = setTimeout(() => el.classList.remove('highlight-pulse'), 1200)
    return () => {
      clearTimeout(t)
      el.classList.remove('highlight-pulse')
    }
  }, [highlightCard, rows.length, visit])

  const pictureAt = useRef(Number.NEGATIVE_INFINITY)
  const turnScrollTop = useRef<number | null>(null)
  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    if (el.scrollTop !== turnScrollTop.current) {
      turnScrollTop.current = null
      stick.current = isFollowing(el)
    }
    // The page moved the view while it settled, not the owner. WebKit also does so at an unchanged size while a
    // picture loads; no ResizeObserver comes with that, so the view goes back here.
    const settling =
      el.scrollTop < lastTop.current &&
      !atBottom(el) &&
      endBox.current !== null &&
      !leftEnd.current && // a jump to a card or a turn has just left it
      !finger.current &&
      !ownerMayScroll(el) &&
      Date.now() - expandedAt.current >= OWN_CHANGE_MS &&
      !viewerOpen.current &&
      !editingInside(el) &&
      (movedByLayout(endBox.current, el) || pictureSettling(el, pictureAt.current, landing.current !== null))
    if (settling) return follow(el)
    if (atBottom(el)) leftEnd.current = false
    else if (el.scrollTop < lastTop.current || (held.current && el.scrollTop > lastTop.current)) leftEnd.current = true
    lastTop.current = el.scrollTop
    noteEnd(el)
    // The jump button has a wider threshold than the layout pin.
    const nearBottom = isNearBottom(el)
    if (atBottom(el)) held.current = false
    setAway(!nearBottom || held.current)
    if (nearBottom) setFresh(0)
    // Near the top with more behind it: fetch the next page before the owner hits the wall.
    if (el.scrollTop < NEAR_TOP_PX && hasMore && older === 'idle' && rows.length > 0) void loadOlder()
  }

  const selectTurn = (id: string) => {
    const el = scrollRef.current
    const node = Array.from(el?.querySelectorAll<HTMLElement>('[data-msg-id]') ?? []).find(
      (node) => node.dataset.msgId === id,
    )
    if (!el || !node) return
    node.scrollIntoView({ block: 'start', behavior: 'instant' })
    sweepPlaces(true)
    const atEnd = isNearBottom(el)
    stick.current = atEnd
    leftEnd.current = !atEnd
    turnScrollTop.current = el.scrollTop
    lastTop.current = el.scrollTop
    setAway(!atEnd)
    if (atEnd) setFresh(0)
    // A page already in flight must preserve the newly chosen reading place.
    if (anchor.current || loading.current) anchor.current = { height: el.scrollHeight, top: el.scrollTop }
  }

  const jump = (e: React.MouseEvent<HTMLButtonElement>) => {
    const el = scrollRef.current
    if (!el) return
    passPlaces(el)
    clearOwnerScroll()
    pinToBottom(el)
    // Keyboard use: the button is about to unmount, so keep focus in the thread. A tap never took focus off the box
    // (onMouseDown below), and it must stay there or the on-screen keyboard closes.
    if (document.activeElement === e.currentTarget) el.focus({ preventScroll: true })
  }

  const loadOlder = async () => {
    if (loading.current) return
    loading.current = true
    // Every ask counts as the attempt for this link, so a press of the button is not retried at once as "new".
    autoTried.current = `${threadId}:${macOnline}:${readySeq ?? 0}:${devicePinned}`
    setOlder('loading')
    setOlderError(null)
    const el = scrollRef.current
    // the reading place is kept unless the view is right at the end; reading a little way up must not snap to the bottom on a prepend
    const keep = leftEnd.current
    if (keep) stick.current = false
    anchor.current = keep && el ? { height: el.scrollHeight, top: el.scrollTop } : null
    // Read now, not from this render: the rows may have changed since (a wipe after `ready`).
    const held = ownValue(client.store.getState().messages, threadId) ?? []
    const firstSeq = held.reduce<number | undefined>(
      (n, m) => (m.seq === undefined ? n : n === undefined ? m.seq : Math.min(n, m.seq)),
      undefined,
    )
    try {
      const res = await client.loadHistory(threadId, firstSeq)
      if (res.stale) {
        // The page was cut from a window that is gone: ask again from what is held now.
        autoTried.current = null
        anchor.current = null
        setOlder('idle')
      } else if (res.unavailable === 'mac_offline') {
        // Says nothing about the history itself: keep the button, and try again when the Mac is back.
        setOlder('mac_offline')
        anchor.current = null
      } else {
        setHasMore(res.hasMore)
        setOlder('idle')
      }
    } catch (e) {
      anchor.current = null
      // The Mac's own refusal is shown as it is and the button stays as it was; anything else flips the button to
      // "Could not load. Try again": never reads as "no more".
      if (e instanceof TalosClientError && e.code !== 'internal' && e.code !== 'mac_offline' && e.message) {
        setOlder('idle')
        setOlderError(e.message)
      } else setOlder('failed')
    } finally {
      loading.current = false
      setLoads((n) => n + 1)
    }
  }

  // A thread that opens short (a new device, or one away so long its cache was wiped) loads its history by itself,
  // once per open, and again whenever the connection to the Mac changes after an offline answer. A long thread whose
  // history failed to load because the Mac was away retries the same way. The attempt is keyed on the whole link
  // (presence, the relay connection and the device pin): presence alone stays true across a reconnect.
  // biome-ignore lint/correctness/useExhaustiveDependencies: loadOlder reads current rows through its closure on purpose
  useEffect(() => {
    if (!hasMore || older === 'loading' || older === 'failed' || loading.current) return
    const attempt = `${threadId}:${macOnline}:${readySeq ?? 0}:${devicePinned}`
    const short = storedCount < SHORT_THREAD_ROWS
    if ((short || older === 'mac_offline') && autoTried.current !== attempt) {
      autoTried.current = attempt
      void loadOlder()
    } else if (paging && older === 'idle') {
      autoPages.current += 1
      void loadOlder()
    }
  }, [threadId, macOnline, readySeq, devicePinned, hasMore, older, storedCount, paging, generation, loads])

  // Announce new agent replies politely.
  const lastAgent = [...messages].reverse().find((m) => m.author === 'agent')

  let prevDay = ''
  return (
    <VoiceOrderContext.Provider value={order}>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <TurnOutline key={threadId} turns={turns} scrollRef={scrollRef} onSelect={selectTurn} header={turnsHost} />
        <ScrollRegion
          label="Messages"
          ref={scrollRef}
          onScroll={onScroll}
          onTouchStart={(e) => {
            fingerDown()
            liftOf(e.target)
          }}
          onTouchEnd={(e) => e.touches.length === 0 && fingerUp()}
          onTouchCancel={fingerUp}
          onPointerDown={(e) => e.pointerType !== 'touch' && e.button === 0 && fingerDown()}
          onPointerUp={(e) => e.pointerType !== 'touch' && fingerUp()}
          onPointerLeave={(e) => e.pointerType !== 'touch' && fingerUp()}
          onClickCapture={(event) => {
            finger.current = false // a click: the press is over, also when its release was not reported here
            if (event.target instanceof Element && event.target.closest('summary, [aria-expanded]')) {
              expandedAt.current = Date.now()
            }
          }}
          // A fixed 16 px under the last row. Jump-to-latest, the one corner button left, shows only away from the end, so no
          // room is kept for it: room that grew when it appeared fed back into the follow logic and a streaming reply
          // stopped being followed (red at e0b0d36 on WebKit).
          className={`relative flex-1 overflow-y-auto overscroll-contain pt-2 pb-4 ${turns.length >= 2 ? 'md:pl-7' : ''}`}
          data-testid="timeline"
        >
          <div
            ref={content}
            onLoadCapture={() => {
              pictureAt.current = performance.now()
            }}
          >
            {hasMore && (
              <div className="flex justify-center py-2">
                <Button variant="ghost" onClick={loadOlder} disabled={older === 'loading'} data-testid="load-earlier">
                  {older === 'loading'
                    ? 'Loading…'
                    : older === 'failed'
                      ? 'Could not load. Try again'
                      : messages.length === 0
                        ? 'Load messages'
                        : 'Load earlier messages'}
                </Button>
              </div>
            )}
            {olderError && (
              <p role="alert" data-testid="older-error" className="px-4 py-2 text-center text-sm text-text-2">
                {olderError}
              </p>
            )}
            {older === 'mac_offline' && (
              <p className="px-4 py-2 text-center text-sm text-text-2">
                Older messages live on your Mac. They'll load when it's back online.
              </p>
            )}
            {rows.length === 0 && !hasMore && (
              <div className={`flex flex-col items-center gap-4 px-6 text-center ${system ? 'py-8' : 'py-16'}`}>
                <Mascot state={macOnline ? 'pleased' : 'worried'} size={system ? 72 : 120} name={agent} />
                <PotteryFrieze />
                {system ? (
                  <p data-testid="thread-empty-explainer" className="m-0 max-w-[30ch] text-text-2">
                    {inbox.length > 0
                      ? `Ask ${agent} about anything above: what came in, what matters and what to do next.`
                      : `Nothing has come in. Ask ${agent} what it is watching.`}
                  </p>
                ) : (
                  <>
                    <p className="m-0 max-w-[30ch] text-text-2">No messages yet. Say hi.</p>
                    <p data-testid="thread-empty-explainer" className="m-0 max-w-[40ch] text-sm text-text-2">
                      A thread is one topic. Messages here stay here, so {agent} can answer and file updates by subject.
                      To rename it, give it an icon and color, set notifications or archive it, open its settings: the ⋯
                      button at the top on a computer, or Open menu and then the ⋯ beside its name on a phone.
                    </p>
                  </>
                )}
              </div>
            )}
            {rows.map((r) => {
              const message = r.message
              const grey = dimmed.has(r.key)
              const canRewind =
                rewindEnabled &&
                message?.author === 'owner' &&
                message.seq !== undefined &&
                message.seq < lastSeq &&
                !grey
              const day = dayLabel(r.at)
              const sep = day !== prevDay
              prevDay = day
              return (
                <Fragment key={r.key}>
                  {sep && (
                    <div className="flex items-center gap-3 px-4 py-3 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">
                      <span aria-hidden="true" className="h-px flex-1 bg-line" />
                      {day}
                      <span aria-hidden="true" className="h-px flex-1 bg-line" />
                    </div>
                  )}
                  {r.key === unreadKey && (
                    <div
                      id="unread-marker"
                      data-testid="unread-marker"
                      className="flex items-center gap-3 px-4 py-2 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2"
                    >
                      <span aria-hidden="true" className="h-px flex-1 bg-accent" />
                      New messages
                      <span aria-hidden="true" className="h-px flex-1 bg-accent" />
                    </div>
                  )}
                  <div className={grey ? 'opacity-60' : 'contents'} data-rewound={grey || undefined}>
                    <RowErrorBoundary resetKey={rowRevision(message ?? r.card ?? { id: r.key })}>
                      {message ? (
                        <MessageView
                          message={message}
                          cards={message.kind === 'card' ? cards : NO_CARDS}
                          inbox={message.kind === 'event' || message.author === 'hook' ? inbox : NO_INBOX}
                          onOpenImage={openImage}
                          onOpenItem={openItem}
                          choicesOpen={!grey && choicesIds.includes(message.id)}
                          repeat={r.repeat}
                          onRewind={canRewind ? startRewind : undefined}
                        />
                      ) : r.card ? (
                        <TimelineCard card={r.card} threadName={threadName} highlighted={r.card.id === highlightCard} />
                      ) : null}
                    </RowErrorBoundary>
                  </div>
                </Fragment>
              )
            })}
            {footer}
          </div>
          <Dialog
            open={rewindTarget?.thread_id === threadId}
            onOpenChange={(open) => {
              if (!open && !rewindBusy) setRewindTarget(null)
            }}
          >
            <DialogContent>
              <DialogTitle>Rewind chat?</DialogTitle>
              <DialogDescription>
                The agent will pick up from this message. Later messages will stay here in grey. Any work the agent
                already did, including changes to files, stays as it is.
              </DialogDescription>
              {rewindError && (
                <p role="alert" className="mt-3 text-sm text-text">
                  {rewindError}
                </p>
              )}
              <div className="mt-5 flex justify-end gap-2">
                <Button variant="outline" onClick={() => setRewindTarget(null)} disabled={rewindBusy}>
                  Cancel
                </Button>
                <Button onClick={() => void confirmRewind()} disabled={rewindBusy}>
                  {rewindBusy ? 'Rewinding…' : 'Rewind chat'}
                </Button>
              </div>
            </DialogContent>
          </Dialog>
          <div ref={live} className="sr-only [overflow-anchor:none]" aria-live="polite" role="log">
            {lastAgent?.text ? `${agent}: ${lastAgent.text.slice(0, 200)}` : ''}
          </div>
        </ScrollRegion>
        {/* bottom-right corner: jump-to-latest, clear of the composer */}
        <div className="pointer-events-none absolute right-3 bottom-3 flex flex-col items-end gap-2 [&>*]:pointer-events-auto">
          {away && rows.length > 0 && (
            <button
              type="button"
              data-testid="jump-to-latest"
              aria-label={jumpLabel(fresh)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={jump}
              className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-pill border border-line bg-surface px-3 text-sm font-medium text-text shadow-[0_2px_8px_rgb(0_0_0/0.25)] focus-visible:outline-2 focus-visible:outline-focus"
            >
              <IconArrowDown width={18} height={18} />
              {fresh > 0 && (
                <span
                  data-testid="jump-count"
                  className="grid min-w-5 place-items-center rounded-pill bg-accent px-1.5 text-xs font-semibold tabular-nums text-on-accent"
                >
                  {fresh > 99 ? '99+' : fresh}
                </span>
              )}
            </button>
          )}
        </div>
      </div>
      <ImageViewer att={viewer} onClose={closeViewer} />
    </VoiceOrderContext.Provider>
  )
}
