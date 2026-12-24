// Ported from t3code apps/web/src/components/chat/AssistantSelectionToolbar.tsx, commit afc9ff500, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Changes: Quote is the only button; it takes any message the menu can reply to; it stands at the first selected line; a scroll puts it
// away for good; no button on a phone or tablet. Watching the selection and the place follow lib/selectionActions.ts, cut down.
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { readClientPlatform } from '../../lib/clientPlatform.ts'
import { isImeKey } from '../../ui/keys.ts'
import { type ReplyTarget, useComposerStore } from '../composer/composerStore.ts'
import { BLOCK_TAGS, SKIP } from '../find/matches.ts'
import { focusBox, quoteOf } from './quote.ts'

/** Between the button and the words, and between the button and the window's edge. */
const GAP = 6
const MARGIN = 8

/** On a computer the button does the quoting; on a phone or tablet the message's menu does. */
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

type Shown = { target: ReplyTarget; left: number; top: number; bottom: number }

/** What is selected in one message of `list`, and where the part of it on screen is. */
function readShown(list: HTMLElement): Shown | null {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  const start = range.startContainer
  const from = start instanceof Element ? start : start.parentElement
  const row = from?.closest<HTMLElement>('[data-quote-author]')
  const id = row?.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId
  if (!row || !id || !list.contains(row) || !row.contains(range.endContainer)) return null
  if (from?.closest(SKIP)) return null // the time under a message, or the line it answers: not its words
  const excerpt = quoteOf(wordsOf(range))
  if (!excerpt) return null
  const view = list.getBoundingClientRect()
  const lines = Array.from(range.getClientRects()).filter(
    (r) => r.width > 0 && r.bottom > view.top && r.top < view.bottom && r.right > view.left && r.left < view.right,
  )
  const first = lines[0]
  if (!first) return null
  return {
    target: { id, author: row.dataset.quoteAuthor === 'owner' ? 'owner' : 'agent', excerpt },
    left: Math.max(view.left, first.left),
    top: Math.max(view.top, Math.min(...lines.map((r) => r.top))),
    bottom: Math.min(view.bottom, Math.max(...lines.map((r) => r.bottom))),
  }
}

type Props = { threadId: string; listRef: RefObject<HTMLElement | null> }

/** Select words in a message and "Quote" stands just above them; a click puts them in the message box as a quote. */
export function QuoteSelection(p: Props) {
  return quotesAtSelection() ? <QuoteButton {...p} /> : null
}

function QuoteButton({ threadId, listRef }: Props) {
  const [shown, setShown] = useState<Shown | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const cameFrom = useRef<HTMLElement | null>(null) // where the focus was when Tab took it to the button

  // Before paint: above the words, below them when the window has no room above.
  useLayoutEffect(() => {
    const el = button.current
    if (!el || !shown) return
    const above = shown.top - GAP - el.offsetHeight
    el.style.top = `${above >= MARGIN ? above : shown.bottom + GAP}px`
    el.style.left = `${Math.max(MARGIN, Math.min(shown.left, window.innerWidth - MARGIN - el.offsetWidth))}px`
  }, [shown])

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
        if (!pressed && !quiet) setShown(listRef.current && readShown(listRef.current))
      })
    }
    const onSelection = () => {
      if (onButton(document.activeElement)) return
      if (pressed) hide()
      else look()
    }
    const onMenu = () => {
      pressed = false // the browser's own menu may keep the release to itself
      putAway()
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
      if (!pressed && e.target instanceof Node && listRef.current?.contains(e.target)) putAway()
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
  }, [listRef])

  if (!shown) return null
  return createPortal(
    <button
      ref={button}
      type="button"
      data-testid="quote-at-selection"
      onMouseDown={(e) => e.preventDefault()} // the words stay selected and the focus stays where it is
      onClick={() => {
        useComposerStore.getState().setReplyTo(threadId, shown.target)
        window.getSelection()?.removeAllRanges()
        setShown(null)
        focusBox()
      }}
      className="fixed z-30 min-h-8 select-none rounded-button border border-chrome-line bg-chrome px-3 text-sm font-semibold text-on-chrome hover:bg-chrome-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
    >
      Quote
    </button>,
    document.body,
  )
}
