// Navigation chrome: bottom bar on phones (Threads · Needs you · Settings), sidebar on tablet/desktop.

import { ownValue, type ThreadT } from '@talos-app/protocol'
import { Fragment, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { useDeviceKeymap } from '../../lib/deviceKeymap.ts'
import { chordLabel, isMacPlatform, numberedThreads } from '../../lib/keymap.ts'
import { opensHere } from '../../lib/threadOpens.ts'
import { freshStatus, freshStatuses } from '../../lib/threadStatus.ts'
import { cn } from '../../ui/cn.ts'
import { GreekIcon } from '../../ui/GreekIcon.tsx'
import { IconSidebar, IconThreads } from '../../ui/icons.tsx'
import { NavLink } from '../../ui/link.tsx'
import { Mascot } from '../../ui/Mascot.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { TileGlyph } from '../../ui/TileGlyph.tsx'
import { Wordmark } from '../../ui/Wordmark.tsx'
import { BUG_LABEL, bugPlacement } from '../bugreport/BugButton.tsx'
import { openBugReport } from '../bugreport/store.ts'
import { useMacMascotState } from '../health/useMacMascotState.ts'
import { useNeedsYouCount as useHomeNeedsYouCount } from '../home/useHomeModel.ts'
import { useSchedulesDot, useSchedulesSync } from '../schedules/sync.ts'
import { ThreadManageList } from './manage/ThreadManageList.tsx'
import { SUB_TOGGLE_PAD, SubThreadToggle } from './SubThreadToggle.tsx'
import { onBeforeSidebarChange, setSidebarCollapsed, toggleSidebar, useSidebarCollapsed } from './sidebarPref.ts'
import { groupSubThreads, rolledUpUnread, useOpenSubThreads } from './subThreads.ts'
import { ThreadRowWithSettings } from './ThreadMoreButton.tsx'
import { ThreadSearchResults, ThreadTools, useThreadSearch } from './ThreadSearch.tsx'
import { UtilityMenu } from './UtilityMenu.tsx'
import { useAgentName, useVisibleThreads } from './useThreads.ts'

/** The sidebar's Needs you and bottom icons: 15 % over the 20 px they were (the owner asked for them bigger); still inside the 28 px slot, so they line up with their labels as before. */
export const NAV_ICON_PX = 23

/** Home's "Needs you" tab number, read from the same model (cards and waiting threads, local snoozes left out), so the two cannot disagree. */
export const useNeedsYouCount = useHomeNeedsYouCount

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
  return useTalos((s) => {
    const listed = new Set(s.threads.filter((t) => !t.archived).map((t) => t.id))
    return Object.entries(s.unread).reduce((a, [id, n]) => a + (n > 0 && listed.has(id) ? n : 0), 0)
  })
}

/** One line at any text size: a long label at Largest is cut with an ellipsis rather than wrapping under its icon. */
function TabLabel({ children }: { children: ReactNode }) {
  return <span className="max-w-full truncate whitespace-nowrap px-0.5">{children}</span>
}

export function BottomBar() {
  const bugB = bugPlacement() === 'b'
  const needs = useNeedsYouCount()
  const unreadTotal = useUnreadTotal()
  const item = ({ isActive }: { isActive: boolean }) =>
    cn(
      'relative flex min-h-[3.75rem] min-w-0 flex-1 flex-col items-center justify-center gap-1 pt-2.5 pb-1.5 text-xs transition-colors duration-[var(--dur-1)] ease-talos',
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
            <span
              data-testid="threads-tab-count"
              className="absolute -top-1.5 left-full ml-0.5 min-w-5 rounded-pill bg-accent px-1 text-center font-mono text-xs leading-5 text-on-accent shadow-[0_0_0_2px_var(--chrome)]"
              role="img"
              aria-label={`${unreadTotal} unread`}
            >
              {unreadTotal > 99 ? '99+' : unreadTotal}
            </span>
          )}
        </span>
        <TabLabel>Threads</TabLabel>
      </NavLink>
      <NavLink to="/" end className={item}>
        <span className="relative">
          <GreekIcon name="needs" size={22} />
          {needs > 0 && (
            <span
              className="absolute -top-1.5 left-full ml-0.5 min-w-5 rounded-pill bg-accent px-1 text-center font-mono text-xs leading-5 text-on-accent shadow-[0_0_0_2px_var(--chrome)]"
              role="img"
              aria-label={`${needs} need you`}
            >
              {needs}
            </span>
          )}
        </span>
        <TabLabel>Needs you</TabLabel>
      </NavLink>
      <NavLink to="/schedules" className={item}>
        <span className="relative">
          <TileGlyph glyph="hourglass" size={22} />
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
          data-testid="bug-button"
          data-no-capture=""
          onClick={() => void openBugReport()}
          className={item({ isActive: false })}
        >
          <GreekIcon name="bug" size={22} />
          <TabLabel>{BUG_LABEL}</TabLabel>
        </button>
      )}
    </nav>
  )
}

export function Sidebar() {
  const { keymap } = useDeviceKeymap()
  const mac = isMacPlatform()
  const sidebarChord = chordLabel(keymap.find((e) => e.id === 'sidebar')?.chord ?? null, mac)
  useSchedulesSync()
  const agent = useAgentName()
  const threads = useVisibleThreads()
  const needs = useNeedsYouCount()
  const unread = useTalos((s) => s.unread)
  const statuses = useTalos((s) => s.statuses)
  const working = useTalos((s) => freshStatuses(s.statuses, Date.now()).some((x) => x.state === 'working'))
  const mood = useMacMascotState(working)

  const collapsed = useSidebarCollapsed()
  const search = useThreadSearch()
  const [editingRaw, setEditing] = useState(false)
  // Managing threads needs the full panel; folding it away ends the mode.
  const editing = editingRaw && !collapsed
  const nav = useNavigate()
  const openSubs = useOpenSubThreads()
  const pathname = useLocation().pathname
  // the thread on screen: /t/:thread, or the thread of the card on /card/:id (it shows that thread's view)
  const cardId = /^\/card\/([^/]+)/.exec(pathname)?.[1]
  const cardThread = useTalos((s) => (cardId ? s.cards.find((c) => c.id === cardId)?.thread_id : undefined))
  const current = /^\/t\/([^/]+)/.exec(pathname)?.[1] ?? cardThread
  const link = ({ isActive }: { isActive: boolean }) =>
    cn(
      'flex min-h-11 items-center rounded-button text-sm transition-colors duration-[var(--dur-1)] ease-talos',
      collapsed ? 'relative justify-center px-0' : 'gap-3 px-2.5',
      isActive ? 'bg-chrome-active font-semibold text-on-chrome' : 'text-on-chrome-2 hover:bg-chrome-hover',
    )
  // Expanded: a pill at the row's end. Folded: the same pill pinned to the icon's corner, so unread and Needs you stay in sight.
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
  /** The row's words: shown beside the icon, read aloud but not drawn on the rail. */
  const text = (label: string) => (collapsed ? <span className="sr-only">{label}</span> : label)
  const tip = (label: string) => (collapsed ? { title: label } : {})
  // Folding by any route (button, chord, another tab) ends manage mode, so unfolding does not bring it back.
  const stopSearch = search.stop
  useEffect(() => {
    if (collapsed) {
      setEditing(false)
      stopSearch()
    }
  }, [collapsed, stopSearch])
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
  return (
    <aside
      ref={asideRef}
      className={cn('frieze frieze-edge relative hidden shrink-0 flex-col md:flex', collapsed ? 'w-[4.25rem]' : 'w-60')}
      aria-label="Sidebar"
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      <div className={cn('flex items-center pt-5 pb-4', collapsed ? 'flex-col gap-3 pr-1.5 pl-0' : 'gap-3 px-4')}>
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
        <NavLink to="/" end className={link} {...tip('Needs you')}>
          <span className="grid size-7 place-items-center">
            <GreekIcon name="needs" size={NAV_ICON_PX} />
          </span>
          {text('Needs you')}
          {needs > 0 && count(needs, `${needs} need you`)}
        </NavLink>
        <div className="mx-2 mt-2 border-t border-chrome-line pt-2">
          {collapsed ? (
            // the folded rail has room for one thing: the magnifier unfolds the sidebar and opens the search box in it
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
              <TileGlyph glyph="search" />
            </button>
          ) : (
            <ThreadTools search={search} editing={editing} onEditing={setEditing} onCreated={(id) => nav(`/t/${id}`)} />
          )}
        </div>
        {search.searching && !collapsed && <ThreadSearchResults query={search.query} onPick={search.stop} />}
        {editing && !search.searching && <ThreadManageList tone="chrome" />}
        {!editing &&
          !search.searching &&
          (() => {
            const list = numberedThreads(threads) // the keyboard and the palette count in the same list
            const at = new Map(list.map((t, i) => [t.id, i]))
            const groups = groupSubThreads(list)
            // the folded rail shows no sub-threads; a parent's chevron sits at the right of its own row, so no other row moves
            const nested = !collapsed && groups.some((g) => g.subs.length > 0)
            const threadRow = (t: ThreadT, shown: number, sub: boolean, toggle?: ReactNode) => {
              const i = at.get(t.id) ?? 0
              const shortcut = chordLabel(keymap.find((e) => e.id === `thread${i + 1}`)?.chord ?? null, mac)
              const row = (
                <NavLink
                  key={t.id}
                  to={`/t/${t.id}`}
                  onClick={opensHere(`/t/${t.id}`)}
                  className={(st) =>
                    cn(
                      link({ isActive: st.isActive || t.id === cardThread }),
                      !collapsed && (sub ? 'pr-11' : toggle ? SUB_TOGGLE_PAD : 'pr-14'),
                      sub && 'ml-8',
                    )
                  }
                  {...tip(t.name)}
                >
                  <ThreadIcon id={t.id} icon={t.icon} color={t.color} size={sub ? 20 : 28} framed />
                  {/* a long name is cut with an ellipsis; the full name shows on hover (the folded rail's link already has it) */}
                  <span className={collapsed ? 'sr-only' : 'min-w-0 truncate'} title={collapsed ? undefined : t.name}>
                    {t.name}
                  </span>
                  {freshStatus(ownValue(statuses, t.id), Date.now())?.state === 'working' && (
                    <span className="sr-only">working</span>
                  )}
                  {shown > 0 && count(shown, `${shown} unread`)}
                  {shortcut && <span className="sr-only">{shortcut}</span>}
                </NavLink>
              )
              // the folded rail shows icons only: no room for a "...", and the pencil is not there either
              return collapsed ? (
                row
              ) : (
                <ThreadRowWithSettings key={t.id} thread={t} tone="chrome" controls={toggle}>
                  {row}
                </ThreadRowWithSettings>
              )
            }
            return groups.map((g) => {
              const hasSubs = g.subs.length > 0
              // a sub-thread on screen keeps its parent open, whatever was remembered
              const isOpen =
                hasSubs && !collapsed && (openSubs.has(g.thread.id) || g.subs.some((x) => x.id === current))
              const shown = rolledUpUnread(g, unread, isOpen)
              if (!nested) return <Fragment key={g.thread.id}>{threadRow(g.thread, shown, false)}</Fragment>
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
            })
          })()}
      </nav>
      <div className={cn('border-t border-chrome-line p-2', collapsed ? 'pr-2.5 pl-1' : 'pr-3')}>
        <UtilityMenu collapsed={collapsed} iconPx={NAV_ICON_PX} />
      </div>
    </aside>
  )
}
