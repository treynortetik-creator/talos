import type { AttachmentRefT, CardT, InboxItemT } from '@talos-app/protocol'
import { ownValue } from '@talos-app/protocol'
import { Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { dayLabel } from '../../lib/format.ts'
import { editingInside } from '../../lib/keyboardViewport.ts'
import { heldShift, passPlaces, restartWaits, sweepPlaces } from '../../lib/pressArm.ts'
import { getTextSize, TEXT_SIZE_PERCENT } from '../../lib/theme.ts'
import { RowErrorBoundary, rowRevision } from '../../ui/ErrorBoundary.tsx'
import { Button } from '../../ui/index.ts'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { stuckSince } from '../bell/lines.ts'
import { noteThreadOpened } from '../bell/opened.ts'
import { type FindRequest, type OlderPage, ThreadFind } from '../find/ThreadFind.tsx'
import { type ReadingPlace, useReadingPlace } from '../find/useReadingPlace.ts'
import { isCovered, whenUncovered } from '../look/idle/cover.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { useAnswererName } from '../thread-sessions/threadAgent.ts'
import { useVoiceOrder, VoiceOrderContext } from './Attachments.tsx'
import { answerableChoicesIds, shownChoicesIds } from './ChoiceButtons.tsx'
import { FoldedCards, freePlace, useCardsFold, useFoldOpener } from './cardsFold.tsx'
import { DayLine, UnreadLine } from './DividerLines.tsx'
import { EmptyThread } from './EmptyThread.tsx'
import { typeLook, useFarRows } from './farRows.ts'
import { type HeldPlace, heldPlace } from './holdPlace.ts'
import { ImageViewer } from './ImageViewer.tsx'
import { JumpCorner } from './JumpCorner.tsx'
import {
  FOLLOW_NEW_TEXT,
  isFollowing,
  isNearBottom,
  LINE_IN_VIEW_PX,
  movedByLayout,
  NEAR_TOP_VIEWS,
  newArrivals,
  OWN_CHANGE_MS,
  type Seen,
  SHORT_THREAD_ROWS,
  seenOf,
  unreadMarker,
} from './jumpToLatest.ts'
import { useBrowserMoves } from './landing.ts'
import { takeLanded } from './liveReply.ts'
import { MessageView, TimelineCard } from './MessageView.tsx'
import { focusCard } from './NeedsYouChip.tsx'
import { useNewestFirst } from './newestFirst.ts'
import { outlineTurns } from './outlineTurns.ts'
import { clearOwnerScroll, markOwnerScroll, ownerMayScroll, watchOwnerScroll } from './ownerScroll.ts'
import { picturesIn } from './pictures.ts'
import { QuoteSelection } from './QuoteSelection.tsx'
import { useRewind } from './RewindDialog.tsx'
import { dropLine, keepLine, lineWaits, noteLine } from './readerLine.ts'
import { ReadAlongProvider, useThreadReading } from './readMark.ts'
import { oldestSeq } from './readSeq.ts'
import { inBoxes, useRowBoxes } from './rowBoxes.tsx'
import { TurnOutline } from './TurnOutline.tsx'
import { oldestStoredKey, rewoundMessages } from './timelineRows.ts'
import { carryOn } from './timelineScroll.tsx'
import { useImageViewer } from './useImageViewer.ts'
import { useReplySound } from './useReplySound.ts'
import { useThreadName } from './useThreads.ts'
import { asSeen, useTimelineRows } from './useTimelineRows.ts'
import { answeredCards, answeredLast, showNext } from './waitingCards.ts'
import { backToPlace, type Places, placesInView } from './windowCut.ts'

// What a row that shows no card, or no inbox item, is handed: the same empty list every time, so memo() sees no change.
const NO_CARDS: CardT[] = []
const NO_INBOX: InboxItemT[] = []

// scrollTop can have fractional pixels while the heights are rounded.
const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= 1

/** No scroll by hand for this long: the flick is over. */
const AT_REST_MS = 150

export function Timeline({
  threadId,
  covered = false,
  highlightCard,
  onOpenItem,
  scrollRef,
  turnsHost,
  onTurnsOpener,
  onTurnPicked,
  find,
  footer,
  visit,
  bare = false,
}: {
  threadId: string
  /** Full-screen search keeps the conversation mounted behind it. */
  covered?: boolean
  highlightCard?: string | undefined
  onOpenItem: (i: InboxItemT) => void
  scrollRef: React.RefObject<HTMLDivElement | null>
  turnsHost?: HTMLElement | null
  /** Told how to open the turn list, for a header whose menu lists it (TurnOutline). */
  onTurnsOpener?: (open: (() => void) | null) => void
  onTurnPicked?: (() => void) | undefined
  /** The find bar is open over this conversation. */
  find?: FindRequest | undefined
  /**
   * Shown after the last row, inside the scroll area (the working line). It is not a row: rows, their keys and the follow
   * logic above know nothing of it. Growth from it is followed by the ResizeObserver like a streaming reply: at the end the
   * view stays at the end, a few lines up it does not move. While the whole line is in view, a line that grows stays in view.
   */
  footer?: ReactNode
  /** Changes each time the owner opens this thread while it is on screen (its row, a notification): lib/threadOpens.ts. */
  visit?: unknown
  /**
   * The Inbox's conversation while it has no rows: only as tall as what it still has to say (a load button, a notice, the
   * working line), with no picture or sentence, because the list above it already says what is there (#2380).
   */
  bare?: boolean
}) {
  const client = useTalosClient()
  const agent = useAnswererName(threadId)
  useReplySound(threadId, agent, covered)
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const inbox = useTalos((s) => s.inbox)
  const threadName = useThreadName(threadId)
  const { rows, messages, cards, waiting } = useTimelineRows(threadId)
  const dimmed = useMemo(() => rewoundMessages(messages), [messages])
  const rewind = useRewind(threadId)
  // On a phone only the Conversation tab uses the turns. An empty outline mounts no rail or scroll observer.
  const showTurns = !useMediaQuery(PHONE_QUERY) || turnsHost?.dataset.turns === 'list'
  const turns = useMemo(() => (showTurns ? outlineTurns(rows) : []), [rows, showTurns])
  const order = useVoiceOrder(messages)
  const { viewer, openViewer, closeViewer } = useImageViewer()
  // A rebuilt callback would re-render every memoized row: the rows get ones that never change and read the latest through a ref.
  const openViewerRef = useRef(openViewer)
  openViewerRef.current = openViewer
  const openImage = useCallback((a: AttachmentRefT) => openViewerRef.current(a), [])
  const waitingFiles = useTalos((s) => s.waitingFiles)
  const pictures = useMemo(
    () =>
      viewer
        ? picturesIn(
            rows.flatMap((r) => r.message ?? []),
            waitingFiles,
          )
        : [],
    [viewer, rows, waitingFiles],
  )
  const openItemRef = useRef(onOpenItem)
  openItemRef.current = onOpenItem
  const openItem = useCallback((i: InboxItemT) => openItemRef.current(i), [])
  // Whether the Mac may hold earlier messages. True until a successful answer says otherwise: a device that has
  // never loaded this thread knows nothing, so "nothing here" must never be assumed.
  const [hasMore, setHasMore] = useState(() => !client.historyComplete?.(threadId))
  const [older, setOlder] = useState<'idle' | 'loading' | 'mac_offline' | 'failed'>('idle')
  // Counts finished loads. An answer that lands in the same frame as the ask leaves `older` where it was, and the next
  // page must still be considered.
  const [loads, setLoads] = useState(0)
  const autoTried = useRef<string | null>(null)
  const loading = useRef(false)
  // Why the last scroll-back failed when the Mac said so itself (clock off, update the app), shown until the next try.
  const [olderError, setOlderError] = useState<string | null>(null)
  const stick = useRef(true)
  const content = useRef<HTMLDivElement>(null)
  const boxes = useRowBoxes(threadId, rows)
  const footerBox = useRef<HTMLDivElement>(null)
  /**
   * The owner scrolled up away from the end and has not come back: growth inside the thread does not follow. Set from the
   * owner's own movement (a scroll that went UP), never from a gap worked out against content that has just grown: the
   * page growing under a view that has not caught up yet is not the owner leaving.
   */
  const leftEnd = useRef(false)
  // an open find bar counts as having left the end: nothing new moves the view from under the match being read
  const fold = useCardsFold(scrollRef, rows, cards, waiting, {
    opening: `${threadId} ${visit ?? ''} ${highlightCard ?? ''}`,
    finding: find !== undefined,
  })
  const findOpen = useRef(false)
  findOpen.current = find !== undefined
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

  // Mark read while the thread is open and visible.
  const lastSeq = messages.reduce((n, m) => Math.max(n, m.seq ?? 0), 0)
  // The Inbox thread also holds webhook items (shown in the list above its conversation). They count as unread on the relay
  // but are not messages, so a read mark that stopped at the last message would leave them unread there for good, and the
  // app icon would keep their number. Opening the Inbox is seeing them: its mark goes up to the newest frame this device has.
  const inboxSeq = useTalos((s) => (threadId === 'inbox' ? s.lastSeq : 0))
  const unreadHere = useTalos((s) => ownValue(s.unread, threadId) ?? 0)
  const readUptoHere = useTalos((s) => ownValue(s.readUpto, threadId))
  const readySeq = useTalos((s) => s.readySeq)
  const catchingUp = useTalos((s) => s.catchingUp === true)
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
  // Counted before the waiting ones are left out: a message that moves to the strip is not gone.
  const storedCount = messages.filter((m) => m.seq !== undefined).length
  const [prevStored, setPrevStored] = useState(storedCount)
  // A long absence replaced this thread's rows with its newest ones: there is more behind them again, whatever was known before.
  const cut = useTalos((s) => ownValue(s.windowCuts ?? {}, threadId))
  const [prevCut, setPrevCut] = useState(cut)
  const cutFrom = useRef<Places | null>(null) // what a reader had in view just before
  // Bumped when the open starts over, so the refs below start over with it.
  const [generation, setGeneration] = useState(0)
  const restart = (settled: boolean) => {
    setOpened({ thread: threadId, settled, unread: unreadHere, readUpto: readUptoHere })
    setPin({ thread: threadId, key: null })
    setHasMore(true)
    setOlder('idle')
    setOlderError(null)
    setGeneration((g) => g + 1)
  }
  if (opened.thread !== threadId) {
    restart(settledNow)
    setPrevStored(storedCount)
    setPrevCut(cut)
  } else if (cut !== prevCut) {
    // The unread count and read mark the open began with still hold (reading may have cleared the live count since).
    if (scrollRef.current) cutFrom.current = leftEnd.current ? placesInView(scrollRef.current) : []
    setPrevCut(cut)
    setPrevStored(storedCount)
    setPin({ thread: threadId, key: null })
    setHasMore(true)
    setOlder('idle')
    setOlderError(null)
    setGeneration((g) => g + 1)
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
  // Buttons wait for this run's first `ready`: a cached snapshot can hold a question already answered elsewhere.
  const caughtUp = readySeq !== undefined && connection === 'online'
  const choicesIds = useMemo(() => shownChoicesIds(messages, caughtUp), [messages, caughtUp])
  const finger = useRef(false)
  const { left, drawAll } = useNewestFirst(scrollRef, content, rows.length, {
    drawFrom: (left) => {
      if (highlightCard !== undefined || find !== undefined || generation > 0) return 0
      if (unreadKey && rows.some((r, i) => i < left && r.key === unreadKey)) return 0
      // Have every waiting button ready for a jump, including cards with a message of their own.
      const pending = new Set(cards.filter((c) => c.state === 'pending').map((c) => c.id))
      const questions = new Set(caughtUp ? choicesIds : answerableChoicesIds(messages))
      if (!pending.size && !questions.size) return left
      const first = rows.findIndex((r) => questions.has(r.key) || pending.has(r.card?.id ?? r.message?.card_id ?? ''))
      return first < 0 ? left : first
    },
    // Nothing comes in above a finger or while the owner scrolls, which it would hold up, unless they get near the top.
    wait: () => {
      const el = scrollRef.current
      if (!el || el.scrollTop < el.clientHeight) return false
      return (
        handMoves() || finger.current || ownerMayScroll(el) || (!leftEnd.current && el.scrollTop !== lastTop.current)
      )
    },
    atEnd: () => !leftEnd.current && scrollRef.current !== null && atBottom(scrollRef.current),
  })
  useFarRows(content, rows.length - left)
  // Unread messages that are not loaded yet: page back until the line can be placed, within reason.
  const autoPages = useRef(0)
  const pageCap = Math.min(10, Math.ceil(opened.unread / SHORT_THREAD_ROWS) + 1)
  const paging = hasMore && marker.needMore && autoPages.current < pageCap
  // the agent can say it waits, or its session gets stuck, while the thread is on screen: then it has been seen as well
  const waitsSince = useTalos((s) => {
    const status = ownValue(s.statuses, threadId)
    return status?.state === 'needs_you' ? status.since : undefined
  })
  const stuck = stuckSince(useWorkersStatus(), threadId)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `away` ends when a held view reaches the end, and then it is read
  useEffect(() => {
    if (covered) return
    const mark = () => {
      if (document.hidden) return
      // The idle scene hides this thread: what arrives behind it is not read until it is uncovered and painted (see below)
      if (isCovered(threadId)) return
      // Not seen, so still unread: what the Mac may hold while nothing is on screen yet, and what came in below a held view
      // (`held`). This sits here, not around the first call, so a tab switch cannot clear them either.
      const shown = lastSeq > 0 || messages.length > 0 || !hasMore
      if (!shown || paging || held.current) return
      // The count includes replies on catch-up pages still to come: a mark now would clear them unseen. This runs again
      // when the last page is in. The store is asked too: a tab switch can come before this render has caught up with it.
      if (catchingUp || client.store.getState().catchingUp) return
      client.markThreadRead(threadId, Math.max(lastSeq, inboxSeq) || client.store.getState().lastSeq)
      noteThreadOpened(client, threadId)
    }
    mark()
    document.addEventListener('visibilitychange', mark)
    // once the idle scene has gone and the thread has painted, the normal check runs again; a thread left behind drops its own
    const offUncovered = whenUncovered(threadId, mark)
    return () => {
      document.removeEventListener('visibilitychange', mark)
      offUncovered()
    }
  }, [
    client,
    threadId,
    covered,
    lastSeq,
    inboxSeq,
    hasMore,
    messages.length,
    paging,
    catchingUp,
    away,
    waitsSince,
    stuck,
  ])

  // Older messages come in above, or the load button goes after the last page: a reader stays on what is in view.
  // That is looked up just before the change is drawn, not when the page is asked for: they scroll on meanwhile, and
  // what grows below them must not count. A decided card can stay the first row through a page, so two messages are
  // watched: the first stored one, and the first of any kind for a page that has no stored one.
  const firstMessage = rows.find((r) => r.message && r.message.kind !== 'card')?.key
  // the lines above the messages, too: the button, and why a page did not come; and the rows still to be drawn
  const above = [
    oldestStoredKey(rows),
    firstMessage,
    hasMore,
    older === 'mac_offline',
    macOnline,
    olderError,
    left,
  ].join(' ')
  const aboveDrawn = useRef(above)
  const readFrom = useRef<Places | null>(null)
  /** The line a reader has at the top of the view (holdPlace.ts). */
  const place = useRef<HeldPlace | null>(null)
  const leftDrawn = useRef(left)
  if (above !== aboveDrawn.current && scrollRef.current) {
    const moreRows = left !== leftDrawn.current && (finger.current || !atBottom(scrollRef.current))
    readFrom.current = leftEnd.current || moreRows ? placesInView(scrollRef.current) : null
  }
  useLayoutEffect(() => {
    aboveDrawn.current = above
    const el = scrollRef.current
    const from = readFrom.current
    readFrom.current = null
    if (!el || !from || cutFrom.current) return // replaced rows have their own effect below
    stick.current = false // a reader a little way up must not be taken to the end by older rows
    if (!backToPlace(el, from)) return
    dropLine()
    lastTop.current = el.scrollTop // our own scroll: it says nothing about the owner
    place.current?.note(el) // the new rows take some of their height only after this
    sweepPlaces(true)
  }, [above, scrollRef])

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

  // The one who may take the thread from its end besides the owner: the paragraph being read aloud. It gives it back (readMark.ts).
  const held = useRef(false)
  const reading = useThreadReading({ scrollRef, stick, leftEnd, held, finger, findOpen, pinToBottom })

  // Following new content must not move an answer button the owner has in view, and nothing moves under a finger that is
  // down: such a button is kept where it is (content growing above it scrolls along) and Jump offers what came below.
  // Not in a thread the owner has not touched since opening it, however late it grows, nor behind another window: the end wins.
  // A button that moves then takes no press until it has been still again (pressArm.ts), and that press is a touch: it is held.
  const untouched = useRef(true)
  const landsOnEnd = useCallback((el: HTMLDivElement): boolean => {
    if (held.current || leftEnd.current || findOpen.current) return false
    // the keyboard is on something in the thread: the owner is aiming at it, as with a press
    const at = document.activeElement
    if (at !== el && el.contains(at)) untouched.current = false
    return untouched.current || document.hidden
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
  useLayoutEffect(() => {
    if (left === leftDrawn.current) return
    leftDrawn.current = left
    const el = scrollRef.current
    if (!el || !stick.current || leftEnd.current) return
    follow(el)
    place.current?.note(el) // a scroll that begins now starts from here
  }, [left, scrollRef, follow])
  /** A reader's line stays where it is while the finished message takes the live row's place, and as it settles (readerLine.ts). */
  const stayOnLine = useCallback((el: HTMLDivElement, key?: string): boolean => {
    if (!keepLine(el, key)) return false
    if (key === undefined && lineWaits()) return true
    turnScrollTop.current = el.scrollTop // our own scroll, as in follow()
    lastTop.current = el.scrollTop
    sweepPlaces(true)
    return true
  }, [])
  /** When a scroll by hand last moved the thread. A flick runs on long after the finger went: each step belongs to the one before. */
  const handAt = useRef(Number.NEGATIVE_INFINITY)
  /** A finger that scrolled and now rests may go on: the scroll ends when it lifts. One that only presses is no scroll. */
  const handMoves = useCallback(
    () =>
      performance.now() - handAt.current < AT_REST_MS || (finger.current && handAt.current > Number.NEGATIVE_INFINITY),
    [],
  )
  // Release older pages only at the very end. Check again after the last scroll, with no finger or selection to disturb.
  useEffect(() => {
    if (
      away ||
      covered ||
      find !== undefined ||
      highlightCard !== undefined ||
      storedCount < 400 ||
      older !== 'idle' ||
      paging
    )
      return
    const timer = setTimeout(() => {
      const el = scrollRef.current
      if (
        !el?.clientHeight ||
        isCovered(threadId) ||
        !stick.current ||
        held.current ||
        leftEnd.current ||
        finger.current ||
        handMoves() ||
        loading.current ||
        viewerOpen.current ||
        editingInside(el) ||
        document.getSelection()?.isCollapsed === false ||
        !atBottom(el)
      )
        return
      client.trimThread?.(threadId, opened.unread ? (opened.readUpto ?? 0) : undefined)
    }, 500)
    return () => clearTimeout(timer)
  }, [client, threadId, away, covered, find, highlightCard, opened, storedCount, older, paging, handMoves, scrollRef])
  const atRest = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(atRest.current), [])
  const lifted = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(lifted.current), [])
  const fingerDown = () => {
    clearTimeout(lifted.current)
    finger.current = true
    handAt.current = Number.NEGATIVE_INFINITY // a touch stops the flick
    untouched.current = false // the owner is aiming at something here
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
    turnScrollTop.current = null
    finger.current = false
    clearOwnerScroll() // the tap that opened this thread
    const el = scrollRef.current
    if (!el) return
    if (readingPlace.current) readingPlace.current = 'end'
    pinToBottom(el)
    untouched.current = true
  }, [threadId, visit])

  // Back online, or back from another app: rows catch up now, as after an open. A thread left scrolled up, or held still for a
  // button the owner had in view, stays where it is.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each `ready` starts a catch-up
  useEffect(() => {
    const again = () => {
      const el = scrollRef.current
      if (el && !document.hidden && stick.current && !leftEnd.current && !held.current) untouched.current = true
    }
    if (connection === 'online') again()
    document.addEventListener('visibilitychange', again)
    return () => document.removeEventListener('visibilitychange', again)
  }, [connection, readySeq, scrollRef])

  // A new reply wins over an old one being read, before anything below asks whether the thread is at its end.
  useLayoutEffect(() => {
    if (newArrivals(seen.current, asSeen(rows)) > 0) reading.arrived()
  }, [rows, reading])

  const question = choicesIds.at(-1)
  // A question that comes while the view is at the end lands like an open: its buttons show whole. Before the rows are followed.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && question && stick.current && !leftEnd.current && !held.current) untouched.current = true
  }, [question, scrollRef])

  // React moves an answered card up by taking the waiting ones out and back in, and the browser clamps the view up meanwhile.
  // So the view goes back first, the thread follows as ever, and an answer given here shows the next card.
  const waited = useRef({ threadId, waiting })
  const movedOn = useRef(false) // scrolled away since the last click
  useLayoutEffect(() => {
    const el = scrollRef.current
    const before = waited.current
    waited.current = { threadId, waiting }
    const { gone, next } = answeredCards(before.waiting, waiting)
    if (!el || before.threadId !== threadId || !gone.length) return
    el.scrollTop = lastTop.current
    if (editingInside(el)) return
    if (!finger.current && answeredLast(gone, next)) {
      clearOwnerScroll() // the last one: like sending a message, also when they had scrolled up to read the card
      if (readingPlace.current) readingPlace.current = 'end'
      pinToBottom(el)
      untouched.current = true
      return
    }
    if (leftEnd.current) el.scrollTop += heldShift(el) ?? 0
    else follow(el)
    const shown = movedOn.current || finger.current ? undefined : showNext(el, gone, next)
    if (shown) stick.current = shown === 'whole' // held there, also when a line comes in above it; a top is left alone
    turnScrollTop.current = el.scrollTop // our own scroll, as in follow()
    lastTop.current = el.scrollTop
    noteEnd(el)
    leftEnd.current = !atBottom(el) && (shown ? shown === 'top' : leftEnd.current)
    held.current = !atBottom(el) && !leftEnd.current
    setAway(!isNearBottom(el) || held.current)
    sweepPlaces(true)
  }, [waiting, threadId, scrollRef, follow, noteEnd, pinToBottom])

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
    // the finished reply took over from the live row of a reply that grew while the owner was reading further up: they stay there
    // (whatever the newest row is: a waiting card stands after the reply)
    const last = rows.findLast((r) => r.message && r.message.kind !== 'card')
    const answer = last?.message?.author === 'agent' && !seen.current?.keys.has(last.key) ? last.key : undefined
    const landed = takeLanded(threadId)
    if (leftEnd.current && !justSent && (landed || (answer !== undefined && noteLine(threadId, answer)))) {
      if (answer === undefined) dropLine()
      else stayOnLine(el, answer)
      setAway(true)
      return
    }
    if (!stick.current && !justSent) return
    // A card field is being edited: a new row must not scroll it away. Leave the owner where they are and offer Jump.
    if (editingInside(el)) {
      stick.current = false
      setAway(true)
      return
    }
    if (justSent) {
      clearOwnerScroll()
      if (readingPlace.current) readingPlace.current = 'end'
      fold.fold() // drawn before the next frame; the size check then takes the view to the new end
      pinToBottom(el)
      untouched.current = true // the reply is followed too, also with another question's buttons in view
    } else follow(el)
  }, [rows.length, scrollRef, pinToBottom, follow])

  // The rows were replaced (`cut`): a reader stays on what they read, or lands on the end when that is gone, like everyone else.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per cut
  useLayoutEffect(() => {
    const el = scrollRef.current
    const from = cutFrom.current
    cutFrom.current = null
    if (!el || !from) return
    if (!leftEnd.current) follow(el)
    else if (backToPlace(el, from)) settleAt(el)
    else pinToBottom(el)
  }, [cut])

  // Rows that arrive while the owner is scrolled away, or the view is held, are counted on the jump button.
  useLayoutEffect(() => {
    const view = asSeen(rows)
    const n = !stick.current || held.current ? newArrivals(seen.current, view) : 0
    if (n > 0) setFresh((c) => c + n)
    seen.current = seenOf(view)
  }, [rows])

  // The keyboard resizes the view; images, fonts, cards and code the content. Observe both before the first paint.
  const expandedAt = useRef(0)
  useLayoutEffect(() => {
    const el = scrollRef.current
    const body = content.current
    if (!el || !body || typeof ResizeObserver === 'undefined') return
    const measure = () => ({
      height: el.scrollHeight,
      view: el.clientHeight,
      body: body.offsetHeight,
      line: footerBox.current?.offsetHeight ?? 0,
    })
    let last = measure()
    let look = `${el.clientWidth} ${typeLook()}`
    const here = heldPlace(body)
    place.current = here
    /**
     * The status line under the last row grew ("Waiting for..." became the two-row "Can't reach Claude...", #2083) and it was
     * whole in view before, by the sizes from before the growth. A view a few pixels short of the end counts: nothing looked
     * cut off, so nothing told the owner to scroll. Only the line's own growth counts, never a reply's or an opened row's.
     */
    const visibleLineGrew = () => {
      const was = last
      last = measure()
      const grew = last.line - was.line
      return (
        grew > 0 &&
        Math.abs(last.body - was.body - grew) <= 1 && // offsetHeight rounds
        was.height - el.scrollTop - was.view <= (LINE_IN_VIEW_PX * TEXT_SIZE_PERCENT[getTextSize()]) / 100
      )
    }
    /** Puts the line a reader has at the top back where it was. False: there is none to keep. */
    const holdLine = (atOnce = false): boolean => {
      if (reading.glideRunsOn()) return false
      if (!atOnce && handMoves()) {
        // iOS up to 26 stops a flick for a scroll of ours: the line goes along with the hand (holdPlace.ts), and is put right at rest.
        // Not for another width or text size (`atOnce`): that moves the line by whole screens
        clearTimeout(atRest.current)
        atRest.current = setTimeout(() => {
          if (!holdLine()) here.note(el)
        }, AT_REST_MS)
        return true
      }
      const from = el.scrollTop
      if (!here.hold(el, lastTop.current)) return false
      if (el.scrollTop === from) return true
      carryOn(el, el.scrollTop - from)
      turnScrollTop.current = el.scrollTop // our own scroll, as in follow()
      lastTop.current = el.scrollTop
      sweepPlaces(true)
      return true
    }
    /** The thread or its view has another size. True: the line at the top was kept. */
    const settle = (): boolean => {
      const lineGrew = visibleLineGrew() // first: it also takes the sizes the next change is compared with
      const end = endBox.current
      const now = `${el.clientWidth} ${typeLook()}`
      const turned = look !== now // another width or text size
      look = now
      /** The view itself changed, at the end: the window, a turned phone, the keyboard. */
      const atEnd = end !== null && !leftEnd.current && (turned || end.clientHeight !== el.clientHeight)
      if (editingInside(el)) return holdLine(turned)
      if (viewerOpen.current) {
        if (!atEnd) return holdLine(turned)
        pinToBottom(el) // the phone was turned to look at a picture
        return false
      }
      if (cardLink.current === 'open' && linked.current?.isConnected) {
        // the card and what is above it take their height after the jump
        linked.current.scrollIntoView({ block: 'center' })
        sweepPlaces(true)
        return false
      }
      if (lineGrew) {
        follow(el) // to the end, unless an answer button the owner has in view (or a finger down) holds the thread where it is
        return false
      }
      if (leftEnd.current) {
        if (stayOnLine(el)) return false
        const kept = holdLine(turned)
        // The thread can fit again after a resize without firing a scroll event.
        if (!atBottom(el) || reading.gliding()) return kept
        pinToBottom(el)
        return false
      }
      // Leave an expanded row where the owner opened it.
      if (Date.now() - expandedAt.current < OWN_CHANGE_MS) return holdLine(turned)
      // The view itself got shorter or taller (the message box, the window) while it was at the end: the end stays in it, and its
      // buttons with it. Only what comes into the thread is held off a button.
      if (atEnd && (turned || end.scrollHeight === el.scrollHeight) && !finger.current) {
        pinToBottom(el)
        restartWaits()
        return false
      }
      if (finger.current) holdLine(turned)
      follow(el)
      return false
    }
    const ro = new ResizeObserver(() => {
      if (!settle()) here.note(el)
    })
    ro.observe(el)
    ro.observe(body)
    return () => ro.disconnect()
  }, [scrollRef, pinToBottom, follow, stayOnLine, reading, handMoves])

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
    if (cardLink.current === 'waiting') focusCard(el)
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

  const browserMoves = useBrowserMoves(content, () => {
    const el = scrollRef.current
    if (el && untouched.current && !leftEnd.current && !atBottom(el) && !editingInside(el)) follow(el)
  })
  const turnScrollTop = useRef<number | null>(null)
  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    if (leftEnd.current && place.current?.cutOff(el)) {
      lastTop.current = el.scrollTop // still a reader: their line is put back in this very frame
      return
    }
    if (el.scrollTop !== turnScrollTop.current) {
      turnScrollTop.current = null
      stick.current = isFollowing(el)
    }
    // Nobody scrolls the thread under an open picture: a phone turned there made the browser cut the view off.
    if (viewerOpen.current && !leftEnd.current && movedByLayout(endBox.current, el)) return pinToBottom(el)
    // The page moved the view while it settled, not the owner (landing.ts). At an unchanged height no ResizeObserver comes with
    // that, so the view goes back here. Any other move without input is a reader's too (VoiceOver, find on page).
    const moved = lastTop.current - el.scrollTop
    if (moved >= 0 && leftEnd.current && atBottom(el) && lineWaits()) return // cut off by the browser (readerLine.ts)
    if (moved !== 0) dropLine()
    const belongsAtEnd = endBox.current !== null && !leftEnd.current && !findOpen.current && !finger.current
    if (moved !== 0 && !atBottom(el) && belongsAtEnd && !editingInside(el) && reading.glideRunsOn())
      return pinToBottom(el)
    const settling =
      moved > 0 &&
      !atBottom(el) &&
      endBox.current !== null &&
      !leftEnd.current && // a jump to a card or a turn has just left it
      !findOpen.current &&
      !finger.current &&
      !ownerMayScroll(el) &&
      Date.now() - expandedAt.current >= OWN_CHANGE_MS &&
      !viewerOpen.current &&
      !editingInside(el) &&
      (movedByLayout(endBox.current, el) || browserMoves.explain(el, moved, untouched.current))
    if (settling) return follow(el)
    const byReading = reading.moved(el, lastTop.current, (px) => browserMoves.explain(el, px, true))
    if (el.scrollTop !== lastTop.current && !atBottom(el) && !byReading) movedOn.current = true
    if (atBottom(el)) leftEnd.current = false
    else if (el.scrollTop < lastTop.current || (held.current && el.scrollTop > lastTop.current)) {
      leftEnd.current = true
      untouched.current = false
    }
    lastTop.current = el.scrollTop
    noteEnd(el)
    // The jump button has a wider threshold than the layout pin.
    const nearBottom = isNearBottom(el)
    if (atBottom(el)) held.current = false
    setAway(!nearBottom || held.current)
    if (nearBottom) setFresh(0)
    // A reader near the top with more behind it: fetch the next page before they hit the wall. Never for a thread at
    // its end, as it opens, and not again by itself after a refusal: the button asks then.
    const nearTop = leftEnd.current && el.scrollTop < NEAR_TOP_VIEWS * el.clientHeight
    if (nearTop && left === 0 && hasMore && older === 'idle' && !olderError && rows.length > 0) void loadOlder()
  }

  const selectTurn = (id: string) => {
    if (left > 0) flushSync(drawAll)
    const el = scrollRef.current
    const node = Array.from(el?.querySelectorAll<HTMLElement>('[data-msg-id]') ?? []).find(
      (node) => node.dataset.msgId === id,
    )
    if (!el || !node) return
    node.scrollIntoView({ block: 'start', behavior: 'instant' })
    settleAt(el)
  }

  /** The view was just put on a chosen place in the conversation: it stays there, and nothing new pulls it away. */
  const settleAt = (el: HTMLDivElement) => {
    dropLine() // a turn or a place found wins over the line of a reader (readerLine.ts)
    markOwnerScroll()
    sweepPlaces(true)
    const atEnd = isNearBottom(el)
    stick.current = atEnd
    leftEnd.current = !atEnd
    untouched.current = false
    turnScrollTop.current = el.scrollTop
    lastTop.current = el.scrollTop
    setAway(!atEnd)
    if (atEnd) setFresh(0)
  }

  // Where the owner was reading when the find bar opened (find/useReadingPlace.ts).
  const readingPlace = useRef<ReadingPlace>(null)
  useReadingPlace(readingPlace, find !== undefined, {
    scrollRef,
    stick,
    leftEnd,
    untouched,
    awayForIt: reading.awayForIt,
    pinToBottom,
    settleAt,
  })

  const jump = (e: React.MouseEvent<HTMLButtonElement>) => {
    const el = scrollRef.current
    if (!el) return
    passPlaces(el)
    clearOwnerScroll()
    if (readingPlace.current) readingPlace.current = 'end'
    pinToBottom(el)
    // Keyboard use: the button is about to unmount, so keep focus in the thread. A tap never took focus off the box
    // (onMouseDown below), and it must stay there or the on-screen keyboard closes.
    if (document.activeElement === e.currentTarget) el.focus({ preventScroll: true })
  }

  // The line's cards open, and the view goes to the top of card `id`, by itself the first; or they are folded again. Their buttons take
  // no press for ARM_MS, like any that appear. `place`: where the line was tapped.
  const tapFold = (place?: DOMRect, id = fold.ids[0]) => {
    const el = scrollRef.current
    if (!el) return
    const card = document.getElementById(`card-${id}`)
    flushSync(fold.toggle)
    clearOwnerScroll()
    if (fold.open || !card) el.scrollTop = el.scrollHeight
    else el.scrollTop += card.getBoundingClientRect().top - el.getBoundingClientRect().top
    if (!fold.open && card && (!place || document.activeElement?.matches('[data-testid="folded-cards"]')))
      focusCard(card)
    if (place) freePlace(el, place)
    settleAt(el)
    noteEnd(el)
    leftEnd.current = !atBottom(el)
    restartWaits()
  }
  useFoldOpener((id) => {
    if (fold.open || !fold.ids.includes(id)) return false
    tapFold(undefined, id)
    return true
  })

  // The page being fetched, so a second caller waits for its answer instead of asking twice.
  const pageAnswer = useRef<Promise<OlderPage>>(Promise.resolve('loaded'))
  const threadNow = useRef(threadId)
  threadNow.current = threadId
  const loadOlder = (): Promise<OlderPage> => {
    if (!loading.current) pageAnswer.current = fetchOlder()
    return pageAnswer.current
  }
  const fetchOlder = async (): Promise<OlderPage> => {
    loading.current = true
    // Every ask counts as the attempt for this link, so a press of the button is not retried at once as "new".
    autoTried.current = `${threadId}:${macOnline}:${readySeq ?? 0}:${devicePinned}`
    setOlder('loading')
    setOlderError(null)
    // Read now, not from this render: the rows may have changed since (a wipe after `ready`).
    const firstSeq = oldestSeq(ownValue(client.store.getState().messages, threadId))
    try {
      const res = await client.loadHistory(threadId, firstSeq)
      if (threadNow.current !== threadId) return 'failed' // it says nothing about the thread that is open by now
      if (res.stale) {
        // The page was cut from a window that is gone: ask again from what is held now.
        autoTried.current = null
        setOlder('idle')
      } else if (res.unavailable === 'mac_offline') {
        // Says nothing about the history itself: hasMore stays true, and it is asked again when the Mac is back.
        setOlder('mac_offline')
        return 'failed'
      } else {
        setHasMore(res.hasMore)
        setOlder('idle')
      }
      return 'loaded'
    } catch (e) {
      if (threadNow.current !== threadId) return 'failed'
      // The Mac's own refusal is shown as it is and the button stays as it was; anything else flips the button to
      // "Could not load. Try again": never reads as "no more".
      if (e instanceof TalosClientError && e.code !== 'internal' && e.code !== 'mac_offline' && e.message) {
        setOlder('idle')
        setOlderError(e.message)
      } else setOlder('failed')
      return 'failed'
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

  // The last ask was answered "the Mac is offline" and it still is: a press could only say so again. The sentence stays, and
  // the effect above asks by itself when the Mac or the server connection is back. Until such an answer the button is
  // useful: the server may still hold earlier messages of its own.
  const olderNeedsMac = older === 'mac_offline' && !macOnline
  const before = rows[left - 1]
  let prevDay = before ? dayLabel(before.at) : ''
  return (
    <ReadAlongProvider value={reading.messages}>
      <VoiceOrderContext.Provider value={order}>
        <div className={`relative flex min-h-0 flex-col ${bare ? 'max-h-[45%] flex-none' : 'flex-1'}`}>
          <TurnOutline
            key={threadId}
            turns={turns}
            left={left}
            scrollRef={scrollRef}
            onSelect={(id) => {
              onTurnPicked?.()
              selectTurn(id)
            }}
            header={turnsHost}
            onOpener={onTurnsOpener}
          />
          {find && (
            <ThreadFind
              threadId={threadId}
              request={find}
              scrollRef={scrollRef}
              hasMore={hasMore}
              loadOlder={loadOlder}
              onMoved={settleAt}
            />
          )}
          <ScrollRegion
            label="Messages"
            ref={scrollRef}
            tabIndex={bare && !hasMore ? -1 : 0} // empty: no stop for the Tab key
            onScroll={(e) => {
              const el = e.currentTarget
              const ours = lastTop.current === el.scrollTop
              const byHand = !ours && (ownerMayScroll(el) || handMoves())
              if (byHand) handAt.current = performance.now()
              onScroll()
              place.current?.scrolled(el, ours ? 'page' : byHand ? 'hand' : 'browser')
            }}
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
              movedOn.current = false
              finger.current = false // a click: the press is over, also when its release was not reported here
              if (event.target instanceof Element && event.target.closest('summary, [aria-expanded]')) {
                expandedAt.current = Date.now()
              }
            }}
            // A fixed 16 px under the last row. Jump-to-latest, the one corner button left, shows only away from the end, so no
            // room is kept for it: room that grew when it appeared fed back into the follow logic and a streaming reply
            // stopped being followed.
            // The browser's own scroll anchor is off: it moves the view a second time for what holdPlace.ts has put right already.
            className={`relative flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none] ${bare ? '' : 'pt-2 pb-4'} ${turns.length >= 2 ? 'md:pl-7' : ''}`}
            data-testid="timeline"
            data-pictures=""
          >
            {/* a long word breaks: one that sticks out makes the whole chat scroll sideways */}
            <div ref={content} onLoadCapture={browserMoves.loaded} className="break-words">
              {hasMore && !olderNeedsMac && (
                <div className="flex justify-center py-2">
                  <Button
                    variant="ghost"
                    onClick={() => void loadOlder()}
                    disabled={older === 'loading'}
                    data-testid="load-earlier"
                  >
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
              {rows.length === 0 && messages.length === 0 && !hasMore && !bare && (
                <EmptyThread agent={agent} macOnline={macOnline} />
              )}
              {inBoxes(rows.slice(left), boxes, (r) => {
                const message = r.message
                const grey = dimmed.has(r.key)
                const cardId = r.card?.id ?? message?.card_id
                const folded = !fold.open && cardId !== undefined && fold.ids.includes(cardId)
                const canRewind =
                  rewind.enabled &&
                  message?.author === 'owner' &&
                  message.seq !== undefined &&
                  message.seq < lastSeq &&
                  (rewind.through === undefined || (message.seq > 0 && message.seq < rewind.through)) &&
                  !grey
                const day = dayLabel(r.at)
                const sep = day !== prevDay
                prevDay = day
                return (
                  <Fragment key={r.key}>
                    {fold.below !== undefined && fold.below === cardId && <FoldedCards fold={fold} onTap={tapFold} />}
                    {sep && !folded && <DayLine day={day} />}
                    {r.key === unreadKey && !folded && <UnreadLine />}
                    <div
                      className={folded ? 'hidden' : grey ? 'opacity-60' : 'contents'}
                      data-rewound={grey || undefined}
                      data-find-row={r.key}
                    >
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
                            answerer={agent}
                            onRewind={canRewind ? rewind.start : undefined}
                          />
                        ) : r.card ? (
                          <TimelineCard
                            card={r.card}
                            threadName={threadName}
                            highlighted={r.card.id === highlightCard}
                          />
                        ) : null}
                      </RowErrorBoundary>
                    </div>
                  </Fragment>
                )
              })}
              {/* never the browser's scroll anchor: the finished reply would push a reader who scrolled up to the end */}
              <div ref={footerBox} className="[overflow-anchor:none]">
                {footer}
              </div>
              {fold.below === undefined && <FoldedCards fold={fold} onTap={tapFold} />}
            </div>
            {rewind.dialog}
          </ScrollRegion>
          <QuoteSelection key={`quote-${threadId}`} threadId={threadId} listRef={scrollRef} />
          <JumpCorner show={away && rows.length > 0} fresh={fresh} onJump={jump} />
        </div>
        <ImageViewer
          att={viewer}
          onClose={closeViewer}
          pictures={pictures}
          unread={{ before: hasMore }}
          more={(d) => (d < 0 && hasMore ? loadOlder().then((page) => page === 'loaded') : undefined)}
          list={scrollRef}
        />
      </VoiceOrderContext.Provider>
    </ReadAlongProvider>
  )
}
