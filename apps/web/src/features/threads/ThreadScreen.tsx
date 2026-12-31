import { type InboxItemT, MsgId, NAME_QUESTION, ownValue, projectOf, STOP_HERE } from '@talos-app/protocol'
import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { headerEndPad, useChatWidth } from '../../lib/chatWidth.ts'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { useMacName } from '../../lib/macInfo.ts'
import { watchNativeViewing } from '../../lib/nativePush.ts'
import { useOpenCount } from '../../lib/threadOpens.ts'
import { useThreadStatus } from '../../lib/threadStatus.ts'
import { cn } from '../../ui/cn.ts'
import { IconBack } from '../../ui/icons.tsx'
import { Link } from '../../ui/link.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { BugCornerButton } from '../bugreport/BugButton.tsx'
import { useAwaitingOwner, useNeedsYouCards } from '../cards/useAwaitingOwner.ts'
import { Composer } from '../composer/Composer.tsx'
import { DropZone } from '../composer/DropZone.tsx'
import { FilesSheet } from '../files/FilesSheet.tsx'
import { UndoStrip } from '../inbox/undo.tsx'
import { PANES_QUERY, PaneToolbar, useAvailablePanes } from '../panes/Panes.tsx'
import { PhoneHeader } from '../phone/PhoneHeader.tsx'
import { usePhonePanel } from '../phone/phoneStore.ts'
import { ContextView, InboxScreen } from '../registry.ts'
import { ThreadSearchPanel } from '../search/ThreadSearchPanel.tsx'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { MainTop } from '../start/MainTop.tsx'
import { AgentMark } from '../thread-sessions/AgentMark.tsx'
import { JobLine } from '../thread-sessions/JobLine.tsx'
import { SESSION_TONE, SessionDetails, SessionPill, useSessionDetails } from '../thread-sessions/SessionStatus.tsx'
import { SignInAgainLine } from '../thread-sessions/SignInAgainLine.tsx'
import { useThreadAgent } from '../thread-sessions/threadAgent.ts'
import { UsageLimitLine } from '../thread-sessions/UsageLimitLine.tsx'
import { rowShowsSession, useSessionWords } from '../thread-sessions/useSessionWords.ts'
import { NotStartedLine, StuckLine, WaitingLine } from '../thread-sessions/WaitingLine.tsx'
import { ArchivedBanner } from './ArchivedBanner.tsx'
import { Banners } from './Banners.tsx'
import { ChatWidthButton } from './ChatWidthButton.tsx'
import { HeaderStatusLabel } from './HeaderStatusLabel.tsx'
import { HEADER_WORD, headerOpener, nameCh, TIGHT_CHIP_ROOM_PX, useHeaderFold } from './headerFold.ts'
import { ItemSheet } from './ItemSheet.tsx'
import { noteOpen } from './liveReply.ts'
import { NeedsYouChip } from './NeedsYouChip.tsx'
import { SearchTurns, useThreadSearch } from './phoneThreadSearch.tsx'
import { SideChatKeep } from './SideChatKeep.tsx'
import { StatusWord, saysNothingNew, useStatusMark } from './StatusPill.tsx'
import { StoppedStrip } from './StoppedStrip.tsx'
import { ThreadFooter } from './ThreadFooter.tsx'
import { ThreadName } from './ThreadName.tsx'
import { ThreadSettings } from './ThreadSettings.tsx'
import { Timeline } from './Timeline.tsx'
import { TimelineScrollProvider } from './timelineScroll.tsx'
import { useMissingThread } from './useMissingThread.ts'
import { useThreadFindBar } from './useThreadFindBar.ts'
import { useAgentName } from './useThreads.ts'
import { useThreadState, WorkingRow } from './WorkingRow.tsx'

/** The chat's title while the agent has no name yet. */
const UNNAMED = 'Your agent'

export function ThreadScreen({ highlightCard }: { highlightCard?: string }) {
  const { thread: threadId = '' } = useParams()
  const [params] = useSearchParams()
  const m = params.get('m')
  if (m && MsgId.safeParse(m).success) {
    return <ContextView key={`${threadId}:${m}`} threadId={threadId} messageId={m} />
  }
  return <ThreadView key={threadId} threadId={threadId} highlightCard={highlightCard} />
}

function NoThreadYet({ cutOff }: { cutOff: boolean }) {
  return (
    <div className="relative flex-1">
      <Banners />
      <p role="status" className="p-6 text-text-2">
        {cutOff ? (
          <>
            Talos is not connected. This thread opens when the connection is back. <Link to="/threads">Threads</Link>
          </>
        ) : (
          'Loading…'
        )}
      </p>
      <BugCornerButton />
    </div>
  )
}

export function ThreadView({ threadId, highlightCard }: { threadId: string; highlightCard?: string | undefined }) {
  const nav = useNavigate()
  const agent = useAgentName()
  const macName = useMacName() // iPhone app with two or more Macs: the message box names the Mac, as the header does
  const other = useThreadAgent(threadId) // who answers, when it is not Claude
  const chatWidth = useChatWidth()
  const threads = useTalos((s) => s.threads)
  const thread = threads.find((t) => t.id === threadId)
  const missing = useMissingThread(thread !== undefined)
  const dropsUnder = useRef<string | undefined>(undefined)
  const status = useThreadStatus(threadId)
  // CC-C3: the live mod knows better than the status frame when Claude is mid-turn, but only for this thread (D15).
  const state = useThreadState(threadId)
  // the thread's own session (Option C), when it has one: its words win over the agent's status line in the header
  const sessionWords = useSessionWords(threadId)
  // only when it has something to say: a plain idle session keeps the agent's own status (on a call, queued...)
  const session = rowShowsSession(sessionWords) ? sessionWords : null
  // Every sheet the wide header opens is held here, not in the button that opens it: the header takes its buttons away as the
  // status, the cards, the text size or its width change, and an open sheet must not close with them.
  const details = useSessionDetails(sessionWords)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const firstCard = useAwaitingOwner(threadId).find((c) => c.kind === 'permission')
  // nothing in the conversation yet, not even a card: the Inbox gives its list the room
  const chatEmpty = useTalos(
    (s) => (ownValue(s.messages, threadId)?.length ?? 0) === 0 && !s.cards.some((c) => c.thread_id === threadId),
  )
  // the setup interview asks for the agent's name: the last message of this chat is that question
  const naming = useTalos((s) => {
    const last = ownValue(s.messages, threadId)?.at(-1)
    return last?.author === 'agent' && last.choices?.at(-1) === STOP_HERE && !!last.text?.endsWith(NAME_QUESTION)
  })
  const unnamed = naming && agent === 'Talos' // the name it comes with
  const [item, setItem] = useState<InboxItemT | null>(null)
  // the phone's thread search, laid over the thread (which stays mounted, so closing keeps the scroll place)
  const location = useLocation()
  const visit = useOpenCount(location.pathname)
  const { searching, openSearch, closeSearch } = useThreadSearch()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const phone = useMediaQuery(PHONE_QUERY)
  const covered = phone && searching
  const client = useTalosClient()
  const viewing = thread && !covered ? threadId : null
  useEffect(() => watchNativeViewing(viewing, client), [viewing, client])
  const findBar = useThreadFindBar({ threadId, onScreen: thread !== undefined, phone, searching, closeSearch })
  const panesWide = useMediaQuery(PANES_QUERY)
  // a header too narrow to name its actions (the panes or the session panel took the room) keeps only the thread menu, which
  // then lists them (owner, 2026-11-15): measured on the header itself, since panes narrow it without the window changing
  const [headerEl, headerRef] = useState<HTMLElement | null>(null)
  const [turnsHost, setTurnsHost] = useState<HTMLDivElement | null>(null)
  // how to open the turn list, once there is one: the menus list it where the header has no room for its button
  const [browse, setBrowse] = useState<(() => void) | null>(null)
  const onTurnsOpener = useCallback((open: (() => void) | null) => setBrowse(() => open), [])
  const paneCount = useAvailablePanes().length
  // the Inbox shows its cards above the conversation, so its header has no count (NeedsYouChip)
  const hasCount = useNeedsYouCards(threadId).length > 0 && threadId !== 'inbox'
  const statusWord = useStatusMark(state).word
  const fold = useHeaderFold(headerEl, session ? session.tone : statusWord, {
    panes: panesWide ? paneCount : null,
    hasCount,
    hasSession: session !== null,
    hasLabel: !session && Boolean(status?.label),
  })
  const tight = fold >= 4
  // the line in the chat says that the agent works (the owner, 2026-12-23)
  const quiet = saysNothingNew(session, state, statusWord)
  // the count then stands for the status
  const counted = tight && hasCount
  // the status is only read out
  const bare = counted || quiet
  // the phone menu and session panel follow the thread on screen, whichever route (/t/:id, /card/:id) put it there
  const setPhoneThread = usePhonePanel((s) => s.setThread)
  useEffect(() => {
    setPhoneThread(threadId)
    return () => setPhoneThread(null)
  }, [threadId, setPhoneThread])

  useEffect(() => noteOpen(threadId), [threadId]) // its reply is sent more often while it is written

  // a side chat that dropped while it was open: back to the thread it sat under, with nothing said
  if (thread?.drops && thread.parent_id) dropsUnder.current = thread.parent_id
  if (missing === 'gone') return <Navigate to={dropsUnder.current ? `/t/${dropsUnder.current}` : '/threads'} replace />
  if (!thread) return <NoThreadYet cutOff={missing === 'cut-off'} />
  const isInbox = thread.id === 'inbox'
  const find = findBar.request()
  const browseTurns = <div ref={setTurnsHost} className="contents" />
  const turnList = <SearchTurns setHost={setTurnsHost} />

  return (
    <DropZone threadId={threadId} className="relative flex h-full min-h-0 flex-col" data-testid="thread-screen">
      {/* everything under the search panel in ONE container: while the panel is open it is inert and hidden from a screen reader, whatever mounts in it later (a stopped strip, a banner) */}
      <div data-testid="thread-under-search" className="contents" inert={covered} aria-hidden={covered || undefined}>
        {phone ? (
          <>
            <div className={findBar.open ? 'hidden' : 'contents'}>
              <PhoneHeader
                thread={unnamed ? { ...thread, name: UNNAMED } : thread}
                state={state}
                statusLabel={status?.label}
                searching={searching || findBar.open}
                onSearch={() => openSearch()}
              />
            </div>
            <div ref={findBar.setHost} className="contents" />
          </>
        ) : (
          <>
            {/* The right padding keeps the title and menu clear of the usage chip in the corner while this column is too narrow
              to have room for it beside the reading column: always at Wide and Full width, and below 64rem at Comfortable (760 px). */}
            <header
              ref={headerRef}
              data-fold={fold}
              className={cn(
                'kb-hide-short flex items-center pt-[env(safe-area-inset-top)]',
                tight ? 'pl-1' : `gap-1 pl-2 ${headerEndPad(chatWidth)}`,
                // under the chip, over the whole width: a narrow column at a large text size has no room beside it
                fold === 5 && 'flex-wrap gap-x-1.5 pt-[calc(0.5rem+40px+env(safe-area-inset-top))] pr-1 pl-2',
              )}
              // the chip in the corner hardly grows with the text: at the tightest its room does not either
              style={fold === 4 ? { paddingRight: TIGHT_CHIP_ROOM_PX } : undefined}
            >
              <button
                type="button"
                aria-label="Back to threads"
                onClick={() => nav('/threads')}
                className="grid size-11 place-items-center rounded-pill md:hidden"
              >
                <IconBack />
              </button>
              <div
                className={cn(
                  'flex min-w-0 flex-1 items-center py-2.5',
                  counted ? 'gap-x-0' : tight ? 'gap-x-1.5' : 'gap-x-3 md:pl-2',
                  // the count's tap area must not reach into the row above or below
                  fold === 5 && 'contents [&>button]:my-0',
                )}
              >
                {fold > 2 ? null : <ThreadIcon id={thread.id} icon={thread.icon} color={thread.color} size={40} />}
                <div
                  className={cn(
                    'max-w-max flex-1 font-display text-xl',
                    nameCh(fold, hasCount) === 10 ? 'min-w-[10ch]' : 'min-w-[6ch]',
                    fold === 5 && 'min-w-[min(6ch,100%)] max-w-none',
                  )}
                >
                  <h1 data-look-title className="m-0 truncate font-display text-xl font-semibold leading-tight">
                    {unnamed ? UNNAMED : <ThreadName thread={thread} />}
                  </h1>
                  <AgentMark thread={thread} className="font-sans" />
                </div>
                {/* Size the pill alongside the title: one row (headerFold.ts makes the room). */}
                <div aria-live="polite" className="contents">
                  {session ? (
                    // the thread's own session says what it is doing; it wins over the agent's own status line
                    <>
                      {bare ? (
                        <span {...HEADER_WORD} aria-hidden="true" className="sr-only text-xs">
                          {SESSION_TONE[session.tone].word}
                        </span>
                      ) : (
                        <SessionPill
                          words={session}
                          open={details.open}
                          onOpen={() => details.setOpen(true)}
                          markOnly={tight}
                        />
                      )}
                      <span
                        data-testid="header-session-short"
                        className={tight || quiet ? 'sr-only' : 'min-w-0 max-w-max flex-1 truncate text-xs text-text-2'}
                      >
                        {session.short}
                      </span>
                    </>
                  ) : (
                    <>
                      <StatusWord
                        state={state}
                        pill
                        markOnly={tight}
                        label={status?.label}
                        className={bare ? 'sr-only' : undefined}
                      />
                      {status?.label && !tight && !(quiet && state === 'working') ? (
                        <HeaderStatusLabel label={status.label} />
                      ) : null}
                    </>
                  )}
                </div>
                <NeedsYouChip threadId={threadId} />
              </div>
              {fold < 2 ? browseTurns : null}
              {fold === 0 ? <ChatWidthButton /> : null}
              {fold < 3 ? (
                <PaneToolbar threadId={threadId} cramped={fold > 0} onLibrary={() => setLibraryOpen(true)} />
              ) : null}
              <SideChatKeep thread={thread} />
              <ThreadSettings
                thread={thread}
                paneRows={fold > 0 && panesWide}
                widthRow={fold > 0}
                onLibrary={fold > 2 && !panesWide ? () => setLibraryOpen(true) : null}
                onSession={session && bare ? () => details.setOpen(true) : null}
                onBrowseTurns={fold > 1 ? browse : null}
              />
            </header>
            <FilesSheet
              open={libraryOpen}
              onOpenChange={setLibraryOpen}
              fallbackFocus={() => headerOpener(headerEl, 'library')}
            />
            <SessionDetails
              words={sessionWords}
              cardHref={firstCard ? `/card/${firstCard.id}` : undefined}
              side="right"
              open={details.open}
              onOpenChange={details.setOpen}
              fallbackFocus={() => headerOpener(headerEl, 'session')}
            />
          </>
        )}
        <div className="kb-hide-banner kb-hide-short-landscape">
          <Banners />
        </div>
        <MainTop threadId={thread.id} />
        {/* Gives way to the composer with the keyboard up on a short screen, like the banners above (app.css). */}
        {thread.archived ? (
          <div className="kb-hide-banner kb-hide-short-landscape">
            <ArchivedBanner thread={thread} />
          </div>
        ) : null}
        {isInbox ? (
          <>
            {/* Event cards on top, the conversation below like any thread. The list is capped so the conversation has room;
                while there is no conversation it fills the screen down to the message box (#2380). */}
            <ScrollRegion
              label="Inbox"
              className={`min-h-0 overflow-y-auto [&_[data-inbox-ask]]:hidden ${chatEmpty ? 'flex-1' : 'max-h-[45%] shrink-0 border-b border-line'}`}
            >
              <Suspense fallback={null}>
                <InboxScreen />
              </Suspense>
            </ScrollRegion>
            <Timeline
              threadId={threadId}
              covered={covered}
              highlightCard={highlightCard}
              bare={chatEmpty}
              onOpenItem={setItem}
              scrollRef={scrollRef}
              turnsHost={phone && !searching ? null : turnsHost}
              onTurnPicked={covered ? closeSearch : undefined}
              visit={visit}
              onTurnsOpener={onTurnsOpener}
              find={find}
              footer={<ThreadFooter threadId={threadId} />}
            />
          </>
        ) : (
          <Timeline
            threadId={threadId}
            covered={covered}
            highlightCard={highlightCard}
            onOpenItem={setItem}
            scrollRef={scrollRef}
            turnsHost={phone && !searching ? null : turnsHost}
            onTurnPicked={covered ? closeSearch : undefined}
            visit={visit}
            onTurnsOpener={onTurnsOpener}
            find={find}
            footer={<ThreadFooter threadId={threadId} />}
          />
        )}
        {/* over the end of the messages, above everything that sits on the message box (Stop, its own Undo) */}
        <div className="relative h-0 shrink-0">
          <UndoStrip />
        </div>
        {(!other || other.limits) && <UsageLimitLine threadId={threadId} />}
        <StuckLine threadId={threadId} name={thread?.name ?? 'This thread'} />
        <NotStartedLine threadId={threadId} name={thread?.name ?? 'This thread'} />
        <WaitingLine threadId={threadId} />
        <JobLine threadId={threadId} />
        <SignInAgainLine threadId={threadId} />
        <StoppedStrip threadId={threadId} />
        <WorkingRow threadId={threadId} />
        <TimelineScrollProvider value={scrollRef}>
          <Composer
            threadId={threadId}
            replyFocus={!highlightCard && location.search === '?reply=1' ? location.key : undefined}
            placeholder={
              isInbox
                ? 'Ask about your inbox'
                : naming
                  ? 'Or type a name'
                  : `Message ${projectOf(thread) ? thread.name : (other?.name ?? macName ?? agent)}`
            }
          />
        </TimelineScrollProvider>
        <ItemSheet item={item} onClose={() => setItem(null)} />
      </div>
      {covered && (
        <ThreadSearchPanel threadId={threadId} onClose={closeSearch} onFind={findBar.findHit} tools={turnList} />
      )}
    </DropZone>
  )
}
