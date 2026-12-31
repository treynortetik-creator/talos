// Entry points to thread settings: the "..." menu in a thread's header (it opens the thread's Overview page, overview/), and
// "New thread".
import type { ThreadT } from '@talos-app/protocol'
import { Moon } from 'lucide-react'
import { type RefObject, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { cycleChatWidth } from '../../lib/chatWidth.ts'
import { cn } from '../../ui/cn.ts'
import {
  IconBook,
  IconBug,
  IconMore,
  IconPlus,
  IconSettings,
  IconTerminal,
  IconTurnOutline,
  IconUser,
} from '../../ui/icons.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover.tsx'
import { openBugReport } from '../bugreport/store.ts'
import { CURTAIN_LINE, CURTAIN_TITLE, useTraceId } from '../curtain/entry.tsx'
import { SENT_TEXT } from '../files/sentLogic.ts'
import { usePaneMenuItems } from '../panes/Panes.tsx'
import { usePhonePanel } from '../phone/phoneStore.ts'
import { CurtainSheet, ThreadEditor } from '../registry.ts'
import { SESSION_DETAILS_TITLE } from '../thread-sessions/SessionStatus.tsx'
import { IconChatWidth, useChatWidthLabel } from './ChatWidthButton.tsx'
import { useThreadLimit } from './manage/threadLimit.ts'
import { focusMenuItem, menuNavigation } from './menu-navigation.ts'
import { NEW_THREAD_PATH } from './newThread.ts'
import { overviewPath, useLegacySettingsLink } from './overview/paths.ts'
import { SleepItem } from './sleep.tsx'
import { SIDE_CHAT, useCanStartSideChat, useSideChatPage } from './subThreads.ts'
import { usePermissionMenu } from './ThreadPermissions.tsx'

/**
 * The create sheet has no Radix trigger, so on close focus would fall to the page. This hands it back to the button that
 * opened the sheet, when that button is still on screen.
 */
const backTo = (btn: RefObject<HTMLButtonElement | null>) => (e: Event) => {
  if (!btn.current?.isConnected) return
  e.preventDefault()
  btn.current.focus()
}

export const THREAD_MENU_TEXT = {
  trigger: 'Thread menu',
  settings: 'Thread settings',
  bug: 'Report a bug',
  turns: 'Browse turns',
} as const

/**
 * The "..." in a thread's header: a small menu with the thread's Overview and settings page and the bug reporter (which was only in Help
 * and the palette, where the owner did not find it). The reporter takes its picture once the menu has closed.
 */
export function ThreadSettings({
  thread,
  paneRows = false,
  widthRow = false,
  onLibrary = null,
  onSession = null,
  onBrowseTurns = null,
}: {
  thread: ThreadT
  paneRows?: boolean
  /** The header had no room for these: they are rows here instead (headerFold.ts). */
  widthRow?: boolean
  onLibrary?: (() => void) | null
  /** Opens what the thread's own session is doing, while the header has no room for its pill. */
  onSession?: (() => void) | null
  onBrowseTurns?: (() => void) | null
}) {
  const widthLabel = useChatWidthLabel()
  const [sideChat, setSideChat] = useState(false)
  const canStartSideChat = useCanStartSideChat(thread)
  const sidePage = useSideChatPage(thread)
  const panes = usePaneMenuItems(thread.id)
  const nav = useNavigate()
  const [menu, setMenu] = useState(false)
  const [curtain, setCurtain] = useState(false)
  const traceId = useTraceId(thread.id)
  const btn = useRef<HTMLButtonElement>(null)
  const permissions = usePermissionMenu(thread, () => setMenu(false), undefined, backTo(btn))
  const list = useRef<HTMLDivElement>(null)
  useLegacySettingsLink(thread.id)
  const item = 'flex min-h-11 w-full items-center gap-2.5 rounded-button px-3 text-left text-sm hover:bg-surface-2'
  return (
    <>
      <Popover open={menu} onOpenChange={setMenu}>
        <PopoverTrigger asChild>
          <button
            ref={btn}
            type="button"
            aria-label={THREAD_MENU_TEXT.trigger}
            aria-haspopup="menu"
            data-testid="thread-settings-trigger"
            data-thread-menu
            className="grid size-11 place-items-center rounded-pill hover:bg-surface-2"
          >
            <IconMore />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="max-h-[var(--radix-popover-content-available-height)] w-72 overflow-y-auto p-1"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            focusMenuItem(list.current, 'first')
          }}
        >
          <div
            ref={list}
            role="menu"
            aria-label={THREAD_MENU_TEXT.trigger}
            onKeyDown={(e) => menuNavigation(e, () => setMenu(false))}
          >
            <button
              type="button"
              role="menuitem"
              data-testid="thread-settings-open"
              className={item}
              onClick={() => {
                setMenu(false)
                nav(overviewPath(thread.id))
              }}
            >
              <IconSettings width={18} height={18} aria-hidden="true" />
              {THREAD_MENU_TEXT.settings}
            </button>
            {permissions.item(item)}
            {canStartSideChat && (
              <button
                type="button"
                role="menuitem"
                className={item}
                onClick={() => {
                  setMenu(false)
                  if (sidePage) nav(sidePage)
                  else setSideChat(true)
                }}
              >
                <IconPlus width={18} height={18} aria-hidden="true" />
                {SIDE_CHAT}
              </button>
            )}
            <SleepItem
              thread={thread}
              role="menuitem"
              icon={<Moon size={18} strokeWidth={1.75} aria-hidden="true" />}
              className={cn(item, 'disabled:opacity-50')}
              onDone={(ok) => ok && setMenu(false)}
            />
            {/* the header had no room to show the panes by name: they are here */}
            {paneRows &&
              panes.map((p) => (
                <button
                  key={p.pane}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={p.on}
                  data-testid={`thread-menu-pane-${p.pane}`}
                  className={item}
                  onClick={() => {
                    setMenu(false)
                    p.toggle()
                  }}
                >
                  {p.pane === 'library' ? (
                    <IconBook width={18} height={18} aria-hidden="true" />
                  ) : (
                    <IconTerminal width={18} height={18} aria-hidden="true" />
                  )}
                  {p.label}
                </button>
              ))}
            {onSession && (
              <button
                type="button"
                role="menuitem"
                data-testid="thread-menu-session"
                className={item}
                onClick={() => {
                  setMenu(false)
                  onSession()
                }}
              >
                <IconUser width={18} height={18} aria-hidden="true" />
                {SESSION_DETAILS_TITLE}
              </button>
            )}
            {onLibrary && (
              <button
                type="button"
                role="menuitem"
                data-testid="thread-menu-library"
                className={item}
                onClick={() => {
                  setMenu(false)
                  onLibrary()
                }}
              >
                <IconBook width={18} height={18} aria-hidden="true" />
                {SENT_TEXT.title}
              </button>
            )}
            {onBrowseTurns && (
              <button
                type="button"
                role="menuitem"
                data-testid="thread-menu-turns"
                className={item}
                onClick={() => {
                  setMenu(false)
                  onBrowseTurns()
                }}
              >
                <IconTurnOutline width={18} height={18} aria-hidden="true" />
                {THREAD_MENU_TEXT.turns}
              </button>
            )}
            {widthRow && (
              <button
                type="button"
                role="menuitem"
                data-testid="thread-menu-chat-width"
                aria-label={widthLabel.change}
                className={item}
                onClick={() => {
                  setMenu(false)
                  cycleChatWidth()
                }}
              >
                <IconChatWidth size={18} />
                {widthLabel.now}
              </button>
            )}
            {/* an SDK thread keeps a trace of what its session did, and Main one for all the threads it answers */}
            {traceId !== undefined && (
              <button
                type="button"
                role="menuitem"
                data-testid="thread-menu-curtain"
                className={item}
                onClick={() => {
                  setMenu(false)
                  setCurtain(true)
                }}
              >
                <IconBook width={18} height={18} aria-hidden="true" className="shrink-0" />
                <span className="min-w-0 py-1">
                  <span className="block">{CURTAIN_TITLE}</span>
                  <span className="block text-xs text-text-2">{CURTAIN_LINE}</span>
                </span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              data-testid="thread-menu-bug"
              className={item}
              onClick={() => {
                setMenu(false)
                // after the menu is gone, so it is not in the picture
                void openBugReport()
              }}
            >
              <IconBug width={18} height={18} aria-hidden="true" />
              {THREAD_MENU_TEXT.bug}
            </button>
          </div>
        </PopoverContent>
      </Popover>
      {permissions.dialog}
      {/* never hidden by a change behind it (the Mac away for a moment): the sheet holds a typed name, and holds its own Start */}
      {sideChat && (
        <ThreadEditor
          key={thread.id}
          parent={thread}
          canStart={canStartSideChat}
          open
          onOpenChange={setSideChat}
          onCreated={(id) => nav(`/t/${id}`)}
          onCloseAutoFocus={backTo(btn)}
        />
      )}
      {curtain && traceId !== undefined && (
        <CurtainSheet
          threadId={traceId}
          chatId={thread.id}
          open={curtain}
          onOpenChange={setCurtain}
          onCloseAutoFocus={backTo(btn)}
        />
      )}
    </>
  )
}

/**
 * "+ New thread": opens an empty thread, which is made when its first message is sent (NewThreadScreen.tsx). `compact` is the
 * icon-only header/sidebar button. With `sheet` the thread is made here and now for a purpose the caller knows, named in the sheet.
 */
export function NewThread({
  compact,
  tone = 'surface',
  className,
  sheet,
}: {
  sheet?: { name: string; onCreated: (id: string) => void }
  compact?: boolean
  tone?: 'surface' | 'chrome'
  className?: string
}) {
  const nav = useNavigate()
  const { pathname } = useLocation()
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  // After a thread is made the caller decides what comes next (often opening it), so focus is left alone then.
  const made = useRef(false)
  const limit = useThreadLimit()
  const hint = limit.full ? `Add a thread. ${limit.note}` : compact ? 'Add a thread' : undefined
  return (
    <>
      <button
        ref={btn}
        type="button"
        data-testid={compact ? 'new-thread' : 'new-thread-bottom'}
        aria-label={compact ? 'Add a thread' : undefined}
        title={hint}
        onClick={() => {
          if (!sheet) {
            usePhonePanel.getState().set(null) // the phone's menu, when + is in it
            // already there: again, so the cursor is back in the message box
            return void nav(NEW_THREAD_PATH, { replace: pathname === NEW_THREAD_PATH })
          }
          made.current = false
          setOpen(true)
        }}
        className={cn(
          'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-button text-sm font-semibold',
          compact ? 'min-w-[min(2.75rem,44px)]' : 'border px-4',
          tone === 'chrome'
            ? 'text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome'
            : 'border-line text-text hover:bg-surface-2',
          className,
        )}
      >
        {/* in the menu, the size of the bell, the magnifier and the pencil beside it */}
        <IconPlus width={tone === 'chrome' ? 18 : 20} height={tone === 'chrome' ? 18 : 20} />
        {!compact && 'New thread'}
      </button>
      {/* only while open: until its code is there it covers the page */}
      {sheet && open && (
        <ThreadEditor
          open={open}
          onOpenChange={setOpen}
          onCreated={(id) => {
            made.current = true
            sheet.onCreated(id)
          }}
          onCloseAutoFocus={(e) => {
            if (!made.current) backTo(btn)(e)
          }}
          defaultName={sheet.name}
        />
      )}
    </>
  )
}
