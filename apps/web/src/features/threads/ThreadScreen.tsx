import { type InboxItemT, MsgId } from '@talos-app/protocol'
import { Suspense, useEffect, useRef, useState } from 'react'
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { headerEndPad, useChatWidth } from '../../lib/chatWidth.ts'
import { useTalos } from '../../lib/client.ts'
import { TEXT_SIZE_PERCENT, type TextSize, useTextSize } from '../../lib/theme.ts'
import { useOpenCount } from '../../lib/threadOpens.ts'
import { useThreadStatus } from '../../lib/threadStatus.ts'
import { IconBack } from '../../ui/icons.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { FirstRunCard } from '../agent-config/FirstRun.tsx'
import { SETUP_THREAD_ID } from '../agent-config/setupThread.ts'
import { BugCornerButton } from '../bugreport/BugButton.tsx'
import { useAwaitingOwner } from '../cards/useAwaitingOwner.ts'
import { Composer } from '../composer/Composer.tsx'
import { DropZone } from '../composer/DropZone.tsx'
import { useCurtainAvailable } from '../curtain/entry.tsx'
import { RawThread } from '../curtain/RawThread.tsx'
import { ThreadViewSwitch } from '../curtain/ThreadViewSwitch.tsx'
import { setCurtainView, useCurtainView } from '../curtain/viewMode.ts'
import { UndoStrip } from '../inbox/undo.tsx'
import { PANES_QUERY, PaneToolbar } from '../panes/Panes.tsx'
import { PHONE_QUERY } from '../phone/PhoneChrome.tsx'
import { PhoneHeader } from '../phone/PhoneHeader.tsx'
import { usePhonePanel } from '../phone/phoneStore.ts'
import { ContextView, InboxScreen } from '../registry.ts'
import { ThreadSearchPanel, threadSearchMemo } from '../search/ThreadSearchPanel.tsx'
import { useMediaQuery } from '../settings/useMedia.ts'
import { SessionPill } from '../thread-sessions/SessionStatus.tsx'
import { rowShowsSession, useSessionWords } from '../thread-sessions/useSessionWords.ts'
import { WaitingLine } from '../thread-sessions/WaitingLine.tsx'
import { ArchivedBanner } from './ArchivedBanner.tsx'
import { Banners } from './Banners.tsx'
import { ChatWidthButton } from './ChatWidthButton.tsx'
import { HeaderStatusLabel } from './HeaderStatusLabel.tsx'
import { ItemSheet } from './ItemSheet.tsx'
import { NeedsYouChip } from './NeedsYouChip.tsx'
import { StatusWord } from './StatusPill.tsx'
import { StoppedStrip } from './StoppedStrip.tsx'
import { ThreadSettings } from './ThreadSettings.tsx'
import { Timeline } from './Timeline.tsx'
import { TimelineScrollProvider } from './timelineScroll.tsx'
import { useAgentName } from './useThreads.ts'
import { WorkingLine } from './WorkingLine.tsx'
import { useThreadState, WorkingRow } from './WorkingRow.tsx'

/** Narrower than this, the header's pane buttons move into the thread menu. */
const HEADER_ROOM_PX = 704

/** The header's room scales with the text size: the same pixels hold fewer words at Largest (#1746). */
const headerRoomPx = (size: TextSize): number => HEADER_ROOM_PX * (TEXT_SIZE_PERCENT[size] / 100)

export function ThreadScreen({ highlightCard }: { highlightCard?: string }) {
  const { thread: threadId = '' } = useParams()
  const [params] = useSearchParams()
  const m = params.get('m')
  if (m && MsgId.safeParse(m).success) {
    return (
      <Suspense fallback={null}>
        <ContextView key={`${threadId}:${m}`} threadId={threadId} messageId={m} />
      </Suspense>
    )
  }
  return <ThreadView key={threadId} threadId={threadId} highlightCard={highlightCard} />
}

export function ThreadView({ threadId, highlightCard }: { threadId: string; highlightCard?: string | undefined }) {
  const nav = useNavigate()
  const agent = useAgentName()
  const rawAvailable = useCurtainAvailable(threadId)
  const rawChosen = useCurtainView(threadId) === 'raw'
  // a card link (an approval push) must show the chat, where the card is: it never lands on the raw feed
  const raw = rawAvailable && rawChosen && !highlightCard
  useEffect(() => {
    if (highlightCard && rawChosen) setCurtainView(threadId, 'chat')
  }, [highlightCard, rawChosen, threadId])
  const chatWidth = useChatWidth()
  const threads = useTalos((s) => s.threads)
  const thread = threads.find((t) => t.id === threadId)
  const status = useThreadStatus(threadId)
  // CC-C3: the live mod knows better than the status frame when Claude is mid-turn, but only for this thread (D15).
  const state = useThreadState(threadId)
  // the thread's own session (Option C), when it has one: its words win over the agent's status line in the header
  const sessionWords = useSessionWords(threadId)
  // only when it has something to say: a plain idle session keeps the agent's own status (on a call, queued...)
  const session = rowShowsSession(sessionWords) ? sessionWords : null
  const firstCard = useAwaitingOwner(threadId).find((c) => c.kind === 'permission')
  const [item, setItem] = useState<InboxItemT | null>(null)
  // the phone's thread search, laid over the thread (which stays mounted, so closing keeps the scroll place)
  const location = useLocation()
  const visit = useOpenCount(location.pathname)
  const [searching, setSearching] = useState(() => threadSearchMemo(location.state) !== null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const phone = useMediaQuery(PHONE_QUERY)
  const panesWide = useMediaQuery(PANES_QUERY)
  // a header too narrow to name its actions (the panes or the session panel took the room) keeps only the thread menu, which
  // then lists them (owner, 2026-11-15): measured on the header itself, since panes narrow it without the window changing
  const [headerEl, headerRef] = useState<HTMLElement | null>(null)
  const [turnsHost, setTurnsHost] = useState<HTMLDivElement | null>(null)
  const [cramped, setCramped] = useState(false)
  // the text size is a dependency: a change that does not resize the header (another window, a setting) re-measures
  const textSize = useTextSize()
  useEffect(() => {
    if (!headerEl || typeof ResizeObserver === 'undefined') return
    const measure = () => setCramped(headerEl.clientWidth < headerRoomPx(textSize))
    const ro = new ResizeObserver(measure)
    ro.observe(headerEl)
    measure()
    return () => ro.disconnect()
  }, [headerEl, textSize])
  // the phone menu and session panel follow the thread on screen, whichever route (/t/:id, /card/:id) put it there
  const setPhoneThread = usePhonePanel((s) => s.setThread)
  useEffect(() => {
    setPhoneThread(threadId)
    return () => setPhoneThread(null)
  }, [threadId, setPhoneThread])

  if (threads.length > 0 && !thread) return <Navigate to="/threads" replace />
  if (!thread)
    return (
      <div className="relative flex-1">
        <Banners />
        <BugCornerButton />
      </div>
    )
  const isInbox = thread.id === 'inbox'
  const browseTurns = <div ref={setTurnsHost} className="contents" />

  const chat = (
    <DropZone threadId={threadId} enabled className="relative flex h-full min-h-0 flex-col" data-testid="thread-screen">
      {/* everything under the search panel in ONE container: while the panel is open it is inert and hidden from a screen reader, whatever mounts in it later (a stopped strip, a banner) */}
      <div
        data-testid="thread-under-search"
        className="contents"
        inert={phone && searching}
        aria-hidden={phone && searching ? true : undefined}
      >
        {phone ? (
          <PhoneHeader
            thread={thread}
            state={state}
            statusLabel={status?.label}
            searching={searching}
            onSearch={() => setSearching(true)}
            browseTurns={browseTurns}
          />
        ) : (
          <>
            {/* The right padding keeps the title and menu clear of the usage chip in the corner while this column is too narrow
              to have room for it beside the reading column: always at Wide and Full width, and below 64rem at Comfortable (760 px). */}
            <header
              ref={headerRef}
              className={`kb-hide-short flex items-center gap-1 pt-[env(safe-area-inset-top)] pl-2 ${headerEndPad(chatWidth)}`}
            >
              <button
                type="button"
                aria-label="Back to threads"
                onClick={() => nav('/threads')}
                className="grid size-11 place-items-center rounded-pill md:hidden"
              >
                <IconBack />
              </button>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 py-2.5 md:pl-2">
                <ThreadIcon id={thread.id} icon={thread.icon} color={thread.color} size={40} />
                <h1
                  data-look-title
                  className="m-0 min-w-[12ch] max-w-max flex-1 truncate font-display text-xl font-semibold leading-tight"
                >
                  {thread.name}
                </h1>
                {/* Size the pill alongside the title. If even an ellipsis cannot fit, wrap before the pill. */}
                <div aria-live="polite" className="contents">
                  {session ? (
                    // the thread's own session says what it is doing; it wins over the agent's own status line
                    <>
                      <SessionPill words={session} cardHref={firstCard ? `/card/${firstCard.id}` : undefined} />
                      <span
                        data-testid="header-session-short"
                        className="min-w-0 max-w-max flex-1 truncate text-xs text-text-2"
                      >
                        {session.short}
                      </span>
                    </>
                  ) : (
                    <>
                      <StatusWord state={state} pill />
                      {status?.label ? <HeaderStatusLabel label={status.label} /> : null}
                    </>
                  )}
                </div>
                <NeedsYouChip threadId={threadId} />
                <ChatWidthButton />
              </div>
              {browseTurns}
              <PaneToolbar threadId={threadId} cramped={cramped} />
              <ThreadSettings thread={thread} paneRows={cramped && panesWide} />
            </header>
          </>
        )}
        <div className="kb-hide-banner kb-hide-short-landscape">
          <ThreadViewSwitch threadId={threadId} />
        </div>
        <div className="kb-hide-banner kb-hide-short-landscape">
          <Banners />
        </div>
        {thread.id === SETUP_THREAD_ID ? <FirstRunCard /> : null}
        {/* Gives way to the composer with the keyboard up on a short screen, like the banners above (app.css). */}
        {thread.archived ? (
          <div className="kb-hide-banner kb-hide-short-landscape">
            <ArchivedBanner thread={thread} />
          </div>
        ) : null}
        {isInbox ? (
          <>
            {/* Event cards on top (capped so the conversation always has room), the conversation below like any thread. */}
            <ScrollRegion
              label="Inbox"
              className="max-h-[45%] min-h-0 shrink-0 overflow-y-auto border-b border-line [&_[data-inbox-ask]]:hidden"
            >
              <Suspense fallback={null}>
                <InboxScreen />
              </Suspense>
            </ScrollRegion>
            <Timeline
              threadId={threadId}
              onOpenItem={setItem}
              scrollRef={scrollRef}
              turnsHost={turnsHost}
              visit={visit}
              footer={<WorkingLine threadId={threadId} />}
            />
          </>
        ) : raw ? (
          <RawThread threadId={threadId} />
        ) : (
          <Timeline
            threadId={threadId}
            highlightCard={highlightCard}
            onOpenItem={setItem}
            scrollRef={scrollRef}
            turnsHost={turnsHost}
            visit={visit}
            footer={<WorkingLine threadId={threadId} />}
          />
        )}
        <WaitingLine threadId={threadId} />
        <StoppedStrip threadId={threadId} />
        <WorkingRow threadId={threadId} />
        <TimelineScrollProvider value={scrollRef}>
          <Composer threadId={threadId} placeholder={isInbox ? 'Ask about your inbox' : `Message ${agent}`} />
        </TimelineScrollProvider>
        {isInbox ? null : <UndoStrip floating />}
        <ItemSheet item={item} onClose={() => setItem(null)} />
      </div>
      {phone && searching && (
        <ThreadSearchPanel threadId={threadId} threadName={thread.name} onClose={() => setSearching(false)} />
      )}
    </DropZone>
  )
  return chat
}
