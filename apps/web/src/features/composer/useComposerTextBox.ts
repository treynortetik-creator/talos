// The text box element: auto-grow, and reading back words that reached it without a React event.
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from 'react'
import { PHONE_QUERY } from '../settings/useMedia.ts'
import { FOLLOW_NEW_TEXT } from '../threads/jumpToLatest.ts'
import { followsInsert } from './followInsert.ts'

export const MAX_LINES = 6

/** Sizes the box to its text: one line, up to MAX_LINES, then it scrolls. Exported for the tests. */
export function resizeBox(ta: HTMLTextAreaElement) {
  // Measuring needs the height cleared, which makes the box one row high for a moment. The composer keeps the space it had
  // meanwhile (the card, and the composer as a whole): a shorter one makes the thread above taller, the browser moves the thread's
  // scrollTop up to fit, and one without scroll anchoring leaves it there, so each key in a draft of two or more rows moved the chat
  // off its end (#2083) and the thread's last message moved within one keystroke.
  const card = ta.closest<HTMLElement>('.composer-card')
  const held = card?.getBoundingClientRect().height ?? 0
  if (card && held > 0) card.style.minHeight = `${held}px`
  const root = ta.closest<HTMLElement>('.composer-root')
  if (root) root.style.minHeight = `${root.getBoundingClientRect().height}px`
  ta.style.height = 'auto'
  const cs = getComputedStyle(ta)
  const line = Number.parseFloat(cs.lineHeight)
  const lineH = Number.isFinite(line) ? line : 24
  const pad = (Number.parseFloat(cs.paddingTop) || 0) + (Number.parseFloat(cs.paddingBottom) || 0)
  // One line is drawn the same every time: scrollHeight is a whole number, and a fractional line plus padding (0.65rem)
  // rounded to 44 on one load and 45 on the next (by where the box sat), so the composer, and the thread above it, moved
  // by a pixel between loads.
  const sh = ta.scrollHeight
  // An empty box on a phone is one line however long its placeholder is (a long agent name at the largest text size wraps it).
  const phoneLine =
    ta.value === '' &&
    (ta.closest('.composer-root[data-inline]') !== null ||
      ta.ownerDocument.documentElement.hasAttribute('data-kb-compact'))
  const oneLine = phoneLine || sh - pad < lineH * 1.5
  ta.style.height = `${oneLine ? Math.floor(lineH + pad) : Math.min(sh, MAX_LINES * lineH + pad)}px`
  if (card) card.style.minHeight = ''
  if (root) root.style.minHeight = ''
}

/** What the wrapping depends on: the box's width and its type. Same signature, same wrapping, nothing to measure. */
function wrapSignature(ta: HTMLTextAreaElement) {
  const cs = getComputedStyle(ta)
  return `${ta.getBoundingClientRect().width}|${cs.lineHeight}|${cs.fontSize}|${cs.paddingTop}|${cs.paddingBottom}`
}

export function useComposerTextBox(o: {
  taRef: RefObject<HTMLTextAreaElement | null>
  text: string
  setText: Dispatch<SetStateAction<string>>
}) {
  const { taRef, text, setText } = o
  // Auto-grow to 6 lines, and keep the caret in sight: text added with the caret at the end (dictation, a paste, a tool
  // writing the value) scrolls to the end. An edit anywhere else leaves the view exactly where it was. The cap is read
  // from the box's own line height and padding, so it stays 6 lines when the owner picks a larger text size (a fixed
  // pixel cap would be 4 lines at Largest).
  const shownText = useRef('')
  const drawnValue = useRef('')
  // biome-ignore lint/correctness/useExhaustiveDependencies: text drives the height
  useLayoutEffect(() => {
    const ta = taRef.current
    if (!ta) return
    resizeBox(ta)
    if (followsInsert(ta, shownText.current, text)) ta.scrollTop = ta.scrollHeight
    shownText.current = text
    drawnValue.current = ta.value
  }, [text])

  // The layout, the box's width or the text size changes the wrapping without changing the draft: measure again. Only when
  // the width or the type really changed, so the height this sets (which resizes the box too) cannot start another round.
  useLayoutEffect(() => {
    const ta = taRef.current
    if (!ta) return
    let seen = wrapSignature(ta)
    const remeasure = () => {
      const now = wrapSignature(ta)
      if (now === seen) return
      seen = now
      resizeBox(ta)
    }
    const doc = ta.ownerDocument
    const attrs = new MutationObserver(remeasure)
    attrs.observe(doc.documentElement, { attributeFilter: ['data-kb-compact', 'data-kb', 'style', 'class'] })
    const widths = typeof ResizeObserver === 'function' ? new ResizeObserver(remeasure) : null
    widths?.observe(ta)
    doc.defaultView?.addEventListener('resize', remeasure)
    return () => {
      attrs.disconnect()
      widths?.disconnect()
      doc.defaultView?.removeEventListener('resize', remeasure)
    }
  }, [taRef])

  // Dictation and accessibility tools can change the box without a React event. The element is the truth: read it.
  // Only a value React did not draw counts as a change from outside. An element still holding what React last drew
  // has nothing new to report: a pending update (the box cleared by a send, a prefill) has not reached it yet, and
  // reading it back would undo that update. Refocusing during a send fires this before the cleared text is drawn.
  // biome-ignore lint/correctness/useExhaustiveDependencies: taRef and setText are stable; the list is kept as it was
  const syncFromDom = useCallback(() => {
    const v = taRef.current?.value
    if (v === undefined || v === drawnValue.current) return
    setText((cur) => (cur === v ? cur : v))
    // The owner is there (idle/input.ts): the vase must not go on hiding these words. Said here, so that a key-up or a blur that
    // reads them before the check below says it too. On the window only, so it never comes back to this box.
    window.dispatchEvent(new Event('input'))
  }, [])

  // A tool that writes the value straight on the element fires no event at all. While the box has focus, notice a value
  // React did not draw. Comparing with what was last drawn (not with state) keeps a prefill that is still committing safe.
  // It ends when another element is the active one, never on `blur`: a dictation tool may take the window's focus, and the
  // box stays the active element then.
  const watching = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const active = () => taRef.current !== null && document.activeElement === taRef.current
  const unwatch = () => {
    clearInterval(watching.current)
    watching.current = undefined
  }
  const watch = () => {
    if (!active()) return
    watching.current ??= setInterval(() => {
      if (!active()) unwatch()
      else syncFromDom()
    }, 200)
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: they read refs only
  useEffect(() => {
    document.addEventListener('focusin', watch)
    window.addEventListener('focus', watch)
    return () => {
      document.removeEventListener('focusin', watch)
      window.removeEventListener('focus', watch)
      unwatch()
    }
  }, [])
  // also after each draw: a page whose window is in the background is told of no focus
  useEffect(watch)

  // Dictation tools only paste into a focused editable element, so the box keeps focus through a send. Not on phones:
  // refocusing there would pop the keyboard back up. On a phone the keyboard goes down after a send instead, so the whole
  // thread shows while the reply comes in (owner, 2026-11-15; the same switch as following new text, FOLLOW_NEW_TEXT).
  const keepFocus = (blurOnPhone = true) => {
    if (window.matchMedia?.('(pointer: coarse)').matches) {
      if (blurOnPhone && FOLLOW_NEW_TEXT && window.matchMedia(PHONE_QUERY).matches) taRef.current?.blur()
      return
    }
    taRef.current?.focus({ preventScroll: true })
  }

  // The words were taken off the element: empty it now, so a refocus or a poll before the cleared text is drawn cannot
  // read them back (an event-less write is not in React's state, so the cleared state alone may not redraw the box).
  const emptyBox = () => {
    if (taRef.current) taRef.current.value = ''
    drawnValue.current = ''
  }

  return { syncFromDom, keepFocus, emptyBox }
}
