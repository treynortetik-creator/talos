// Navigation chrome: bottom bar on phones (Threads · Schedules · Settings), sidebar on tablet/desktop.

import { ownValue, type ThreadT } from '@talos-app/protocol'
import { Fragment, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { useDeviceKeymap } from '../../lib/deviceKeymap.ts'
import { chordLabel, isMacPlatform } from '../../lib/keymap.ts'
import { usePrivateDetailsHidden } from '../../lib/privateDetails.ts'
import { opensHere } from '../../lib/threadOpens.ts'
import { freshStatuses } from '../../lib/threadStatus.ts'
import { cn } from '../../ui/cn.ts'
import { GreekIcon } from '../../ui/GreekIcon.tsx'
import { IconSearch, IconSidebar, IconThreads } from '../../ui/icons.tsx'
import { NavLink } from '../../ui/link.tsx'
import { Mascot } from '../../ui/Mascot.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { TileGlyph } from '../../ui/TileGlyph.tsx'
import { Wordmark } from '../../ui/Wordmark.tsx'
import { BellButton } from '../bell/BellButton.tsx'
import { failedByApproval } from '../bell/lines.ts'
import { markOpened } from '../bell/store.ts'
import { useAnnounceBell, useBell, useInboxRows } from '../bell/useBell.ts'
import { BUG_LABEL, bugPlacement } from '../bugreport/BugButton.tsx'
import { openBugReport } from '../bugreport/store.ts'
import { touchOnly, useNoStrayFileDrop } from '../composer/fileDrag.ts'
import { useMacMascotState } from '../health/useMacMascotState.ts'
import { PhoneChrome } from '../phone/PhoneChrome.tsx'
import { usePhonePanel } from '../phone/phoneStore.ts'
import { useSchedulesDot, useSchedulesSync } from '../schedules/sync.ts'
import { useListSearchReturn } from '../search/listSearch.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { AgentMark } from '../thread-sessions/AgentMark.tsx'
import { listedUnread } from './MarkAllRead.tsx'
import { ThreadManageList } from './manage/ThreadManageList.tsx'
import { ThreadKinds } from './projectGroups.tsx'
import { QuietGroup } from './QuietGroup.tsx'
import { splitQuiet, useQuietThreadIds } from './quietThreads.ts'
import { SUB_TOGGLE_PAD, SubThreadToggle } from './SubThreadToggle.tsx'
import { onBeforeSidebarChange, setSidebarCollapsed, toggleSidebar, useSidebarCollapsed } from './sidebarPref.ts'
import { splitProjectGroups } from './splitProjects.ts'
import { groupSubThreads, rolledUpUnread, type ThreadGroup, useOpenSubThreads } from './subThreads.ts'
import { ThreadFileDrop } from './ThreadFileDrop.tsx'
import { ThreadRowWithSettings } from './ThreadMoreButton.tsx'
import { ThreadName } from './ThreadName.tsx'
import { type ThreadSearch, ThreadSearchResults, ThreadTools, useThreadSearch } from './ThreadSearch.tsx'
import { UtilityMenu } from './UtilityMenu.tsx'
import { useAgentName, useVisibleThreads } from './useThreads.ts'
import { atWork, useWorkingThreads, WorkingIcon } from './workingThreads.tsx'

// A row's right padding. The "..." only shows while the pointer or focus is on the row, so until then the name and the numbers
// have its place; on touch it always shows, so the place stays its own (the same conditions as ThreadMoreButton's).
const ROW_PAD = 'pr-2.5 group-focus-within:pr-14 group-hover:pr-14 pointer-coarse:pr-14 [@media(hover:none)]:pr-14'
const SUB_ROW_PAD = 'pr-2.5 group-focus-within:pr-11 group-hover:pr-11 pointer-coarse:pr-11 [@media(hover:none)]:pr-11'

/** The `--danger` dot on the Schedules tab: scheduler stuck, a job failed in the last 24 h, or a job waiting with no session. */
function SchedulesDot() {
  if (!useSchedulesDot()) return null
  return (
    <span
      data-testid="schedules-dot"
      role="img"
      aria-label="Needs a look"
      className="absolute -top-0.5 -right-1 size-2.5 rounded-pill bg-danger shadow-[0_0_0_2px_var(--chrome)]"
    />
  )
}

/** Unread replies across every thread you can see: the badge on the Threads tab. An archived or deleted thread is not on any list, so it adds nothing. */
export function useUnreadTotal(): number {
  return useTalos((s) => listedUnread(s).reduce((a, id) => a + (s.unread[id] ?? 0), 0))
}

/** The bar's words grow with the text size up to 14 px, and never past what a fifth of the screen holds for the longest one
 *  ("Schedules"), so none is cut from a 320 px phone up (#2356). */
const TAB_TEXT = 'text-[length:min(var(--text-xs),3.75vw,14px)]'

/** A tab's count, beside its icon: capped like the words, so at Largest it keeps clear of the next icon. */
const TAB_COUNT = cn(
  'absolute -top-1.5 left-full ml-0.5 min-w-[min(1.25rem,23px)] rounded-pill bg-accent px-[min(0.25rem,4px)] text-center font-mono text-on-accent shadow-[0_0_0_2px_var(--chrome)]',
  TAB_TEXT,
  'leading-[min(1.25rem,23px)]',
)

/** One line at any text size: a word that still does not fit is cut with an ellipsis rather than wrapping under its icon. */
function TabLabel({ children }: { children: ReactNode }) {
  return <span className="max-w-full truncate whitespace-nowrap">{children}</span>
}

export function BottomBar() {
  const bugB = bugPlacement() === 'b'
  const unreadTotal = useUnreadTotal()
  const item = ({ isActive }: { isActive: boolean }) =>
    cn(
      'relative flex min-h-[3.75rem] min-w-0 flex-1 flex-col items-center justify-center gap-1 pt-2.5 pb-1.5 transition-colors duration-[var(--dur-1)] ease-talos',
      TAB_TEXT,
      'leading-[1.334]', // text-xs's own line height; after the size, or cn drops it
      // the terracotta tab indicator: a 3 px bar on the frieze's top edge, plus weight (never colour alone)
      "before:absolute before:inset-x-[22%] before:top-0 before:h-[3px] before:rounded-b-pill before:bg-accent before:opacity-0 before:content-['']",
      isActive ? 'font-semibold text-on-chrome before:opacity-100' : 'text-on-chrome-2',
    )
  return (
    <nav
      aria-label="Main"
      className="kb-hide frieze flex pb-[env(safe-area-inset-bottom)] shadow-[inset_0_4px_0_var(--chrome),inset_0_5.5px_0_var(--on-chrome)] md:hidden"
    >
      <NavLink to="/threads" className={item}>
        <span className="relative">
          <IconThreads />
          {unreadTotal > 0 && (
            <span data-testid="threads-tab-count" className={TAB_COUNT} role="img" aria-label={`${unreadTotal} unread`}>
              {unreadTotal > 99 ? '99+' : unreadTotal}
            </span>
          )}
        </span>
        <TabLabel>Threads</TabLabel>
      </NavLink>
      <NavLink to="/schedules" className={item}>
        <span className="relative">
          <TileGlyph size={22} />
          <SchedulesDot />
        </span>
        <TabLabel>Schedules</TabLabel>
      </NavLink>
      <NavLink to="/settings" className={item}>
        <GreekIcon name="settings" size={22} />
        <TabLabel>Settings</TabLabel>
      </NavLink>
      {bugB && (
        <button
          type="button"
          aria-label={BUG_LABEL}
          data-testid="bug-button"
          data-no-capture=""
          onClick={() => void openBugReport()}
          className={item({ isActive: false })}
        >
          <GreekIcon name="bug" size={22} />
          <TabLabel>Report</TabLabel>
        </button>
      )}
    </nav>
  )
}

export function Sidebar() {
  // One search survives rotation. Only the visible list mounts the box and asks for results.
  const search = useThreadSearch()
  const phone = useMediaQuery(PHONE_QUERY)
  return (
    <>
      <WideSidebar phone={phone} search={search} />
      <PhoneChrome phone={phone} search={search} />
    </>
  )
}

function WideSidebar({ phone, search }: { phone: boolean; search: ThreadSearch }) {
  const { keymap } = useDeviceKeymap()
  const mac = isMacPlatform()
  const sidebarChord = chordLabel(keymap.find((e) => e.id === 'sidebar')?.chord ?? null, mac)
  useSchedulesSync()
  useNoStrayFileDrop(!touchOnly()) // the rows take files on every screen, so a near miss must be harmless on every screen
  const agent = useAgentName()
  const threads = useVisibleThreads()
  const bell = useBell()
  useAnnounceBell(bell.lines.length)
  useInboxRows()
  const cardRoute = useLocation().pathname
  const shownId = /^\/card\/([^/]+)/.exec(cardRoute)?.[1]
  // seen only once the card on screen says it failed: one opened while it was still pending must be listed if it fails later
  const shownFailed = useTalos((s) => s.cards.some((c) => c.id === shownId && failedByApproval(c)))
  useEffect(() => {
    if (shownId && shownFailed) markOpened(shownId)
  }, [shownId, shownFailed])
  const unread = useTalos((s) => s.unread)
  const workingIds = useWorkingThreads()
  const working = useTalos((s) => freshStatuses(s.statuses, Date.now()).some((x) => x.state === 'working'))
  const mood = useMacMascotState(working)

  const collapsed = useSidebarCollapsed()
  // Back from a hit shows its results again; on a phone the menu does this, and a folded sidebar stays folded
  useListSearchReturn(!phone && !collapsed, search.start)
  const [editingRaw, setEditing] = useState(false)
  // Managing threads needs the full panel; folding it away ends the mode.
  const editing = editingRaw && !collapsed
  const openSubs = useOpenSubThreads()
  const quietIds = useQuietThreadIds()
  // the thread on screen: /t/:thread, or the thread of the card on /card/:id (it shows that thread's view)
  const cardThread = useTalos((s) => (shownId ? s.cards.find((c) => c.id === shownId)?.thread_id : undefined))
  const current = /^\/t\/([^/]+)/.exec(cardRoute)?.[1] ?? cardThread
  const link = ({ isActive }: { isActive: boolean }) =>
    cn(
      'flex min-h-11 items-center rounded-button text-sm transition-colors duration-[var(--dur-1)] ease-talos',
      collapsed ? 'relative justify-center px-0' : 'gap-3 px-2.5',
      isActive ? 'bg-chrome-active font-semibold text-on-chrome' : 'text-on-chrome-2 hover:bg-chrome-hover',
    )
  // Expanded: a pill at the row's end. Folded: the same pill pinned to the icon's corner, so unread counts stay in sight.
  const count = (n: number, label: string) => (
    <span
      data-testid="sidebar-count"
      className={cn(
        'min-w-5 rounded-pill bg-accent px-1.5 text-center font-mono text-xs leading-5 text-on-accent',
        collapsed ? 'absolute top-0.5 right-1 shadow-[0_0_0_2px_var(--chrome)]' : 'ml-auto',
      )}
      role="img"
      aria-label={label}
    >
      {n > 99 ? '99+' : n}
    </span>
  )
  const hidden = usePrivateDetailsHidden()
  const tip = (label: string) => (collapsed ? { title: label } : {})
  // Folding by any route (button, chord, another tab) ends manage mode, so unfolding does not bring it back.
  const closeSearch = search.close
  useEffect(() => {
    if (collapsed) {
      setEditing(false)
      closeSearch()
    }
  }, [collapsed, closeSearch])
  // Folding removes rows. If focus was on one of them it would drop to the page body: put it on the toggle instead.
  const asideRef = useRef<HTMLElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const focusWasInside = useRef(false)
  useEffect(
    () =>
      onBeforeSidebarChange(() => {
        focusWasInside.current = !!asideRef.current?.contains(document.activeElement)
      }),
    [],
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per fold or unfold
  useLayoutEffect(() => {
    if (focusWasInside.current && !asideRef.current?.contains(document.activeElement)) toggleRef.current?.focus()
    focusWasInside.current = false
  }, [collapsed])
  if (phone) return null
  return (
    <aside
      ref={asideRef}
      className={cn('frieze frieze-edge relative hidden shrink-0 flex-col md:flex', collapsed ? 'w-[4.25rem]' : 'w-60')}
      aria-label="Sidebar"
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      <div className={cn('flex items-center pt-3', collapsed ? 'flex-col gap-3 pr-1.5 pl-0' : 'gap-3 px-4')}>
        {/* the Talos logo: the mascot's plain still (the owner asked for it back over the black-figure tile). Never a clip and
            never a seasonal look: the season is for the mascot itself, not the logo (owner, 2026-12-10). */}
        <Mascot state={mood} size={36} name={agent} animate={false} seasonal={false} />
        {!collapsed && (
          <Wordmark
            name={agent}
            className={cn('min-w-0 flex-1 truncate text-xl', agent !== 'Talos' && 'font-semibold tracking-wide')}
          />
        )}
        <button
          ref={toggleRef}
          type="button"
          data-testid="sidebar-toggle"
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-expanded={!collapsed}
          aria-controls="sidebar-nav"
          aria-keyshortcuts={
            sidebarChord.replace('Ctrl+', 'Control+').replace('⌘', 'Meta+').replace('⇧', 'Shift+') || undefined
          }
          title={`${collapsed ? 'Expand' : 'Collapse'} sidebar${sidebarChord ? ` (${sidebarChord})` : ''}`}
          onClick={toggleSidebar}
          className="grid min-h-11 min-w-11 place-items-center rounded-button text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome"
        >
          <IconSidebar width={20} height={20} />
        </button>
      </div>
      <nav
        id="sidebar-nav"
        aria-label="Primary"
        className={cn('flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto', collapsed ? 'pr-2.5 pl-1' : 'px-2 pr-3')}
      >
        {/* close under the name; the little air keeps the search box's focus ring from being cut by the scrolling list */}
        <div className="mx-2 pt-1">
          {collapsed ? (
            // the folded rail keeps the bell, and the magnifier, which unfolds the sidebar and opens the search box in it
            <div className="flex flex-col items-center">
              <BellButton count={bell.lines.length} fresh={bell.fresh} />
              <button
                type="button"
                aria-label="Search threads"
                title="Search threads"
                data-testid="search-threads"
                onClick={() => {
                  setSidebarCollapsed(false)
                  search.start()
                }}
                className="grid min-h-11 w-full place-items-center rounded-button text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome"
              >
                <IconSearch width={18} height={18} />
              </button>
            </div>
          ) : (
            <ThreadTools
              bell={<BellButton count={bell.lines.length} fresh={bell.fresh} />}
              search={search}
              editing={editing}
              onEditing={setEditing}
            />
          )}
        </div>
        {search.searching && !collapsed && (
          <ThreadSearchResults
            search={search}
            onHit={search.park}
            onPick={() => {
              search.stop()
              usePhonePanel.getState().set(null) // turned back upright, the phone shows what was picked, not its menu
            }}
          />
        )}
        {editing && !search.searching && <ThreadManageList tone="chrome" />}
        {!editing &&
          !search.searching &&
          (() => {
            const list = threads // the keyboard and the palette count in the same list
            const at = new Map(list.map((t, i) => [t.id, i]))
            const groups = groupSubThreads(list)
            // the folded rail shows no sub-threads; a parent's chevron sits at the right of its own row, so no other row moves
            const nested = !collapsed && groups.some((g) => g.subs.length > 0)
            const threadRow = (t: ThreadT, shown: number, busy: boolean, sub: boolean, toggle?: ReactNode) => {
              const i = at.get(t.id) ?? 0
              const shortcut = chordLabel(keymap.find((e) => e.id === `thread${i + 1}`)?.chord ?? null, mac)
              const row = (
                <NavLink
                  to={`/t/${t.id}`}
                  onClick={opensHere(`/t/${t.id}`)}
                  className={(st) =>
                    cn(
                      link({ isActive: st.isActive || t.id === cardThread }),
                      !collapsed && (sub ? SUB_ROW_PAD : toggle ? SUB_TOGGLE_PAD : ROW_PAD),
                      sub && 'ml-8',
                    )
                  }
                  {...(!hidden && tip(busy ? `${t.name}, working` : t.name))}
                >
                  <WorkingIcon working={busy}>
                    <ThreadIcon id={t.id} icon={t.icon} color={t.color} size={sub ? 20 : 28} framed />
                  </WorkingIcon>
                  {/* a long name is cut with an ellipsis; the full name shows on hover (the folded rail's link already has it) */}
                  <span
                    className={collapsed ? 'sr-only' : 'min-w-0 truncate'}
                    title={collapsed || hidden ? undefined : t.name}
                  >
                    {collapsed ? (
                      t.name
                    ) : (
                      <>
                        <ThreadName thread={t} mark className="block truncate" />
                        <AgentMark thread={t} className="font-normal text-on-chrome-2" />
                      </>
                    )}
                  </span>
                  {shown > 0 && count(shown, `${shown} unread`)}
                  {shortcut && <span className="sr-only">{shortcut}</span>}
                </NavLink>
              )
              // the folded rail shows icons only: no room for a "...", and the pencil is not there either
              return (
                <ThreadFileDrop key={t.id} threadId={t.id}>
                  {collapsed ? (
                    row
                  ) : (
                    <ThreadRowWithSettings thread={t} tone="chrome" controls={toggle}>
                      {row}
                    </ThreadRowWithSettings>
                  )}
                </ThreadFileDrop>
              )
            }
            const groupRows = (g: ThreadGroup<ThreadT>) => {
              const hasSubs = g.subs.length > 0
              // a sub-thread on screen keeps its parent open, whatever was remembered
              const isOpen =
                hasSubs && !collapsed && (openSubs.has(g.thread.id) || g.subs.some((x) => x.id === current))
              const shown = rolledUpUnread(g, unread, isOpen)
              const busy = atWork(workingIds, g, isOpen)
              if (!nested) return <Fragment key={g.thread.id}>{threadRow(g.thread, shown, busy, false)}</Fragment>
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
                <ThreadKinds
                  {...splitProjectGroups(live)}
                  narrow={collapsed}
                  className="pl-[calc(1.375rem+28px)]" // a row's padding and gap, and its picture
                >
                  {(shown) => shown.map(groupRows)}
                </ThreadKinds>
                <QuietGroup groups={quiet} current={current} narrow={collapsed}>
                  {(shown) => shown.map(groupRows)}
                </QuietGroup>
              </>
            )
          })()}
      </nav>
      <div className={cn('border-t border-chrome-line p-2', collapsed ? 'pr-2.5 pl-1' : 'pr-3')}>
        <UtilityMenu collapsed={collapsed} />
      </div>
    </aside>
  )
}
