// Entry points to thread settings: the "..." menu in a thread's header (it opens the thread's Overview page, overview/), and
// "New thread" (the create sheet, manage/ThreadEditor.tsx).
import { SUBTHREADS_FEATURE, type ThreadT, threadSessionsAllowed } from '@talos-app/protocol'
import { type RefObject, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { cn } from '../../ui/cn.ts'
import { IconBook, IconBug, IconMore, IconPlus, IconSettings, IconTerminal } from '../../ui/icons.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover.tsx'
import { TileGlyph } from '../../ui/TileGlyph.tsx'
import { openBugReport } from '../bugreport/store.ts'
import { CURTAIN_TITLE, CurtainSheet } from '../curtain/CurtainSheet.tsx'
import { useTraceId } from '../curtain/entry.tsx'
import { usePaneMenuItems } from '../panes/Panes.tsx'
import { ThreadEditor } from './manage/ThreadEditor.tsx'
import { useThreadLimit } from './manage/threadLimit.ts'
import { focusMenuItem, menuNavigation } from './menu-navigation.ts'
import { overviewPath, useLegacySettingsLink } from './overview/paths.ts'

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
} as const

/**
 * The "..." in a thread's header: a small menu with the thread's Overview and settings page and the bug reporter (which was only in Help
 * and the palette, where the owner did not find it). The reporter takes its picture once the menu has closed.
 */
export function ThreadSettings({ thread, paneRows = false }: { thread: ThreadT; paneRows?: boolean }) {
  const [sideChat, setSideChat] = useState(false)
  const subthreads = useFeature(SUBTHREADS_FEATURE)
  const sessionsOn = useTalos((s) => !!s.config && threadSessionsAllowed(s.config))
  const canStartSideChat =
    subthreads === 'on' && sessionsOn && !thread.parent_id && !thread.archived && thread.kind !== 'system'
  const panes = usePaneMenuItems(thread.id)
  const nav = useNavigate()
  const [menu, setMenu] = useState(false)
  const [curtain, setCurtain] = useState(false)
  const traceId = useTraceId(thread.id)
  const curtainOn = traceId !== undefined
  const btn = useRef<HTMLButtonElement>(null)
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
            className="grid size-11 place-items-center rounded-pill hover:bg-surface-2"
          >
            <IconMore />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="w-56 p-1"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            focusMenuItem(list.current, 'first')
          }}
        >
          <div ref={list} role="menu" aria-label={THREAD_MENU_TEXT.trigger} onKeyDown={menuNavigation}>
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
            {canStartSideChat && (
              <button
                type="button"
                role="menuitem"
                className={item}
                onClick={() => {
                  setMenu(false)
                  setSideChat(true)
                }}
              >
                <IconPlus width={18} height={18} aria-hidden="true" />
                Start a side chat
              </button>
            )}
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
            {/* an SDK thread, and General with SDK Main, keep a trace of what the session did */}
            {curtainOn && (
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
                <IconBook width={18} height={18} aria-hidden="true" />
                {CURTAIN_TITLE}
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
      {canStartSideChat && sideChat && (
        <ThreadEditor
          key={thread.id}
          parent={thread}
          open
          onOpenChange={setSideChat}
          onCreated={(id) => nav(`/t/${id}`)}
          onCloseAutoFocus={backTo(btn)}
        />
      )}
      {traceId !== undefined && (
        <CurtainSheet threadId={traceId} open={curtain} onOpenChange={setCurtain} onCloseAutoFocus={backTo(btn)} />
      )}
    </>
  )
}

/** "+ New thread": opens the sheet in create mode. `compact` is the icon-only header/sidebar button. */
export function NewThread({
  compact,
  tone = 'surface',
  onCreated,
  className,
  defaultName,
}: {
  defaultName?: string
  compact?: boolean
  tone?: 'surface' | 'chrome'
  onCreated?: (id: string) => void
  className?: string
}) {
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
          made.current = false
          setOpen(true)
        }}
        className={cn(
          'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-button text-sm font-semibold',
          compact ? 'min-w-11' : 'border px-4',
          tone === 'chrome'
            ? 'text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome'
            : 'border-line text-text hover:bg-surface-2',
          className,
        )}
      >
        {tone === 'chrome' ? <TileGlyph glyph="plus" /> : <IconPlus width={20} height={20} />}
        {!compact && 'New thread'}
      </button>
      <ThreadEditor
        open={open}
        onOpenChange={setOpen}
        onCreated={(id) => {
          made.current = true
          onCreated?.(id)
        }}
        onCloseAutoFocus={(e) => {
          if (!made.current) backTo(btn)(e)
        }}
        {...(defaultName ? { defaultName } : {})}
      />
    </>
  )
}
