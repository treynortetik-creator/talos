// The sidebar's utility group (Inbox, Schedules, Nyx, Thread files, Terminal, Browser, Report a bug, Settings) folded into the
// Settings row. The row is a menu button: a mouse hover, keyboard focus or a touch tap pops the group up above it as a menu.
// It closes on mouse-leave (after a short grace so the pointer can cross from the row into the menu), Escape, a tap outside,
// focus leaving, and a pick. Settings is the menu's last item; the row itself never navigates, so a first touch tap opens the
// menu instead of going to Settings. A dot on the folded row says when Inbox or Schedules need you.
import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react'
import { useLocation } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { getShell } from '../../lib/native/shell.ts'
import { cn } from '../../ui/cn.ts'
import { GreekIcon } from '../../ui/GreekIcon.tsx'
import { IconBrowser, IconChevronUp } from '../../ui/icons.tsx'
import { OVERLAY_LAYER } from '../../ui/layers.ts'
import { NavLink } from '../../ui/link.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { TileGlyph } from '../../ui/TileGlyph.tsx'
import { useBrowserViewListed } from '../browser/listed.ts'
import { BUG_LABEL, bugPlacement } from '../bugreport/BugButton.tsx'
import { openBugReport } from '../bugreport/store.ts'
import { THREAD_FILES_TITLE, useThreadFilesOn } from '../files/threadFilesLink.ts'
import { PANES_QUERY } from '../panes/Panes.tsx'
import { useSchedulesDot } from '../schedules/sync.ts'
import { useMediaQuery } from '../settings/useMedia.ts'
import { useTermViewListed } from '../terminal/openTerminal.ts'
import { focusMenuItem, menuNavigation } from './menu-navigation.ts'
import { UTILITY_GRACE_MS } from './utilityGrace.ts'

export { UTILITY_GRACE_MS }

/** What opened the menu: a mouse hover, a click or tap (or an assistive activation), or keyboard focus. */
type Opener = 'hover' | 'click' | 'key'

/** Where each item goes: the row is lit while the owner is on one of these screens. */
const ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['/t/inbox', 'Inbox'],
  ['/schedules', 'Schedules'],
  ['/memory', 'Nyx'],
  ['/files', 'Thread files'],
  ['/terminal', 'Terminal'],
  ['/browser', 'Browser'],
  ['/settings', 'Settings'],
]
export const activeUtilityItem = (pathname: string): string | undefined =>
  ROUTES.find(([to]) => pathname === to || pathname.startsWith(`${to}/`))?.[1]

/** "Inbox needs you", "Schedules need you", or both: the dot's name on the folded row. */
export function utilityDotLabel(inbox: boolean, schedules: boolean): string | null {
  if (inbox && schedules) return 'Inbox and Schedules need you'
  if (inbox) return 'Inbox needs you'
  if (schedules) return 'Schedules need you'
  return null
}

export function UtilityMenu({ collapsed, iconPx }: { collapsed: boolean; iconPx: number }) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const opener = useRef<Opener>('hover')
  /** Enter or Space is down on the row: its click is the keyboard's, not an assistive tool's activation. */
  const keyPress = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** Focus we put on the row ourselves (Escape, a pick) must not count as "keyboard focus reached it". */
  const quiet = useRef(false)
  const pendingFocus = useRef<'first' | 'last' | null>(null)
  const pathname = useLocation().pathname

  const inbox = useTalos((s) => s.threads.find((t) => t.id === 'inbox'))
  const inboxUnread = useTalos((s) => s.unread.inbox ?? 0)
  const schedulesDot = useSchedulesDot()
  const filesOn = useThreadFilesOn()
  const termViewListed = useTermViewListed()
  const browserListed = useBrowserViewListed()
  const panesWide = useMediaQuery(PANES_QUERY)
  const active = activeUtilityItem(pathname)
  const dot = utilityDotLabel(inboxUnread > 0, schedulesDot)

  const cancelClose = () => {
    clearTimeout(timer.current)
    timer.current = undefined
  }
  const show = (by: Opener) => {
    cancelClose()
    opener.current = by
    setOpen(true)
  }
  const hide = () => {
    cancelClose()
    pendingFocus.current = null
    setOpen(false)
  }
  const focusRow = () => {
    quiet.current = true
    button.current?.focus()
    quiet.current = false
  }
  const closeWithFocus = () => {
    if (menu.current?.contains(document.activeElement)) focusRow()
    hide()
  }
  const move = (to: 'first' | 'last') => focusMenuItem(menu.current, to)

  // a key press opened it: the item to focus exists only once the menu is drawn
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the menu appears
  useEffect(() => {
    if (!open || !pendingFocus.current) return
    const to = pendingFocus.current
    pendingFocus.current = null
    move(to)
  }, [open])

  // Escape closes it from anywhere (a mouse-opened menu has no focus inside), a press outside closes it, and unmount clears the timer
  // biome-ignore lint/correctness/useExhaustiveDependencies: hide and focusRow only touch refs and the setter
  useEffect(() => {
    if (!open) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation() // closes the menu only, never the keymap's Close behind it
      const inside = !!wrap.current?.contains(document.activeElement)
      hide()
      if (inside) focusRow()
    }
    const onDown = (e: globalThis.PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) hide()
    }
    // Focus landing anywhere outside closes it too. The wrap's blur only fires when focus was inside, and a hover or a tap that
    // WebKit does not focus leaves focus on the page.
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof Node && !wrap.current?.contains(e.target)) hide()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [open])
  useEffect(() => () => clearTimeout(timer.current), [])

  const onEnter = (e: PointerEvent) => {
    if (e.pointerType === 'mouse') show('hover')
  }
  const onLeave = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse' || opener.current === 'key') return
    cancelClose()
    timer.current = setTimeout(closeWithFocus, UTILITY_GRACE_MS)
  }
  const onRowFocus = () => {
    if (quiet.current) return
    let visible = true
    try {
      visible = button.current?.matches(':focus-visible') ?? true
    } catch {}
    if (visible) show('key')
  }
  const onRowClick = (e: MouseEvent<HTMLButtonElement>) => {
    const fromKey = e.detail === 0 && keyPress.current
    keyPress.current = false
    if (fromKey) {
      // Enter or Space on the row: open and step in, or step in when it is open already
      if (open) move('first')
      else {
        pendingFocus.current = 'first'
        show('key')
      }
    } else if (!open) show('click')
    // a click on a menu a hover did not open closes it (a tap, or a screen reader's activation that sent no pointer event)
    else if (opener.current !== 'hover') hide()
  }
  const onRowKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') keyPress.current = true
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    pendingFocus.current = null
    if (open) move(e.key === 'ArrowDown' ? 'first' : 'last')
    else {
      pendingFocus.current = e.key === 'ArrowDown' ? 'first' : 'last'
      show('key')
    }
  }
  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape') return menuNavigation(e)
    e.preventDefault()
    e.stopPropagation()
    hide()
    focusRow()
  }
  const onBlur = (e: { relatedTarget: EventTarget | null }) => {
    if (!wrap.current?.contains(e.relatedTarget as Node | null)) hide()
  }

  const item = 'flex min-h-11 w-full items-center gap-3 rounded-button px-2.5 text-sm outline-offset-[-2px]'
  const cls = ({ isActive }: { isActive: boolean }) =>
    cn(
      item,
      'transition-colors duration-[var(--dur-1)] ease-talos focus-visible:bg-chrome-hover',
      isActive ? 'bg-chrome-active font-semibold text-on-chrome' : 'text-on-chrome-2 hover:bg-chrome-hover',
    )
  const slot = 'grid size-7 shrink-0 place-items-center'
  const row = (to: string, label: string, icon: ReactNode, extra?: ReactNode, testid?: string) => (
    <NavLink
      key={to}
      to={to}
      role="menuitem"
      tabIndex={-1}
      className={cls}
      onClick={closeWithFocus}
      {...(testid ? { 'data-testid': testid } : {})}
    >
      <span className={slot}>{icon}</span>
      {label}
      {extra}
    </NavLink>
  )

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the pointer handlers only keep the hover grace for the button and its menu
    <div ref={wrap} className="relative" onPointerEnter={onEnter} onPointerLeave={onLeave} onBlur={onBlur}>
      <button
        ref={button}
        type="button"
        data-testid="utility-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? 'utility-menu' : undefined}
        {...(collapsed ? { title: 'Settings' } : {})}
        // A pick removes the menu under a resting pointer; the browser then takes the pointer to be over the parent, so the move
        // onto the row is no "enter" of the wrap. A mouse move over the closed row opens it all the same.
        onPointerMove={(e) => {
          if (!open && e.pointerType === 'mouse') show('hover')
        }}
        onFocus={onRowFocus}
        onBlur={() => {
          keyPress.current = false
        }}
        onClick={onRowClick}
        onKeyDown={onRowKey}
        className={cn(
          'relative flex min-h-11 w-full items-center rounded-button text-sm transition-colors duration-[var(--dur-1)] ease-talos',
          collapsed ? 'justify-center px-0' : 'gap-3 px-2.5',
          active ? 'bg-chrome-active font-semibold text-on-chrome' : 'text-on-chrome-2 hover:bg-chrome-hover',
        )}
      >
        <span className={slot}>
          <GreekIcon name="settings" size={iconPx} />
        </span>
        {collapsed ? <span className="sr-only">Settings</span> : 'Settings'}
        {active && active !== 'Settings' && <span className="sr-only">{`, now in ${active}`}</span>}
        {!collapsed && <IconChevronUp width={16} height={16} className="ml-auto opacity-70" />}
        {/* after the words, so the button reads "Settings, Inbox needs you"; drawn at the icon's corner */}
        {dot && (
          <span
            data-testid="utility-dot"
            role="img"
            aria-label={dot}
            className={cn(
              'absolute top-1.5 size-2.5 rounded-pill bg-danger shadow-[0_0_0_2px_var(--chrome)]',
              collapsed ? 'left-1/2 ml-2' : 'left-[1.9rem]',
            )}
          />
        )}
      </button>
      {open && (
        <div
          className={cn(
            `absolute ${OVERLAY_LAYER}`,
            // a padded edge instead of a margin: the pointer crossing it is still over this box
            collapsed ? 'bottom-0 left-full w-64 pl-4' : 'right-0 bottom-full left-0 pb-1.5',
          )}
        >
          <div
            ref={menu}
            id="utility-menu"
            role="menu"
            aria-label="Settings and more"
            onKeyDown={onMenuKey}
            className="max-h-[calc(100vh-6rem)] overflow-y-auto rounded-card border border-chrome-line bg-chrome p-1.5 shadow-lg"
          >
            {row(
              '/t/inbox',
              'Inbox',
              <ThreadIcon id="inbox" icon={inbox?.icon} color={inbox?.color} size={28} framed />,
              inboxUnread > 0 && (
                <span
                  data-testid="sidebar-count"
                  role="img"
                  aria-label={`${inboxUnread} unread`}
                  className="ml-auto min-w-5 rounded-pill bg-accent px-1.5 text-center font-mono text-xs leading-5 text-on-accent"
                >
                  {inboxUnread > 99 ? '99+' : inboxUnread}
                </span>
              ),
            )}
            {row(
              '/schedules',
              'Schedules',
              <TileGlyph glyph="hourglass" size={iconPx} />,
              <ScheduleDotInItem on={schedulesDot} />,
            )}
            {row('/memory', 'Nyx', <GreekIcon name="nyx" size={iconPx} />)}
            {filesOn && row('/files', THREAD_FILES_TITLE, <GreekIcon name="files" size={iconPx} />)}
            {/* The agent's terminal: a native view in the Mac app; in a browser and on the phone the read-only view, once the Mac lists it. */}
            {(getShell() || termViewListed) &&
              row('/terminal', 'Terminal', <GreekIcon name="terminal" size={iconPx} />)}
            {/* The agent's own browser on the Mac, once the Mac lists it; a computer with room for the pane column opens it as a pane instead. */}
            {browserListed &&
              !panesWide &&
              row('/browser', 'Browser', <IconBrowser width={iconPx} height={iconPx} />, undefined, 'nav-browser')}
            {bugPlacement() === 'b' && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                data-testid="bug-button"
                data-no-capture=""
                // Keep the current focus until click. WebKit may blur it without focusing this button on mouse down.
                onMouseDown={(e) => {
                  if (e.button === 0) e.preventDefault()
                }}
                onClick={() => {
                  closeWithFocus()
                  void openBugReport()
                }}
                className={cn(cls({ isActive: false }))}
              >
                <span className={slot}>
                  <GreekIcon name="bug" size={iconPx} />
                </span>
                {BUG_LABEL}
              </button>
            )}
            {row('/settings', 'Settings', <GreekIcon name="settings" size={iconPx} />)}
          </div>
        </div>
      )}
    </div>
  )
}

/** The Schedules item keeps its own "needs a look" dot inside the opened menu. */
function ScheduleDotInItem({ on }: { on: boolean }) {
  if (!on) return null
  return (
    <span
      data-testid="schedules-dot"
      role="img"
      aria-label="Needs a look"
      className="ml-auto size-2.5 rounded-pill bg-danger"
    />
  )
}
