// When the owner last did something that can scroll the open thread. The timeline asks this when the view has moved up and the
// content changed size in the same frame: the browser moves the view then too, and only what came before tells the two apart.
//
// Input is watched on the whole page, not on the thread: the needs-you chip, the turn rail and the message box all scroll the
// thread from outside it. A press that turns out not to scroll costs nothing but this second; a scroll that is missed here
// would be undone, so anything that might scroll counts.
import { EDITABLE } from '../../lib/keyboardViewport.ts'

/** A scroll this soon after the owner's input is theirs: a flick or a smooth page scroll runs on. */
export const OWNER_SCROLL_MS = 1000

const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'])

let last = Number.NEGATIVE_INFINITY
let pressed = false
/** Whether the owner's own input scrolled since their last click: never set by a move the page made itself. */
let scrolled = false
/** The framed page (an app card) under the mouse. */
let frame: HTMLIFrameElement | null = null

/** When the owner's own input last scrolled up or down. A click, or a wide table pushed sideways, is no such input. */
let scrolledAt = Number.NEGATIVE_INFINITY
export const ownerScrolledAt = (): number => scrolledAt
/** Counts the places the owner asked for (Jump, a send, a turn or a card picked): what moved the thread for them before is over. */
let places = 0
export const placesAsked = (): number => places

const touched = (): void => {
  last = performance.now()
}

/** App code that scrolls the thread for the owner says so just before it does. */
export const markOwnerScroll = (): void => {
  touched()
  places++
}

/** The owner asked for the end (opened a thread, sent, tapped Jump): what they did before says nothing about leaving it. */
export const clearOwnerScroll = (): void => {
  places++
  last = Number.NEGATIVE_INFINITY
  pressed = false
}

export const scrolledSinceClick = (): boolean => scrolled

/**
 * Whether a move of `scroller` now may be the owner's. A framed page keeps its input to itself, and the browser passes on what the
 * page does not scroll: with the mouse or the keyboard in one, there is no telling, so it may be.
 */
export const ownerMayScroll = (scroller: HTMLElement): boolean => {
  const focused = document.activeElement
  return (
    pressed ||
    performance.now() - last < OWNER_SCROLL_MS ||
    (frame !== null && scroller.contains(frame)) ||
    (focused instanceof HTMLIFrameElement && scroller.contains(focused))
  )
}

const inTextBox = (e: Event): Element | null => (e.target instanceof Element ? e.target.closest(EDITABLE) : null)

/** Watches the page for input that can scroll `scroller`. Returns the cleanup. */
export function watchOwnerScroll(scroller: HTMLElement): () => void {
  // Page Up and Home scroll the thread from the message box too (timelineScroll.tsx); any other key there is typing.
  const key = (e: KeyboardEvent) => {
    if (SCROLL_KEYS.has(e.key)) {
      scrolled = true
      if (!inTextBox(e) || !e.key.startsWith('Arrow')) scrolledAt = performance.now()
    }
    if (!inTextBox(e) || e.key === 'PageUp' || e.key === 'Home') touched()
  }
  // A press on a text box outside the thread only puts the caret there.
  const elsewhere = (e: Event) => {
    const box = inTextBox(e)
    return box !== null && !scroller.contains(box)
  }
  const pointing = (e: Event) => {
    if (!elsewhere(e)) touched()
  }
  const scrolling = (e?: Event) => {
    scrolled = true
    if (!(e instanceof WheelEvent) || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) scrolledAt = performance.now()
  }
  // A held mouse button (the scroll bar, a text selection) scrolls for as long as it is down, also outside the thread.
  const down = (e: PointerEvent) => {
    if (elsewhere(e)) return
    pressed = true
    if (e.target === scroller) scrolling() // its scroll bar, which makes no click
    touched()
  }
  const up = () => {
    if (pressed) touched()
    pressed = false
  }
  // The release of a scroll bar is not always reported; a move with no button down says it happened.
  const move = (e: PointerEvent) => {
    if (e.buttons === 0) up()
  }
  const over = (e: Event) => {
    frame = e.target instanceof HTMLIFrameElement ? e.target : null
  }
  // The browser scrolls a control into view when it takes focus.
  const focus = (e: FocusEvent) => {
    if (e.target !== scroller && e.target instanceof Node && scroller.contains(e.target)) touched()
  }
  const off = new AbortController()
  const on = { capture: true, passive: true, signal: off.signal }
  document.addEventListener('keydown', key, on)
  const clicked = () => {
    scrolled = false
  }
  document.addEventListener('wheel', scrolling, on)
  document.addEventListener('touchmove', scrolling, on)
  document.addEventListener('click', clicked, on)
  for (const name of ['wheel', 'touchstart', 'touchmove', 'touchend', 'click'] as const)
    document.addEventListener(name, pointing, on)
  document.addEventListener('pointerdown', down, on)
  document.addEventListener('pointerup', up, on)
  document.addEventListener('pointercancel', up, on)
  document.addEventListener('pointermove', move, on)
  document.addEventListener('pointerover', over, on)
  document.addEventListener('focusin', focus, on)
  return () => {
    off.abort()
    frame = null
    clearOwnerScroll()
  }
}
