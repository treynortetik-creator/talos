// On-screen keyboard layout. In the iPhone shell the stock @capacitor/keyboard plugin runs in `native` resize mode
// (apps/mobile/capacitor.config.ts): the web view itself shrinks to what the keyboard leaves, so `100dvh` is already the
// visible height and nothing here pans or pins. This file adds three small things on top:
//  1. `data-kb` on <html> while the keyboard is up, read from LAYOUT (the root's height against the tallest seen at this
//     width). Keyboard events are not trusted for this: they arrive out of order (didHide before willHide, bursts).
//  2. A lift for the first frames: the native resize lags the keyboard's slide, so on `keyboardWillShow` the root is given
//     the final height at once (`--kb-lift-h`, a pixel height) and the composer rises with the keyboard. It is cleared two
//     frames after the resize lands. If a resize never arrives the composer still sits above the keyboard.
//  3. A reveal of the focused field, because the scroller now ends at the keyboard.
// Where the layout never changes (Home Screen app, Safari, old shells) `data-kb` never fires and nothing here applies.
// Never call the plugin from the page (not its resize mode, not its accessory bar): only its window events are read.
import { useEffect } from 'react'
import { coarsePointer } from './native.ts'

/** Below this much lost height the change is browser chrome (URL bar), not a keyboard. */
export const MIN_KEYBOARD_PX = 120

export const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]'

/** The tallest root height seen at each viewport width: rotating away and back keeps the right baseline. */
export function makeBaselines(): { read(width: number, clientHeight: number): number; has(width: number): boolean } {
  const tallest = new Map<number, number>()
  return {
    has: (width) => tallest.has(width),
    read(width, clientHeight) {
      const h = Math.max(tallest.get(width) ?? 0, clientHeight)
      tallest.set(width, h)
      return h
    },
  }
}

/** True when the root has lost more than a keyboard's worth of height against the baseline. */
export function keyboardOpenFromLayout(baseline: number, clientHeight: number): boolean {
  return baseline - clientHeight > MIN_KEYBOARD_PX
}

/** The root height to lift to, from the baseline (never from the current height: a repeat event must not lift twice). */
export function liftHeight(baseline: number, keyboardHeight: number): number {
  return Math.max(0, baseline - keyboardHeight)
}

/** The nearest ancestor that really scrolls (an app scroller with something to scroll), or null. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== el.ownerDocument.body; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY
    // Only one that really overflows: Shell's <main> is overflow-auto too, and has nothing to scroll.
    if ((y === 'auto' || y === 'scroll' || y === 'overlay') && p.scrollHeight > p.clientHeight + 1) return p
  }
  return null
}

/**
 * Reveal for fields inside an app scroller (Settings, forms): the scroller ends at the keyboard, so the focused field is
 * scrolled into view inside it. A field with no scroller above it (the composer) is left alone: scrolling the PAGE at the
 * moment the native resize lands made WebKit show the document shifted up by the keyboard's height for one frame
 * (measured on the simulator: scrollTop 320 for a frame, the box off screen).
 */
export function revealFocused(doc: Document = document): void {
  const a = doc.activeElement
  if (!(a instanceof HTMLElement) || !a.matches(EDITABLE)) return
  const s = scrollerOf(a)
  if (!s) return
  // Scroll the scroller itself, never scrollIntoView: that also moves the page, and WebKit showed it shifted for a frame.
  const f = a.getBoundingClientRect()
  const r = s.getBoundingClientRect()
  const margin = Number.parseFloat(getComputedStyle(a).scrollMarginBottom) || 0
  // a field that stands with its buttons in `data-reveal-whole` brings them along, as far as there is room
  const whole = a.closest('[data-reveal-whole]')?.getBoundingClientRect()
  const end = Math.max(f.bottom + margin, whole ? Math.min(whole.bottom, f.top + r.height) : 0)
  if (end > r.bottom) s.scrollTop += end - r.bottom
  if (f.top < r.top) s.scrollTop -= r.top - f.top
}

/**
 * A tap has just opened `field` in the page: the cursor goes into it, at the end of what it holds, and it comes into view. Call it in
 * the tap itself (after a flushSync): a phone brings up its keyboard for nothing else.
 */
export function startTyping(field: HTMLTextAreaElement | null): void {
  if (!field) return
  field.focus({ preventScroll: true })
  field.setSelectionRange(field.value.length, field.value.length)
  revealFocused(field.ownerDocument)
}

/**
 * True only when focus is on an editable field INSIDE `el` (not `el` itself): the owner is typing there, so nothing
 * may scroll it away. A focused scroller (tabIndex 0, focused after a Jump) is not editing.
 */
export function editingInside(el: HTMLElement, doc: Document = document): boolean {
  const a = doc.activeElement
  return a instanceof HTMLElement && a !== el && el.contains(a) && a.matches(EDITABLE)
}

type Win = Pick<Window, 'addEventListener' | 'removeEventListener' | 'innerWidth' | 'visualViewport'>
type Raf = (cb: () => void) => unknown

/** Wires the layout flag, the lift and the reveal. Returns the cleanup. `win`, `doc` and `raf` are injectable for tests. */
export function installKeyboardLayout(
  root: HTMLElement,
  win: Win = window,
  doc: Document = document,
  raf: Raf = (cb) => requestAnimationFrame(cb),
  // A mouse window that the owner shrinks is not a keyboard: without this, resizing the Mac app hid the header.
  touch: () => boolean = coarsePointer,
): () => void {
  const baselines = makeBaselines()
  const baseline = () => baselines.read(win.innerWidth, root.clientHeight)
  const clearLift = () => {
    root.classList.remove('kb-lift')
    root.style.removeProperty('--kb-lift-h')
  }
  let gen = 0
  // A confirmed open keyboard carried into a width with no closed baseline yet (the first rotation): its first height is
  // the keyboard-reduced one, so it must not be learned as the full height. Cleared on a confirmed dismissal.
  let wasOpen = false
  // `top` is the first (tallest) height at that width: orientation is judged from it, not from a swap's smaller height.
  let carry: { width: number; height: number; top: number } | null = null
  const onShow = (e: Event) => {
    const kb = (e as Event & { keyboardHeight?: number }).keyboardHeight
    if (!(typeof kb === 'number' && kb > 0) || root.dataset.kb) return
    root.style.setProperty('--kb-lift-h', `${liftHeight(baseline(), kb)}px`)
    root.classList.add('kb-lift')
  }
  const onHide = () => {
    // A pending resize check is NOT cancelled: it reads the layout when it runs, and iOS can send this between the
    // grow-back resize and its frames. The carry and wasOpen end here so the grow-back is not taken for a new carry.
    carry = null
    wasOpen = false
    clearLift()
  }
  const onResize = () => {
    const mine = ++gen
    raf(() =>
      raf(() => {
        if (mine !== gen) return
        const width = win.innerWidth
        const height = root.clientHeight
        if (carry && carry.width !== width) carry = null
        if (!carry && wasOpen && touch() && !baselines.has(width)) carry = { width, height, top: height }
        let fullHeight: number
        let open: boolean
        if (carry) {
          if (height - carry.height > MIN_KEYBOARD_PX) {
            carry = null // grew back: dismissed, so this is the full height at this width
            fullHeight = baseline()
            open = false
          } else {
            carry.height = Math.min(carry.height, height)
            fullHeight = carry.top
            open = true
          }
        } else {
          fullHeight = baseline()
          open = touch() && keyboardOpenFromLayout(fullHeight, height)
        }
        wasOpen = open
        // The height before the keyboard came up tells us the orientation even when a short portrait view is wider than tall.
        const visibleHeight = win.visualViewport?.height ?? root.clientHeight
        root.toggleAttribute('data-kb-compact', open && win.innerWidth > fullHeight && visibleHeight < 300)
        if (open) {
          root.dataset.kb = 'open'
          clearLift()
          revealFocused(doc)
        } else {
          delete root.dataset.kb
        }
      }),
    )
  }
  const onFocusIn = () => {
    if (root.dataset.kb) raf(() => revealFocused(doc))
  }
  baseline()
  win.addEventListener('keyboardWillShow', onShow)
  win.addEventListener('keyboardWillHide', onHide)
  win.addEventListener('resize', onResize)
  doc.addEventListener('focusin', onFocusIn)
  return () => {
    win.removeEventListener('keyboardWillShow', onShow)
    win.removeEventListener('keyboardWillHide', onHide)
    win.removeEventListener('resize', onResize)
    doc.removeEventListener('focusin', onFocusIn)
    gen++
    clearLift()
    delete root.dataset.kb
    root.removeAttribute('data-kb-compact')
  }
}

/** Installed once by the shell. */
export function useKeyboardLayout(): void {
  useEffect(() => installKeyboardLayout(document.documentElement), [])
}
