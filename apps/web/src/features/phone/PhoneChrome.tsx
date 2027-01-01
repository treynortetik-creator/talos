// Phone chrome mounted once in the shell: the left menu (every thread, schedules, settings), the session
// drawer on the right, and the edge swipes that open them.

import { ownValue, type ThreadT } from '@talos-app/protocol'
import { Archive } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { usePrivateDetailsHidden } from '../../lib/privateDetails.ts'
import { opensHere } from '../../lib/threadOpens.ts'
import { useThreadStatus } from '../../lib/threadStatus.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { cn } from '../../ui/cn.ts'
import {
  IconBook,
  IconBrowser,
  IconClose,
  IconHourglass,
  IconMic,
  IconSettings,
  IconTerminal,
} from '../../ui/icons.tsx'
import { keepEscapeInBox, Sheet, SheetClose, SheetContent, SheetTitle, sheetJustClosed } from '../../ui/index.ts'
import { lazyPanel, PartCover } from '../../ui/lazyPanel.tsx'
import { NavLink } from '../../ui/link.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { Wordmark } from '../../ui/Wordmark.tsx'
import { BellMenuButton } from '../bell/BellMenuButton.tsx'
import { BellPhonePanel } from '../bell/BellPhonePanel.tsx'
import { setBellOpen, useBellStore } from '../bell/store.ts'
import { useBell } from '../bell/useBell.ts'
import { useBrowserViewListed } from '../browser/listed.ts'
import { noteChat } from '../bugreport/fromChat.ts'
import { useHandsfreeMenu } from '../handsfree/settings.tsx'
import { ThreadManageList } from '../registry.ts'
import { useSchedulesDot } from '../schedules/sync.ts'
import { useListSearchReturn } from '../search/listSearch.ts'
import { useTermViewListed } from '../terminal/openTerminal.ts'
import { AgentMark } from '../thread-sessions/AgentMark.tsx'
import { type MoreItem, MoreMenu } from '../threads/MoreMenu.tsx'
import { overviewPath, useLegacySettingsLink } from '../threads/overview/paths.ts'
import { ThreadKinds } from '../threads/projectGroups.tsx'
import { QuietGroup } from '../threads/QuietGroup.tsx'
import { splitQuiet, useQuietThreadIds } from '../threads/quietThreads.ts'
import { StatusWord } from '../threads/StatusPill.tsx'
import { SUB_TOGGLE_PAD, SubThreadToggle } from '../threads/SubThreadToggle.tsx'
import { useSidebarCollapsed } from '../threads/sidebarPref.ts'
import { splitProjectGroups } from '../threads/splitProjects.ts'
import { groupSubThreads, rolledUpUnread, type ThreadGroup, useOpenSubThreads } from '../threads/subThreads.ts'
import { ThreadFileDrop } from '../threads/ThreadFileDrop.tsx'
import { ThreadRowWithSettings } from '../threads/ThreadMoreButton.tsx'
import { ThreadName } from '../threads/ThreadName.tsx'
import { ThreadRowMenu } from '../threads/ThreadRowMenu.tsx'
import { type ThreadSearch, ThreadSearchResults, ThreadTools } from '../threads/ThreadSearch.tsx'
import { useAgentName, useVisibleThreads } from '../threads/useThreads.ts'
import { atWork, useWorkingThreads, WorkingIcon } from '../threads/workingThreads.tsx'
import { attachEdgeSwipe } from './edgeSwipe.ts'
import { type PhonePanel, usePhonePanel } from './phoneStore.ts'
import './phone.css'

const SessionSheet = lazyPanel(async () => (await import('../session/SessionSheet.tsx')).SessionSheet, PartCover)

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

export function PhoneChrome({ phone, search }: { phone: boolean; search: ThreadSearch }) {
  const collapsed = useSidebarCollapsed()
  const { pathname } = useLocation()
  const threadId = usePhonePanel((s) => s.thread) ?? undefined
  const open = usePhonePanel((s) => s.open)
  const set = usePhonePanel((s) => s.set)
  const bellOpen = useBellStore((s) => s.open === 'phone')
  const [sessionSeen, setSessionSeen] = useState(false)
  const nav = useNavigate()
  const thread = useTalos((s) => s.threads.find((t) => t.id === threadId))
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

  // Leaving the screen closes the panel. Rotating to a wide sidebar leaves the menu open for the return trip.
  useEffect(() => noteChat(pathname), [pathname])
  useEffect(() => {
    const s = usePhonePanel.getState()
    if (s.open && s.path !== pathname) set(null)
    setBellOpen(null)
  }, [pathname, set])
  const previous = useRef({ phone, open })
  useEffect(() => {
    const was = previous.current
    previous.current = { phone, open }
    if (!phone && open === 'session') set(null)
    if (phone && !was.phone && search.searching) set('menu')
    else if ((was.phone || collapsed) && was.open === 'menu' && open !== 'menu') search.stop()
  }, [phone, open, collapsed, search.searching, search.stop, set])
  useEffect(() => {
    if (useBellStore.getState().open === (phone ? 'side' : 'phone')) setBellOpen(null)
  }, [phone])
  // Back from a search hit reopens the menu on its results.
  useListSearchReturn(phone, (parked) => {
    search.start(parked)
    set('menu')
  })
  useEffect(() => {
    if (open === 'session') setSessionSeen(true)
  }, [open])

  const onMenu = (o: boolean) => {
    closeFrom('menu', o)
    // closing the menu on the results it came back with closes that search
    if (!o && search.searching) search.close()
  }

  // A folded sidebar has no search box. Keep the drawer, and the bell's panel opened from it, until it is dismissed.
  if (!phone && !(collapsed && (open === 'menu' || bellOpen))) return null
  return (
    <>
      <Sheet open={open === 'menu'} onOpenChange={onMenu}>
        <SheetContent
          side="left"
          aria-describedby={undefined}
          data-testid="phone-menu"
          onCloseAutoFocus={(e) => {
            // + in the menu: the cursor belongs in the new thread's box, not back on the menu button
            const box = document.querySelector<HTMLElement>('[data-testid="new-thread-screen"] textarea')
            if (!box || usePhonePanel.getState().open) return returnFocus('menu')(e)
            e.preventDefault()
            box.focus()
          }}
          onPointerDownOutside={keepOnOpenerTap}
          onSwipeClose={() => onMenu(false)}
          // Escape in the search box clears it or puts the thread list back; the menu itself stays
          onEscapeKeyDown={keepEscapeInBox}
          // edit mode is wider: its handle, gear and arrows would leave a name only a few letters
          className="frieze drawer-anim border-chrome-line bg-chrome p-0 pt-[env(safe-area-inset-top)] text-on-chrome has-data-[testid=thread-manage]:w-[min(88vw,22rem)]"
        >
          <MenuBody
            search={search}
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
        <SessionSheet
          open={open === 'session'}
          onOpenChange={(o) => closeFrom('session', o)}
          threadId={threadId}
          drawer
          status={<SessionStatus threadId={threadId} />}
          returnFocus={sessionOpener}
        />
      )}
    </>
  )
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
  search,
  onClose,
  onEditThread,
}: {
  search: ThreadSearch
  onClose: () => void
  onEditThread: (t: ThreadT) => void
}) {
  const termViewListed = useTermViewListed()
  const browserListed = useBrowserViewListed()
  const hidden = usePrivateDetailsHidden()
  const agent = useAgentName()
  const threads = useVisibleThreads()
  const unread = useTalos((s) => s.unread)
  const [managing, setManaging] = useState(false)
  const openSubs = useOpenSubThreads()
  const quietIds = useQuietThreadIds()
  const workingIds = useWorkingThreads()
  const current = /^\/t\/([^/]+)/.exec(useLocation().pathname)?.[1]
  const bell = useBell()
  const waiting = bell.lines.length
  const handsfree = useHandsfreeMenu(current)
  const driving = useFeature('driving/1')
  const schedulesDot = useSchedulesDot()
  const archived = useTalos((s) => s.threads.filter((t) => t.archived).length)
  const link = ({ isActive }: { isActive: boolean }) =>
    cn(
      'flex min-h-11 items-center gap-3 rounded-button px-3 text-sm',
      isActive ? 'bg-chrome-active font-semibold text-on-chrome' : 'text-on-chrome-2 hover:bg-chrome-hover',
    )
  // Terminal (watch, type, or a shell on the Mac) and Browser (the agent's own, live) are there once the Mac lists them
  const more: MoreItem[] = [
    { to: '/memory', label: 'Memory', icon: <IconBook width={18} height={18} /> },
    { to: '/schedules', label: 'Schedules', icon: <IconHourglass width={18} height={18} />, dot: schedulesDot },
    ...(driving !== 'off'
      ? [{ to: '/drive', label: 'Driving screen', icon: <IconMic width={18} height={18} />, testid: 'menu-driving' }]
      : []),
    ...handsfree,
    ...(termViewListed
      ? [{ to: '/terminal', label: 'Terminal', icon: <IconTerminal width={18} height={18} />, testid: 'menu-terminal' }]
      : []),
    ...(browserListed
      ? [{ to: '/browser', label: 'Browser', icon: <IconBrowser width={18} height={18} />, testid: 'menu-browser' }]
      : []),
  ].map((item) => ({ ...item, onPick: 'onPick' in item ? item.onPick : onClose }))
  const count = (n: number, label: string) => (
    <span
      className={cn(
        'ml-auto min-w-5 shrink-0 rounded-pill bg-accent px-1.5 text-center font-mono text-xs leading-5 text-on-accent',
      )}
      role="img"
      aria-label={label}
    >
      {n > 99 ? '99+' : n}
    </span>
  )
  const archivedLink = archived > 0 && (
    <NavLink
      to="/threads?archived=1"
      aria-label={`Archived (${archived})`}
      className="flex min-h-11 w-fit items-center gap-2 rounded-button px-3 text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome"
      onClick={onClose}
    >
      <Archive size={18} strokeWidth={1.8} aria-hidden="true" className="ml-[3px] shrink-0" />
      <span className="font-mono text-xs tabular-nums">{archived}</span>
    </NavLink>
  )
  return (
    // the sheet scrolls as a whole: on a short landscape phone nothing collapses, only the row at the foot stays in view
    <div className="flex min-h-full flex-col">
      <div className="flex items-center justify-between px-4 pt-3 pb-1">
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
              fresh={bell.fresh}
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
        {search.searching && <ThreadSearchResults search={search} onHit={search.park} onPick={onClose} />}
        {managing && !search.searching && (
          <ThreadManageList tone="chrome" moveButtons onOpen={onClose} onClose={() => setManaging(false)} />
        )}
        {!search.searching && (
          <>
            {!managing &&
              (() => {
                const groups = groupSubThreads(threads)
                const threadRow = (t: ThreadT, shown: number, busy: boolean, sub: boolean, toggle?: ReactNode) => (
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
                        cn(
                          link(st),
                          sub ? 'pr-[min(2.75rem,44px)]' : toggle ? SUB_TOGGLE_PAD : 'pr-[min(3.5rem,56px)]',
                          sub && 'ml-11',
                        )
                      }
                      onClick={(e) => {
                        opensHere(`/t/${t.id}`)(e)
                        onClose()
                      }}
                      draggable={false}
                    >
                      <WorkingIcon working={busy}>
                        <ThreadIcon id={t.id} icon={t.icon} color={t.color} size={24} framed />
                      </WorkingIcon>
                      <span className="min-w-0" title={hidden ? undefined : t.name}>
                        <ThreadName thread={t} mark className="block truncate" />
                        <AgentMark thread={t} className="font-normal text-on-chrome-2" />
                      </span>
                      {shown > 0 && count(shown, `${shown} unread`)}
                    </NavLink>
                  </ThreadRowWithSettings>
                )
                const groupRows = (g: ThreadGroup<ThreadT>) => {
                  const hasSubs = g.subs.length > 0
                  const isOpen = hasSubs && (openSubs.has(g.thread.id) || g.subs.some((x) => x.id === current))
                  const shown = rolledUpUnread(g, unread, isOpen)
                  const busy = atWork(workingIds, g, isOpen)
                  // one wrapper with or without sub-threads: a thread's first side chat must not remount the row, which
                  // holds the sheet that is starting it
                  return (
                    <div key={g.thread.id}>
                      {threadRow(
                        g.thread,
                        shown,
                        busy,
                        false,
                        hasSubs ? <SubThreadToggle parent={g.thread} subs={g.subs} open={isOpen} /> : undefined,
                      )}
                      {isOpen && (
                        <div id={`subthreads-${g.thread.id}`}>
                          {g.subs.map((x) => threadRow(x, ownValue(unread, x.id) ?? 0, workingIds.has(x.id), true))}
                        </div>
                      )}
                    </div>
                  )
                }
                const { live, quiet } = splitQuiet(groups, quietIds)
                return (
                  <>
                    {/* the words start at the names: a row's padding and gap, and its picture */}
                    <ThreadKinds {...splitProjectGroups(live)} className="pl-[calc(1.5rem+24px)]">
                      {(shown) => shown.map(groupRows)}
                    </ThreadKinds>
                    <QuietGroup groups={quiet} current={current} beside={archivedLink}>
                      {(shown) => shown.map(groupRows)}
                    </QuietGroup>
                  </>
                )
              })()}
            {managing && archivedLink}
          </>
        )}
      </nav>
      {/* it stays at the foot while a long list scrolls under it, and holds the phone's bottom inset itself; the gear and the
          dots stand under the threads' icons and "..." */}
      <div className="sticky bottom-0 z-10 mt-auto flex justify-between border-t border-chrome-line bg-chrome pt-1 pr-3 pb-[max(0.25rem,env(safe-area-inset-bottom))] pl-2.5">
        <NavLink
          to="/settings"
          aria-label="Settings"
          className={({ isActive }) =>
            cn(
              'grid size-11 place-items-center rounded-button',
              isActive ? 'bg-chrome-active text-on-chrome' : 'text-on-chrome-2 hover:bg-chrome-hover',
            )
          }
          onClick={onClose}
        >
          <IconSettings width={18} height={18} />
        </NavLink>
        <MoreMenu modal items={more} className="size-11" />
      </div>
    </div>
  )
}
