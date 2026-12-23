// The Cmd+K palette (and the Cmd+J Needs-you list, which is the same box with another list). One component for the desktop dialog and the
// phone's full-screen sheet. It only ever OPENS things: a Needs-you card opens at /card/:id, and the answer is that card's own buttons.

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useLocation, useMatch, useNavigate } from 'react-router'
import { useStore } from 'zustand'
import { useDeviceKeymap } from '../../lib/deviceKeymap.ts'
import { isMacPlatform, type KeyEntry } from '../../lib/keymap.ts'
import { noteOpen } from '../../lib/threadOpens.ts'
import { cn } from '../../ui/cn.ts'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  ESCAPE_BOX,
  isImeKey,
  keepEscapeInBox,
  searchBoxKeys,
} from '../../ui/index.ts'
import { openBugReport } from '../bugreport/store.ts'
import { useAwaitingOwner } from '../cards/useAwaitingOwner.ts'
import { sdkMainControls } from '../session/logic.ts'
import { useSessionController } from '../session/store.ts'
import { ThreadEditor } from '../threads/manage/ThreadEditor.tsx'
import { useVisibleThreads } from '../threads/useThreads.ts'
import { type ActionCtx, runAction } from './actions.ts'
import { paletteAllowed } from './allowed.ts'
import { buildItems, type PaletteItem } from './items.ts'
import { backPage, openPage, ROOT_VIEW, returnFocusTarget, usePalette } from './store.ts'
import { swallowEnterUntilKeyUp } from './swallow.ts'
import { PALETTE_TEXT } from './text.ts'
import { useLook } from './useLook.ts'
import { useSlashCommands } from './useSlashCommands.ts'

/** The visible way back out of a page (Backspace on an empty box does the same). */
function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="min-h-11 self-start px-3 text-sm font-medium text-text-2 underline focus-visible:outline-2 focus-visible:outline-focus"
    >
      {PALETTE_TEXT.back}
    </button>
  )
}

export function Palette({
  phone = false,
  macApp = false,
  mac = isMacPlatform(),
  keymap: providedKeymap,
  hasSession = false,
  hasSidebar = true,
  ctx = {},
}: {
  phone?: boolean
  macApp?: boolean
  /** Mac glyphs (⌘K) rather than Ctrl+K. */
  mac?: boolean
  keymap?: readonly KeyEntry[]
  hasSession?: boolean
  hasSidebar?: boolean
  /** What Shell owns: the Session panel, the sidebar. */
  ctx?: Partial<Pick<ActionCtx, 'toggleSession' | 'toggleSidebar'>>
}) {
  const device = useDeviceKeymap()
  const keymap = providedKeymap ?? device.keymap
  const mode = usePalette((s) => s.mode)
  const close = usePalette((s) => s.close)
  const nav = useNavigate()
  const { pathname } = useLocation()
  // the thread on screen, if any: Search this thread and slash commands follow it
  const onThread = useMatch('/t/:thread')?.params.thread ?? null
  const threads = useVisibleThreads()
  const cards = useAwaitingOwner()
  const ctl = useSessionController()
  const inventory = useStore(ctl.store, (s) => s.inventory)
  const modOnline = useStore(ctl.store, (s) => s.modOnline)
  const ownSession = onThread !== null && ctl.ownSession(onThread)
  // a thread with its own session lists that session's commands (the composer picker's rule), not Main's
  const threadInv = useStore(ctl.store, () => (onThread !== null ? ctl.threadInventory(onThread) : undefined))
  const mainControls = useStore(ctl.store, (s) => sdkMainControls(s.state)) && !ownSession
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [note, setNote] = useState('')
  const [view, setView] = useState(ROOT_VIEW)
  const { look, applyLook } = useLook(setNote)
  const listId = useId()
  // which opening is on screen, and which opening has a command in flight: a second pick waits, a late answer from another opening is dropped
  const opening = useRef(0)
  const pendingFor = useRef<number | null>(null)
  // set by an arrow key only: a pointer hover moves the highlight without scrolling the list under the pointer
  const reveal = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)

  // A new route ends it: an opened card or thread is on screen, the box is not.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a route change closes it
  useEffect(() => close(), [pathname])
  // biome-ignore lint/correctness/useExhaustiveDependencies: every opening starts blank
  useEffect(() => {
    setQuery('')
    setActive(0)
    setNote('')
    opening.current += 1
    setView(ROOT_VIEW)
  }, [mode])

  const commands = useSlashCommands({ query, ownSession, threadInv, inventory, modOnline, mainControls })
  const items = useMemo(
    () =>
      mode === 'palette' || mode === 'needs'
        ? buildItems({
            mode,
            query,
            keymap,
            macApp,
            mac,
            showKeys: !phone,
            threads: threads.map((t) => ({ id: t.id, name: t.name })),
            cards,
            currentThreadId: onThread,
            commands,
            hasSession,
            hasSidebar,
            phone,
            page: view.page,
            look,
          })
        : [],
    [mode, query, keymap, macApp, mac, phone, threads, cards, onThread, commands, hasSession, hasSidebar, view, look],
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query starts at the top
  useEffect(() => setActive(0), [query])

  // keyboard highlight: bring it to the nearest visible edge (the slash picker's rule); focus stays in the input
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on an arrow-key move only
  useEffect(() => {
    if (!reveal.current) return
    reveal.current = false
    document.getElementById(`${listId}-${Math.min(active, items.length - 1)}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  const run = (it: PaletteItem | undefined, viaKey = false) => {
    if (!it) return
    const r = it.run
    if (r.type === 'page') {
      setView((v) => openPage(v, r.page, query))
      setQuery('')
      setActive(0) // an empty box does not change, so the [query] effect would not reset the highlight
      return
    }
    if (r.type === 'look') return applyLook(r.set)
    if (r.type === 'slash') {
      if (!onThread) return
      if (it.disabled) return void setNote(`${it.hint ?? ''}.`) // say why, send nothing
      if (viaKey) swallowEnterUntilKeyUp()
      const mine = opening.current
      if (pendingFor.current === mine) return // a second click or Enter while it is still sending
      pendingFor.current = mine
      const args = query.trim().split(/\s+/).slice(1).join(' ')
      setNote('Sending…')
      void (async () => {
        try {
          const o = await ctl.runPalette(onThread, { source: r.cmd.source, name: r.cmd.name, args })
          if (opening.current !== mine) return // another opening is on screen now
          // a command that needs an argument (/model, /effort): keep typing instead of failing
          if (o.kind === 'error' && o.local && o.code === 'args_invalid' && !args) {
            setQuery(`/${r.cmd.name} `)
            setNote(o.text) // the composer's hint says what to type
            inputRef.current?.focus() // a mouse pick left focus on the row
            return
          }
          setNote(o.text)
        } catch {
          if (opening.current === mine) setNote(PALETTE_TEXT.runFailed)
        } finally {
          if (pendingFor.current === mine) pendingFor.current = null
        }
      })()
      return
    }
    // A palette item that opens another box (New thread, the Needs-you list) swaps the mode and keeps where focus goes back to.
    if (r.type === 'act' && r.act.kind === 'ui' && (r.act.name === 'newThread' || r.act.name === 'needs'))
      return void usePalette.getState().open(r.act.name === 'needs' ? 'needs' : 'new')
    // Something ran: focus is not sent back to the old button (the key that ran it must not land there), and a held Enter stops here.
    if (viaKey) swallowEnterUntilKeyUp()
    usePalette.setState({ returnTo: null })
    if (r.type === 'card') {
      noteOpen(`/card/${r.id}`)
      return void nav(`/card/${r.id}`) // OPEN only
    }
    if (r.type === 'search') return void nav(`/search?q=${encodeURIComponent(r.q)}`)
    close() // the box goes first, so a toggled panel or a sidebar fold does not happen under it
    runAction(r.act, {
      nav,
      threads,
      currentThreadId: onThread,
      topCardId: cards[0]?.id ?? null,
      togglePalette: (m) => {
        usePalette.getState().open(m)
        return true
      },
      toggleSession: ctx.toggleSession ?? (() => false),
      toggleSidebar: ctx.toggleSidebar ?? (() => {}),
      closeDetail: close,
      openBugReport: () => void openBugReport(),
    })
  }

  // Escape: text clears first, an empty box closes (ui/keys.ts); a held, modified or input-method Esc closes nothing
  const goBack = () => {
    const back = backPage(view)
    setView(back.view)
    setQuery(back.query)
    setActive(0)
    inputRef.current?.focus() // the Back button must not strand focus
  }
  const escKeys = searchBoxKeys({ value: query, onClear: () => setQuery(''), onClose: close })
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isImeKey(e.nativeEvent) || e.keyCode === 229) return // an input method is still choosing
    if (e.key === 'Escape') return escKeys(e)
    // Backspace on an empty box goes back one page, and the query typed before it comes back
    if (e.key === 'Backspace' && query === '' && view.parents.length > 0) {
      e.preventDefault()
      return goBack()
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (items.length === 0) return
      reveal.current = true
      setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (e.repeat) return // a held Enter opens at most one thing
      run(items[Math.min(active, items.length - 1)], true)
    }
  }

  // a direct usePalette.open() cannot bypass the pointer rule
  if (!paletteAllowed()) return null
  if (mode === 'new')
    return (
      <ThreadEditor
        open
        onOpenChange={(o) => !o && close()}
        onCreated={(id) => {
          close()
          nav(`/t/${id}`)
        }}
      />
    )
  const needs = mode === 'needs'
  return (
    <Dialog open={mode === 'palette' || needs} onOpenChange={(o) => !o && close()}>
      <DialogContent
        aria-describedby={undefined}
        onEscapeKeyDown={keepEscapeInBox}
        data-palette=""
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          returnFocusTarget()?.focus()
        }}
        className={cn(
          'flex flex-col gap-2 p-3',
          phone
            ? 'top-0 left-0 h-dvh max-h-none w-screen translate-x-0 translate-y-0 rounded-none border-0'
            : 'top-[12%] max-h-[70dvh] w-[min(92vw,36rem)] -translate-y-0',
        )}
      >
        <DialogTitle className="sr-only">{PALETTE_TEXT.title}</DialogTitle>
        {/* always there: Esc, a click outside and this button all close it */}
        <button
          type="button"
          aria-label={PALETTE_TEXT.close}
          onClick={close}
          className="min-h-11 self-end px-3 text-sm font-medium text-text-2 underline focus-visible:outline-2 focus-visible:outline-focus"
        >
          {PALETTE_TEXT.close}
        </button>
        {view.parents.length > 0 && <BackButton onClick={goBack} />}
        <input
          ref={inputRef}
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-label={needs ? PALETTE_TEXT.needsPlaceholder : PALETTE_TEXT.placeholder}
          aria-activedescendant={items.length > 0 ? `${listId}-${Math.min(active, items.length - 1)}` : undefined}
          placeholder={needs ? PALETTE_TEXT.needsPlaceholder : PALETTE_TEXT.placeholder}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          {...ESCAPE_BOX}
          enterKeyHint="go"
          className="min-h-11 w-full rounded-button border border-line bg-surface px-3 text-md text-text placeholder:text-text-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        />
        <div
          role="listbox"
          id={listId}
          aria-label={needs ? PALETTE_TEXT.needsGroup : PALETTE_TEXT.title}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          {items.map((it, n) => (
            <div
              key={it.id}
              id={`${listId}-${n}`}
              role="option"
              tabIndex={-1}
              aria-selected={n === Math.min(active, items.length - 1)}
              onPointerDown={(e) => e.preventDefault()} // a click on a row keeps focus in the box (the slash picker's rule)
              onMouseMove={() => setActive(n)}
              onClick={() => run(it)}
              aria-disabled={it.disabled ? true : undefined}
              onKeyDown={() => {}}
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-button px-3 text-sm aria-selected:bg-surface-2"
            >
              <span className="min-w-0 flex-1 truncate">{it.label}</span>
              {it.hint && <span className="shrink-0 text-xs text-text-2">{it.hint}</span>}
              {it.shortcut && (
                <kbd className="shrink-0 rounded-button border border-line px-1.5 font-mono text-xs text-text-2">
                  {it.shortcut}
                </kbd>
              )}
            </div>
          ))}
          {items.length === 0 && (
            <p role="status" className="m-0 px-3 py-3 text-sm text-text-2">
              {needs ? PALETTE_TEXT.nothingNeeds : PALETTE_TEXT.nothing}
            </p>
          )}
        </div>
        {note && (
          <p role="status" className="m-0 px-1 text-sm text-text-2">
            {note}
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
}
