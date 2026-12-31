// Ported from t3code apps/web/src/components/chat/AssistantSelectionToolbar.tsx, commit afc9ff500, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Messages use the reply menu on touch screens. Documents have a separate action at the edge of the screen.
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { readClientPlatform } from '../../lib/clientPlatform.ts'
import { isImeKey } from '../../ui/keys.ts'
import { type ReplyTarget, useComposerStore } from '../composer/composerStore.ts'
import type { TerminalQuote } from '../composer/terminalQuote.ts'
import { BLOCK_TAGS, SKIP } from '../find/matches.ts'
import { hintUsed } from '../hints/hints.ts'
import { documentQuote } from './documentQuote.ts'
import { focusBox, quoteOf } from './quote.ts'

/** Between the button and the words, and between the button and the window's edge. */
const GAP = 6
const MARGIN = 8

/** Chat messages use their own menu on a phone or tablet. */
export const quotesAtSelection = () => readClientPlatform() === 'desktop'

/** The selected words of a message: a mouse let go below the last line also selects the time and the buttons there. */
function wordsOf(range: Range): string {
  const part = range.cloneContents()
  for (const el of part.querySelectorAll(SKIP)) el.remove()
  for (const el of part.querySelectorAll([...BLOCK_TAGS, 'br'].join())) {
    el.before(' ')
    el.after(' ')
  }
  return part.textContent ?? ''
}

type Shown = {
  target: ReplyTarget | TerminalQuote
  left: number
  top: number
  bottom: number
  dialog: HTMLElement | null
}

function messageQuote(from: Element, range: Range): ReplyTarget | null {
  const row = from.closest<HTMLElement>('[data-quote-author]')
  const id = row?.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId
  if (!row || !id || !row.contains(range.endContainer)) return null
  const excerpt = quoteOf(wordsOf(range))
  return excerpt ? { id, author: row.dataset.quoteAuthor === 'owner' ? 'owner' : 'agent', excerpt } : null
}

function readShown(list: HTMLElement, desktop: boolean): Shown | null {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return null
  const range = sel.getRangeAt(0)
  const start = range.startContainer
  const from = start instanceof Element ? start : start.parentElement
  if (!from || !list.contains(range.commonAncestorContainer) || from.closest(SKIP)) return null
  const doc = from.closest<HTMLElement>('[data-ask-document]')
  const target = doc ? documentQuote(doc, range) : desktop && messageQuote(from, range)
  if (!target) return null
  const dialog = doc?.closest<HTMLElement>('[role="dialog"]') ?? null
  const view = (dialog ?? list).getBoundingClientRect()
  const top = Math.max(0, view.top)
  const bottom = Math.min(window.innerHeight, view.bottom)
  let first: DOMRect | undefined
  let high = bottom
  let low = top
  for (const rect of Array.from(range.getClientRects())) {
    if (!rect.width || rect.bottom <= top || rect.top >= bottom || rect.right <= view.left || rect.left >= view.right)
      continue
    first ??= rect
    high = Math.min(high, rect.top)
    low = Math.max(low, rect.bottom)
  }
  if (!first) return null
  return {
    target,
    dialog,
    left: Math.max(view.left, first.left),
    top: Math.max(top, high),
    bottom: Math.min(bottom, low),
  }
}

type Props = { listRef: RefObject<HTMLElement | null> } & (
  | { threadId: string; onDocument?: never }
  | { threadId?: never; onDocument: (quote: TerminalQuote) => void }
)

export function QuoteSelection({ threadId, listRef, onDocument }: Props) {
  const desktop = quotesAtSelection()
  const [shown, setShown] = useState<Shown | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const cameFrom = useRef<HTMLElement | null>(null) // where the focus was when Tab took it to the button

  // Before paint: above the words, below them when the window has no room above.
  useLayoutEffect(() => {
    const el = button.current
    if (!el || !shown) return
    if (!desktop) {
      const nearBottom = shown.top + shown.bottom > window.innerHeight
      el.style.top = nearBottom ? 'calc(env(safe-area-inset-top) + 8px)' : 'auto'
      el.style.bottom = nearBottom ? 'auto' : 'calc(env(safe-area-inset-bottom) + 8px)'
      return
    }
    const above = shown.top - GAP - el.offsetHeight
    const limit = window.innerHeight - MARGIN - el.offsetHeight
    el.style.top = `${above >= MARGIN ? above : Math.min(limit, shown.bottom + GAP)}px`
    el.style.left = `${Math.max(MARGIN, Math.min(shown.left, window.innerWidth - MARGIN - el.offsetWidth))}px`
  }, [shown, desktop])

  useEffect(() => {
    let pressed = false // the mouse is down: the words are still being chosen
    let quiet = false // put away: only a new press or key brings it back
    let frame = 0
    const onButton = (t: EventTarget | null) => t instanceof Node && button.current?.contains(t) === true
    const hide = () => {
      cancelAnimationFrame(frame)
      setShown(null)
    }
    const putAway = () => {
      quiet = true
      hide()
    }
    const look = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!pressed && !quiet) setShown(listRef.current && readShown(listRef.current, desktop))
      })
    }
    const onSelection = () => {
      if (onButton(document.activeElement)) return
      if (pressed) hide()
      else look()
    }
    const onMenu = () => {
      pressed = false // the browser's own menu may keep the release to itself
      if (desktop) putAway()
      else look()
    }
    const onDown = (e: PointerEvent) => {
      if (onButton(e.target)) return
      pressed = e.button === 0
      // a press on a control, such as the message's "...", chooses no words
      quiet = !pressed || (e.target instanceof Element && e.target.closest('button, [role=button]') !== null)
      hide()
    }
    const onUp = () => {
      if (!pressed) return
      pressed = false
      look()
    }
    const onScroll = (e: Event) => {
      // the list, or a wide code block or table in it; a list that moves under a held mouse is still the same choosing
      if (!pressed && e.target instanceof Node && listRef.current?.contains(e.target)) {
        if (desktop) putAway()
        else look()
      }
    }
    const onFocus = (e: FocusEvent) => {
      if (!pressed && button.current && !onButton(e.target)) putAway()
    }
    const onKey = (e: KeyboardEvent) => {
      if (isImeKey(e)) return
      const el = button.current
      const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
      if (!el) {
        if (e.key !== 'Escape') quiet = false
      } else if (e.key === 'Escape' && plain) {
        e.preventDefault()
        e.stopPropagation()
        if (onButton(e.target)) cameFrom.current?.focus({ preventScroll: true })
        putAway()
      } else if (e.key === 'Tab' && onButton(e.target)) {
        cameFrom.current?.focus({ preventScroll: true }) // the browser's own Tab goes on from there
      } else if (e.key === 'Tab' && plain) {
        e.preventDefault()
        cameFrom.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        el.focus({ preventScroll: true })
      }
    }
    document.addEventListener('selectionchange', onSelection)
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onUp, true)
    document.addEventListener('contextmenu', onMenu, true)
    document.addEventListener('scroll', onScroll, true)
    document.addEventListener('focusin', onFocus)
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', putAway)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange', onSelection)
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onUp, true)
      document.removeEventListener('contextmenu', onMenu, true)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('focusin', onFocus)
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', putAway)
    }
  }, [listRef, desktop])

  // choosing words is the use: no hint for it from now on
  useEffect(() => {
    if (shown && 'author' in shown.target) hintUsed('quote')
  }, [shown])

  if (!shown) return null
  const target = shown.target
  const asking = !('author' in target)
  return createPortal(
    <button
      ref={button}
      type="button"
      data-testid={asking ? 'ask-at-selection' : 'quote-at-selection'}
      onPointerDown={(e) => e.preventDefault()} // the words stay selected and the focus stays where it is
      onClick={() => {
        if ('author' in target) {
          if (!threadId) return
          useComposerStore.getState().setReplyTo(threadId, target)
        } else if (onDocument) onDocument(target)
        else useComposerStore.getState().addQuotes(threadId, [target])
        window.getSelection()?.removeAllRanges()
        setShown(null)
        if (!threadId) return
        if (shown.dialog) {
          shown.dialog.querySelector<HTMLButtonElement>('[data-document-close]')?.click()
          if (desktop) requestAnimationFrame(focusBox)
        } else if (desktop) focusBox()
      }}
      style={desktop ? undefined : { left: '50%', transform: 'translateX(-50%)' }}
      className="fixed z-30 min-h-8 pointer-coarse:min-h-11 select-none rounded-button border border-chrome-line bg-chrome px-3 text-sm font-semibold text-on-chrome hover:bg-chrome-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
    >
      {asking ? 'Ask about this' : 'Quote'}
    </button>,
    shown.dialog ?? document.body,
  )
}
