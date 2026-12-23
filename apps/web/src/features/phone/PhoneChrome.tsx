// Phone chrome mounted once in the shell: the left menu (every thread, inbox, schedules, settings), the session
// drawer on the right, and the edge swipes that open them. Renders nothing at tablet width and up.

import { ownValue, type ThreadT } from '@talos-app/protocol'
import { lazy, type ReactNode, Suspense, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { opensHere } from '../../lib/threadOpens.ts'
import { useThreadStatus } from '../../lib/threadStatus.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { cn } from '../../ui/cn.ts'
import { GreekIcon } from '../../ui/GreekIcon.tsx'
import { IconBrowser, IconClose, IconMic } from '../../ui/icons.tsx'
import { keepEscapeInBox, Sheet, SheetClose, SheetContent, SheetTitle, sheetJustClosed } from '../../ui/index.ts'
import { NavLink } from '../../ui/link.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { TileGlyph } from '../../ui/TileGlyph.tsx'
import { Wordmark } from '../../ui/Wordmark.tsx'
import { BellMark } from '../bell/BellMark.tsx'
import { BellMenuButton } from '../bell/BellMenuButton.tsx'
import { BellPhonePanel } from '../bell/BellPhonePanel.tsx'
import { marksOf } from '../bell/lines.ts'
import { setBellOpen, useBellStore } from '../bell/store.ts'
import { useBell } from '../bell/useBell.ts'
import { useBrowserViewListed } from '../browser/listed.ts'
import { noteChat } from '../bugreport/fromChat.ts'
import { useSchedulesDot } from '../schedules/sync.ts'
import { type ParkedListSearch, useListSearchReturn } from '../search/listSearch.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { useTermViewListed } from '../terminal/openTerminal.ts'
import { MarkAllRead, useMarkAllReadShown } from '../threads/MarkAllRead.tsx'
import { ThreadManageList } from '../threads/manage/ThreadManageList.tsx'
import { overviewPath, useLegacySettingsLink } from '../threads/overview/paths.ts'
import { QuietGroup } from '../threads/QuietGroup.tsx'
import { splitQuiet, useQuietThreadIds } from '../threads/quietThreads.ts'
import { StatusWord } from '../threads/StatusPill.tsx'
import { SUB_TOGGLE_PAD, SubThreadToggle } from '../threads/SubThreadToggle.tsx'
import { groupSubThreads, rolledUpUnread, type ThreadGroup, useOpenSubThreads } from '../threads/subThreads.ts'
import { ThreadFileDrop } from '../threads/ThreadFileDrop.tsx'
import { ThreadRowWithSettings } from '../threads/ThreadMoreButton.tsx'
import { ThreadRowMenu } from '../threads/ThreadRowMenu.tsx'
import { ThreadSearchResults, ThreadTools, useThreadSearch } from '../threads/ThreadSearch.tsx'
import { useAgentName, useVisibleThreads } from '../threads/useThreads.ts'
import { attachEdgeSwipe } from './edgeSwipe.ts'
import { type PhonePanel, usePhonePanel } from './phoneStore.ts'
import './phone.css'

const SessionSheet = lazy(async () => ({ default: (await import('../session/SessionSheet.tsx')).SessionSheet }))

const phoneOpener = (which: Exclude<PhonePanel, null>) =>
  document.querySelector<HTMLElement>(`[data-phone-opener="${which}"]`)

/** Focus goes back to whatever opened the panel; a swipe has no button, so the header's own button takes it. */
function returnFocus(which: Exclude<PhonePanel, null>) {
  return (e: Event) => {
    e.preventDefault()
    // Reopened during the exit animation: the new panel already owns focus, and pulling it back would dismiss it.
    if (usePhonePanel.getState().open) return
    phoneOpener(which)?.focus()
  }
}

/** A panel still sliding out is mounted but closed; its late dismiss events must not close whatever is open now. */
function closeFrom(which: Exclude<PhonePanel, null>, o: boolean) {
  const { open, set } = usePhonePanel.getState()
  if (o) set(which)
  else if (open === which) set(null)
}

/** Radix finishes a touch tap by checking "was that outside?" on the next click. Tapping a header button to reopen a panel that
 *  is still sliding out must not count: the button is the way in, never an outside tap. */
export function keepOnOpenerTap(e: Event) {
  if ((e.target as Element | null)?.closest?.('[data-phone-opener]')) e.preventDefault()
}

export { PHONE_QUERY }

export function PhoneChrome() {
  const phone = useMediaQuery(PHONE_QUERY)
  const { pathname } = useLocation()
  const threadId = usePhonePanel((s) => s.thread) ?? undefined
  const open = usePhonePanel((s) => s.open)
  const set = usePhonePanel((s) => s.set)
  const [sessionSeen, setSessionSeen] = useState(false)
  const nav = useNavigate()
  const thread = useTalosThread(threadId)
  // Links made before the Overview page (/t/<id>?settings=1) land on its Settings tab.
  useLegacySettingsLink(thread?.id, phone && !!thread)
  // A ref-shaped getter: focus goes back to the header button, unless a panel is open again by then (see returnFocus).
  const sessionOpener = useRef({
    get current(): HTMLElement | null {
      return usePhonePanel.getState().open ? null : phoneOpener('session')
    },
  }).current as React.RefObject<HTMLElement | null>

  useEffect(() => {
    if (!phone) return
    return attachEdgeSwipe({
      // The driving screen is a full-screen layer of its own: nothing may open under it.
      enabled: () => !location.pathname.startsWith('/drive'),
      onOpen: (edge) => {
        if (edge === 'left') set('menu')
        else if (threadId) set('session')
      },
    })
  }, [phone, threadId, set])

  // Leaving the screen closes the panel; so does resizing up to a tablet.
  useEffect(() => noteChat(pathname), [pathname])
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname is the trigger
  useEffect(() => {
    const s = usePhonePanel.getState()
    if (s.open && s.path !== pathname) set(null)
    setBellOpen(null)
  }, [pathname, set])
  useEffect(() => {
    if (!phone) set(null)
    if (useBellStore.getState().open === (phone ? 'side' : 'phone')) setBellOpen(null)
  }, [phone, set])
  // Back from a search hit reopens the menu on its results (after the effect above, which closes a panel left open). The
  // number remounts a menu that is still sliding out.
  const [returned, setReturned] = useState<{ search: ParkedListSearch | null; n: number }>({ search: null, n: 0 })
  useListSearchReturn(phone, (search) => {
    setReturned((r) => ({ search, n: r.n + 1 }))
    set('menu')
  })
  useEffect(() => {
    if (open !== 'menu') setReturned((r) => (r.search === null ? r : { ...r, search: null }))
  }, [open])
  useEffect(() => {
    if (open === 'session') setSessionSeen(true)
  }, [open])

  if (!phone) return null
  return (
    <>
      <Sheet
        open={open === 'menu'}
        onOpenChange={(o) => {
          closeFrom('menu', o)
          // closing the menu on the results it came back with closes that search
          if (!o && returned.search) returned.search.run.ended = true
        }}
      >
        <SheetContent
          side="left"
          aria-describedby={undefined}
          data-testid="phone-menu"
          onCloseAutoFocus={returnFocus('menu')}
          onPointerDownOutside={keepOnOpenerTap}
          // Escape in the search box clears it or puts the thread list back; the menu itself stays
          onEscapeKeyDown={keepEscapeInBox}
          className="frieze drawer-anim border-chrome-line bg-chrome p-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] text-on-chrome"
        >
          <MenuBody
            key={returned.n}
            initialSearch={returned.search}
            onClose={() => set(null)}
            onEditThread={(t) => {
              set(null)
              nav(overviewPath(t.id))
            }}
          />
        </SheetContent>
      </Sheet>
      <BellPhonePanel returnTo={() => phoneOpener('menu')} />
      {sessionSeen && threadId && (
        <Suspense fallback={null}>
          <SessionSheet
            open={open === 'session'}
            onOpenChange={(o) => closeFrom('session', o)}
            threadId={threadId}
            drawer
            status={<SessionStatus threadId={threadId} />}
            returnFocus={sessionOpener}
          />
        </Suspense>
      )}
    </>
  )
}

function useTalosThread(id: string | undefined) {
  return useTalos((s) => s.threads.find((t) => t.id === id))
}

/** The status the slim header only hints at with a dot: word, label and what it is waiting on. */
function SessionStatus({ threadId }: { threadId: string }) {
  const status = useThreadStatus(threadId)
  // the panel's own model row already says Idle; the thread status earns a line when it says more than that
  if (!status || (status.state === 'idle' && !status.label)) return null
  return (
    <p className="m-0 mb-3 flex items-center gap-2 text-sm text-text-2" data-testid="session-status">
      <StatusWord state={status?.state} />
      {status?.label ? <span className="truncate">{status.label}</span> : null}
    </p>
  )
}

function MenuBody({
  initialSearch,
  onClose,
  onEditThread,
}: {
  /** The search to open on, after Back from one of its hits. */
  initialSearch: ParkedListSearch | null
  onClose: () => void
  onEditThread: (t: ThreadT) => void
}) {
  const termViewListed = useTermViewListed()
  const browserListed = useBrowserViewListed()
  const agent = useAgentName()
  const threads = useVisibleThreads()
  const unread = useTalos((s) => s.unread)
  const search = useThreadSearch(initialSearch)
  const [managing, setManaging] = useState(false)
  const inbox = useTalos((s) => s.threads.find((t) => t.id === 'inbox'))
  const openSubs = useOpenSubThreads()
  const quietIds = useQuietThreadIds()
  const current = /^\/t\/([^/]+)/.exec(useLocation().pathname)?.[1]
  const bell = useBell()
  const marks = marksOf(bell.lines)
  const waiting = bell.lines.length
  const driving = useFeature('driving/1')
  const schedulesDot = useSchedulesDot()
  const archived = useTalos((s) => s.threads.filter((t) => t.archived).length)
  const markAllShown = useMarkAllReadShown()
  const [markFailed, setMarkFailed] = useState(false)
  const link = ({ isActive }: { isActive: boolean }) =>
    cn(
      'flex min-h-11 items-center gap-3 rounded-button px-3 text-sm',
      isActive ? 'bg-chrome-active font-semibold text-on-chrome' : 'text-on-chrome-2 hover:bg-chrome-hover',
    )
  // `beside`: a bell mark sits before the circle and already holds them both to the right
  const count = (n: number, label: string, beside = false) => (
    <span
      className={cn(
        'min-w-5 rounded-pill bg-accent px-1.5 text-center font-mono text-xs leading-5 text-on-accent',
        !beside && 'ml-auto',
      )}
      role="img"
      aria-label={label}
    >
      {n}
    </span>
  )
  return (
    // the sheet scrolls as a whole: on a short landscape phone nothing collapses, the footer links simply sit below
    <div className="flex min-h-full flex-col">
      <div className="flex items-center justify-between px-4 pt-3 pb-2">
        {/* the title element stays an h2 (the drawer dialog takes its name from it); the wordmark sits inside */}
        <SheetTitle className="m-0 text-xl">
          <Wordmark name={agent} className={cn(agent !== 'Talos' && 'font-semibold tracking-wide')} />
        </SheetTitle>
        <SheetClose
          aria-label="Close menu"
          className="grid size-11 place-items-center rounded-pill hover:bg-chrome-hover"
        >
          <IconClose />
        </SheetClose>
      </div>
      <nav aria-label="Threads" className="flex flex-col gap-0.5 px-2">
        <ThreadTools
          bell={
            <BellMenuButton
              count={waiting}
              onOpen={() => {
                if (sheetJustClosed()) return false // a double tap on a sheet's button: its second tap lands here
                onClose()
                return true
              }}
            />
          }
          search={search}
          editing={managing}
          onEditing={setManaging}
        />
        {search.searching && <ThreadSearchResults query={search.query} onHit={search.park} onPick={onClose} />}
        {managing && !search.searching && <ThreadManageList tone="chrome" moveButtons onOpen={onClose} />}
        {!search.searching && (
          <>
            {!managing &&
              (() => {
                const groups = groupSubThreads(threads.filter((t) => t.id !== 'inbox'))
                let openParent: string | undefined
                // a closed parent carries its sub-threads' marks, as it does their unread
                const markOf = (t: ThreadT, sub: boolean) =>
                  (marks.get(t.id) ?? 0) +
                  (sub || t.id === openParent
                    ? 0
                    : (groups.find((g) => g.thread.id === t.id)?.subs ?? []).reduce(
                        (n, x) => n + (marks.get(x.id) ?? 0),
                        0,
                      ))
                const threadRow = (t: ThreadT, shown: number, sub: boolean, toggle?: ReactNode) => (
                  <ThreadRowWithSettings
                    key={t.id}
                    thread={t}
                    tone="chrome"
                    controls={toggle}
                    onOpenSettings={onEditThread}
                    wrap={(inner) => (
                      <ThreadFileDrop threadId={t.id} onOpen={onClose}>
                        <ThreadRowMenu thread={t}>{inner}</ThreadRowMenu>
                      </ThreadFileDrop>
                    )}
                  >
                    <NavLink
                      to={`/t/${t.id}`}
                      className={(st) =>
                        cn(link(st), sub ? 'pr-11' : toggle ? SUB_TOGGLE_PAD : 'pr-14', sub && 'ml-11')
                      }
                      onClick={(e) => {
                        opensHere(`/t/${t.id}`)(e)
                        onClose()
                      }}
                      draggable={false}
                    >
                      <ThreadIcon id={t.id} icon={t.icon} color={t.color} size={24} framed />
                      <span className="min-w-0 truncate" title={t.name}>
                        {t.name}
                      </span>
                      <BellMark
                        count={markOf(t, sub)}
                        className={cn('text-accent', shown > 0 ? 'ml-auto -mr-1.5' : 'ml-auto')}
                      />
                      {shown > 0 && count(shown, `${shown} unread`, markOf(t, sub) > 0)}
                    </NavLink>
                  </ThreadRowWithSettings>
                )
                const groupRows = (g: ThreadGroup<ThreadT>) => {
                  const hasSubs = g.subs.length > 0
                  const isOpen = hasSubs && (openSubs.has(g.thread.id) || g.subs.some((x) => x.id === current))
                  const shown = rolledUpUnread(g, unread, isOpen)
                  openParent = isOpen ? g.thread.id : undefined
                  // one wrapper with or without sub-threads: a thread's first side chat must not remount the row, which
                  // holds the sheet that is starting it
                  return (
                    <div key={g.thread.id}>
                      {threadRow(
                        g.thread,
                        shown,
                        false,
                        hasSubs ? <SubThreadToggle parent={g.thread} subs={g.subs} open={isOpen} /> : undefined,
                      )}
                      {isOpen && (
                        <div id={`subthreads-${g.thread.id}`}>
                          {g.subs.map((x) => threadRow(x, ownValue(unread, x.id) ?? 0, true))}
                        </div>
                      )}
                    </div>
                  )
                }
                const { live, quiet } = splitQuiet(groups, quietIds)
                return (
                  <>
                    {live.map(groupRows)}
                    <QuietGroup groups={quiet} current={current}>
                      {(shown) => shown.map(groupRows)}
                    </QuietGroup>
                  </>
                )
              })()}
            {(() => {
              const row = (
                <NavLink
                  to="/t/inbox"
                  className={(st) => cn(link(st), inbox && 'pr-14')}
                  onClick={(e) => {
                    opensHere('/t/inbox')(e)
                    onClose()
                  }}
                >
                  <ThreadIcon id="inbox" icon={inbox?.icon} color={inbox?.color} size={24} framed />
                  Inbox
                  {(unread.inbox ?? 0) > 0 && count(unread.inbox ?? 0, `${unread.inbox} unread`)}
                </NavLink>
              )
              return (
                <ThreadFileDrop threadId="inbox" onOpen={onClose}>
                  {inbox ? (
                    <ThreadRowWithSettings thread={inbox} tone="chrome" onOpenSettings={onEditThread}>
                      {row}
                    </ThreadRowWithSettings>
                  ) : (
                    row
                  )}
                </ThreadFileDrop>
              )
            })()}
            {archived > 0 && (
              <NavLink to="/threads?archived=1" className={() => link({ isActive: false })} onClick={onClose}>
                <span className="w-6" />
                Archived ({archived})
              </NavLink>
            )}
            {markAllShown && <MarkAllRead onChrome onResult={(ok) => setMarkFailed(!ok)} />}
            {markFailed && (
              <p role="status" className="m-0 px-3 text-sm">
                Not connected, so nothing was marked read.
              </p>
            )}
          </>
        )}
      </nav>
      <div className="mt-auto border-t border-chrome-line p-2">
        <NavLink to="/schedules" className={link} onClick={onClose}>
          <span className="relative">
            <TileGlyph glyph="hourglass" size={20} />
            {schedulesDot && (
              <span
                role="img"
                aria-label="Needs a look"
                className="absolute -top-0.5 -right-1 size-2.5 rounded-pill bg-danger"
              />
            )}
          </span>
          Schedules
        </NavLink>
        {driving !== 'off' && (
          <NavLink to="/drive" className={link} onClick={onClose} data-testid="menu-driving">
            <IconMic width={20} height={20} />
            Driving screen
          </NavLink>
        )}
        {/* the remote terminal (watch, type, or a shell on the Mac), once the Mac lists it: as in the computer's sidebar */}
        {termViewListed && (
          <NavLink to="/terminal" className={link} onClick={onClose} data-testid="menu-terminal">
            <GreekIcon name="terminal" />
            Terminal
          </NavLink>
        )}
        {/* the agent's own browser on the Mac, live, once the Mac lists it */}
        {browserListed && (
          <NavLink to="/browser" className={link} onClick={onClose} data-testid="menu-browser">
            <IconBrowser width={20} height={20} />
            Browser
          </NavLink>
        )}
        <NavLink to="/settings" className={link} onClick={onClose}>
          <GreekIcon name="settings" />
          Settings
        </NavLink>
      </div>
    </div>
  )
}
