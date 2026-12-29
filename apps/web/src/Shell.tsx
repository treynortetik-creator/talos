// The app shell: sidebar + center + optional detail panel on tablet/desktop, content + bottom bar on phones.

import { projectOf } from '@talos-app/protocol'
import {
  type CSSProperties,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Outlet, useLocation, useMatch, useNavigate } from 'react-router'
import { BugReporter } from './features/bugreport/BugReporter.tsx'
import { openBugReport } from './features/bugreport/store.ts'
import { CardCodeSheet } from './features/cards/CardCodeSheet.tsx'
import { useAnnounceNeedsYou } from './features/cards/useAnnounceNeedsYou.ts'
import { useAwaitingOwner } from './features/cards/useAwaitingOwner.ts'
import { DriveOffNotice } from './features/drive/DriveOffNotice.tsx'
import { NotConnectedYet, useNeverConnected } from './features/health/NotConnectedYet.tsx'
import { BootScreen } from './features/launch/BootScreen.tsx'
import { FirstScreenDrawn, useLaunchCover } from './features/launch/useLaunchCover.ts'
import { IdleAmphora } from './features/look/idle/IdleAmphora.tsx'
import { LookTransition } from './features/look/LookTransition.tsx'
import { noteViewedThread } from './features/native/capture.ts'
import { NewMacAsk } from './features/new-mac/NewMacAsk.tsx'
import { type ActionCtx, DIALOG_GUARDED, dialogHoldsWork, dialogOpen, runAction } from './features/palette/actions.ts'
import { paletteAllowed, togglePaletteHere } from './features/palette/allowed.ts'
import { PaletteHost } from './features/palette/PaletteHost.tsx'
import { usePalette } from './features/palette/store.ts'
import { PaneColumn, TerminalOver } from './features/panes/Panes.tsx'
import { useTerminalOver } from './features/panes/panesStore.ts'
import { PHONE_QUERY, PhoneChrome } from './features/phone/PhoneChrome.tsx'
import { usePhonePanel } from './features/phone/phoneStore.ts'
import { UpdateReady } from './features/pwa/UpdateReady.tsx'
import { toggleSessionDock, useSessionDockOpen } from './features/session/dockPref.ts'
import { SessionDock } from './features/session/SessionDock.tsx'
import { SessionTrigger, useAgentPanel } from './features/session/SessionTrigger.tsx'
import { useMediaQuery } from './features/settings/useMedia.ts'
import { BellArrival } from './features/start/BellArrival.tsx'
import { DetailPanelContext } from './features/threads/DetailPanel.tsx'
import { BottomBar, Sidebar, useNeedsYouCount } from './features/threads/Nav.tsx'
import { NEW_PROJECT_PATH, NEW_THREAD_PATH } from './features/threads/newThread.ts'
import { toggleSidebar, useSidebarCollapsed } from './features/threads/sidebarPref.ts'
import { ThreadBanner } from './features/threads/ThreadBanner.tsx'
import { useAgentName, useVisibleThreads } from './features/threads/useThreads.ts'
import { useApprovalOpen } from './lib/approvalOpen.ts'
import { useTalos } from './lib/client.ts'
import { useKeyboardLayout } from './lib/keyboardViewport.ts'
import type { KeyEntry } from './lib/keymap.ts'
import { detectShell } from './lib/native/detect.ts'
import { watchModalView } from './lib/native/modalView.ts'
import { watchNativeViewing } from './lib/nativePush.ts'
import { setPrivateDetailsHidden, usePrivateDetailsHidden } from './lib/privateDetails.ts'
import { useGlobalKeys } from './lib/useKeyboard.ts'
import { cn } from './ui/cn.ts'
import { IconClose } from './ui/icons.tsx'
import { Sheet, SheetClose, SheetContent, SheetTitle } from './ui/index.ts'
import { PotteryFrieze } from './ui/Meander.tsx'
import { ToastProvider, ToastViewport } from './ui/toast.tsx'

export function Shell() {
  const nav = useNavigate()
  const loc = useLocation()
  const threads = useVisibleThreads()
  const needs = useNeedsYouCount()
  const agent = useAgentName()
  const desktop = useMediaQuery('(min-width: 1024px)')
  const phone = useMediaQuery(PHONE_QUERY)
  // the thread on screen (ThreadView publishes it): the Session chip and panel follow it, on /t/:id and /card/:id alike
  const sessionThread = usePhonePanel((s) => s.thread)
  const sessionSupported = useAgentPanel(sessionThread ?? undefined)
  const dockOpen = useSessionDockOpen()
  const terminalOver = useTerminalOver() !== null && !desktop
  const approving = useApprovalOpen() // the approval sheet owns the screen: no toast viewport over it
  const folded = useSidebarCollapsed()
  const hidden = usePrivateDetailsHidden()
  useLayoutEffect(() => {
    // Menus, sheets and notifications also render outside the app root.
    const root = document.documentElement
    root.toggleAttribute('data-hide-private', hidden)
    return () => root.removeAttribute('data-hide-private')
  }, [hidden])
  const onThread = useMatch('/t/:thread')
  const onCard = useMatch('/card/:id')
  const onTerminal = useMatch('/terminal') !== null
  const onMemory = useMatch('/memory') !== null
  const inThread = onThread !== null || onCard !== null
  // Home, the thread list and a thread show the agent's chats: with the Mac never connected they are empty, so say why instead.
  // Settings and Help stay reachable.
  const neverConnected = useNeverConnected()
  const onNew = loc.pathname === NEW_THREAD_PATH
  // a project's screens hold one form each: no bar under them
  const settingsOf = useMatch('/t/:thread/overview')?.params.thread
  const onProject =
    useTalos(
      (s) =>
        settingsOf !== undefined &&
        !loc.search.includes('all=1') &&
        !!projectOf(s.threads.find((t) => t.id === settingsOf)),
    ) || /^\/(new|t\/[^/]+)\/project$/.test(loc.pathname)
  const showsAgent =
    loc.pathname === '/' ||
    loc.pathname === '/threads' ||
    onNew ||
    loc.pathname === NEW_PROJECT_PATH ||
    loc.pathname.startsWith('/t/')
  const launch = useLaunchCover(loc.pathname, !neverConnected)
  const [detail, setDetail] = useState<{ node: ReactNode; title?: string } | null>(null)

  const api = useMemo(
    () => ({
      open: (node: ReactNode, title?: string) => setDetail({ node, ...(title ? { title } : {}) }),
      close: () => setDetail(null),
    }),
    [],
  )

  useEffect(() => {
    document.title = needs > 0 ? `(${needs}) ${agent}` : agent
  }, [needs, agent])
  // the thread on screen: /t/:thread, or the thread of the card on /card/:id (CardScreen shows that thread's view, as
  // ThreadBanner already reads it), so the iPhone shell holds that thread's replies and Ctrl/Cmd+F searches it
  const cardThread = useTalos((s) =>
    onCard ? (s.cards.find((c) => c.id === onCard.params.id)?.thread_id ?? null) : null,
  )
  const viewing = onThread?.params.thread ?? cardThread
  useEffect(() => watchNativeViewing(viewing), [viewing])
  // the Mac app's companion keeps off an open sheet (a no-op in a browser)
  useEffect(() => watchModalView(), [])
  useAnnounceNeedsYou(viewing)
  useEffect(() => noteViewedThread(viewing), [viewing])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the panel closes on navigation
  useEffect(() => setDetail(null), [loc.pathname])

  // The sheet's own Escape handler removes it before this window listener runs, so look at the key in the capture phase,
  // which runs first, and remember whether a dialog was open when it went down.
  const dialogWasOpenAtKeydown = useRef(false)
  useEffect(() => {
    const seen = () => {
      dialogWasOpenAtKeydown.current = Boolean(
        document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]'),
      )
    }
    window.addEventListener('keydown', seen, true)
    return () => window.removeEventListener('keydown', seen, true)
  }, [])

  const awaiting = useAwaitingOwner()
  const macApp = useMemo(() => detectShell() === 'desktop', [])
  const hasSession = Boolean(sessionThread && sessionSupported)
  const ctx: ActionCtx = useMemo(
    () => ({
      nav,
      threads,
      currentThreadId: viewing,
      topCardId: awaiting[0]?.id ?? null,
      // only with a fine pointer (allowed.ts); refused, the chord goes back to the browser
      togglePalette: (mode) => togglePaletteHere(mode),
      openBugReport: () => void openBugReport(),
      // The docked panel on a desktop, the drawer on a phone; with no Session on screen the chord is left to the browser.
      toggleSession: () => {
        if (!hasSession) return false
        if (desktop) toggleSessionDock()
        else {
          const { open, set } = usePhonePanel.getState()
          set(open === 'session' ? null : 'session')
        }
        return true
      },
      // The sidebar only exists from 768 px up; on a phone the chord does nothing.
      // A sheet or dialog that is open owns the keyboard: folding would unmount the editor inside it and lose the text.
      toggleSidebar: () => {
        if (!window.matchMedia?.('(min-width: 768px)').matches) return
        if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]'))
          return
        toggleSidebar()
      },
      // Escape belongs to an open sheet or dialog first: it closes that, not the panel behind it (a Heartbeat test sheet over
      // a job's detail would otherwise take the detail away with it).
      closeDetail: () => {
        if (dialogWasOpenAtKeydown.current) return
        setDetail(null)
      },
    }),
    [nav, threads, viewing, awaiting, desktop, hasSession],
  )
  // The boxes this opens stay out of an open dialog and the approval sheet (a New thread editor must not be wiped by Cmd+K).
  const handlers = useMemo(
    () => ({
      onAction: (entry: KeyEntry) => {
        if (DIALOG_GUARDED.has(entry.id) && dialogOpen(approving)) return true
        // The drawing editor over a picture holds navigation back until it is closed. The other boxes keep nothing the owner typed.
        // `topCard` is a `ui` entry that navigates too (to the top card).
        const navigates =
          entry.act.kind === 'thread' ||
          entry.act.kind === 'threadStep' ||
          entry.act.kind === 'nav' ||
          (entry.act.kind === 'ui' && entry.act.name === 'topCard')
        if (navigates && dialogHoldsWork()) return true
        return runAction(entry.act, ctx)
      },
    }),
    [ctx, approving],
  )
  // Losing the fine pointer (a mouse unplugged) takes an open palette away; a narrow window alone does not.
  const finePointer = useMediaQuery('(any-pointer: fine)')
  // biome-ignore lint/correctness/useExhaustiveDependencies: finePointer is the trigger; paletteAllowed reads the live query
  useEffect(() => {
    if (!paletteAllowed()) usePalette.getState().close()
  }, [finePointer])
  useGlobalKeys(handlers, { macApp })
  useKeyboardLayout()
  const close = useCallback(() => setDetail(null), [])

  return (
    <ToastProvider swipeDirection="up" label="New replies">
      <DetailPanelContext.Provider value={api}>
        {launch.covered && <BootScreen />}
        <div
          inert={launch.waiting}
          className="app-root relative flex h-dvh overflow-clip bg-bg text-text"
          style={{ '--sidebar-w': folded ? '4.25rem' : '15rem' } as CSSProperties}
        >
          <Sidebar />
          <PhoneChrome />
          <BellArrival />
          <div className="@container relative flex min-w-0 flex-1 flex-col">
            {hidden && (
              <div className="safe-top flex shrink-0 items-center justify-center gap-3 border-b border-line bg-surface px-3 text-xs text-text-2">
                <span role="status">Private details are hidden</span>
                <button
                  type="button"
                  className="min-h-8 font-medium text-accent-text underline pointer-coarse:min-h-11"
                  onClick={() => setPrivateDetailsHidden(false)}
                >
                  Show
                </button>
              </div>
            )}
            {/* the usage chip sits in this column's top-right corner: the window's corner while the panel is closed. It steps aside
                while a details panel is open (the dock is not drawn then, so the chip would toggle something nobody can see). */}
            {sessionThread && !phone && !detail && (
              <div className="relative">
                <SessionTrigger threadId={sessionThread} />
              </div>
            )}
            <main
              className={cn(
                'mx-auto min-h-0 w-full flex-1 overscroll-contain',
                // the terminal and Memory (a list beside a note, the graph) want the whole width; every other screen reads best in a column
                onTerminal || onMemory
                  ? 'max-w-none'
                  : inThread
                    ? 'max-w-[var(--chat-w,760px)]'
                    : 'max-w-[760px] lg:max-w-[760px]',
                'overflow-y-auto',
              )}
              id="main"
              inert={terminalOver}
            >
              <Suspense
                fallback={
                  <div role="status" className="flex flex-col items-center gap-3 p-6 text-text-2">
                    <PotteryFrieze />
                    Loading…
                  </div>
                }
              >
                {neverConnected && showsAgent ? <NotConnectedYet /> : <Outlet />}
                <FirstScreenDrawn onDrawn={launch.onDrawn} />
              </Suspense>
            </main>
            {/* a new thread has no bar either, so the message box stays put when its first message makes it a thread */}
            {/* Memory has the menu button at its top, as a thread has */}
            {!inThread && !onMemory && !((onNew || onProject) && !neverConnected) && <BottomBar />}
            {sessionThread && !desktop && <TerminalOver threadId={sessionThread} />}
          </div>
          {/* the thread's stacked panes (Files, Terminal, Pages), beside the reading column on a desktop (features/panes) */}
          {sessionThread && desktop && !detail && <PaneColumn threadId={sessionThread} />}
          {/* the Session panel docks on the right of a thread on a desktop; it is not a modal, the chat stays usable */}
          {sessionThread && desktop && dockOpen && sessionSupported && !detail && (
            <SessionDock threadId={sessionThread} />
          )}
          {detail && desktop && (
            <aside
              aria-label={detail.title ?? 'Details'}
              className="hidden w-[420px] shrink-0 overflow-y-auto border-l border-line bg-surface p-4 lg:block"
            >
              <div className="mb-2 flex items-center justify-between">
                <h2 className="m-0 text-base font-medium">{detail.title ?? 'Details'}</h2>
                <button
                  type="button"
                  aria-label="Close details"
                  onClick={close}
                  className="grid size-11 place-items-center rounded-pill hover:bg-surface-2"
                >
                  <IconClose />
                </button>
              </div>
              {detail.node}
            </aside>
          )}
          <Sheet open={detail !== null && !desktop} onOpenChange={(o) => !o && close()}>
            <SheetContent aria-describedby={undefined}>
              <SheetTitle className="sr-only">{detail?.title ?? 'Details'}</SheetTitle>
              {detail?.node}
              <SheetClose className="mt-3 min-h-11 text-sm text-text-2 underline">Close</SheetClose>
            </SheetContent>
          </Sheet>
        </div>
        {/* Both effects draw copies of titles and lists outside the page. */}
        {!hidden && <LookTransition />}
        {!hidden && <IdleAmphora />}
        <ThreadBanner />
        <DriveOffNotice />
        <NewMacAsk />
        <UpdateReady />
        <BugReporter />
        <CardCodeSheet />
        <PaletteHost
          phone={phone}
          macApp={macApp}
          hasSession={hasSession}
          hasSidebar={!phone}
          viewing={viewing}
          ctx={ctx}
        />
        {approving ? null : <ToastViewport />}
      </DetailPanelContext.Provider>
    </ToastProvider>
  )
}
