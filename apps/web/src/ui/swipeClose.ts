// Swiping something away with one finger: the photo viewer (up or down) and the side panels (back to the side they came from)
// decide with the same distance and speed. `attachSwipeClose` is the whole gesture for a side panel.
import { EDGE_PX, scrollsInDirection } from '../features/phone/edgeSwipe.ts'
import { isNativeShell } from '../lib/native.ts'

const CLOSE_PX = 120
/** px per ms at the moment the finger lifts */
const FLICK_SPEED = 0.5
export const SWIPE_SLOP_PX = 10
export const SWIPE_MS = 180

export const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/** Does letting go here close it? `d` is how far it was pulled, `v` its speed (same sign: still moving away). */
export function swipeCloses(d: number, v: number): boolean {
  if (Math.abs(v) >= FLICK_SPEED) return d * v > 0
  return Math.abs(d) >= CLOSE_PX
}

/** The finger's speed over its last 100 ms: call it with every position, it answers in px per ms. */
export function speedometer(): (t: number, at: number) => number {
  let trail: { t: number; at: number }[] = []
  return (t, at) => {
    trail = [...trail.filter((p) => t - p.t <= 100), { t, at }]
    const first = trail[0]
    return first && t > first.t ? (at - first.at) / (t - first.t) : 0
  }
}

/** What uses a sideways finger itself: text boxes, sliders, the handles that drag a row. */
const OWN_DRAG = 'input,textarea,select,[contenteditable="true"],[role="slider"],.touch-none,[data-no-edge-swipe]'

/**
 * A side panel follows a finger that starts on it or on the dark beside it, and closes when let go far enough or with a flick.
 * The first 10 px decide between this and scrolling, for the whole touch. Returns the teardown.
 */
export function attachSwipeClose(
  panel: HTMLElement,
  dark: HTMLElement | null,
  side: 'left' | 'right',
  onClose: () => void,
): () => void {
  const out = side === 'left' ? -1 : 1
  let swipe: 'off' | 'maybe' | 'on' | 'closing' = 'off'
  let x0 = 0
  let y0 = 0
  let speed = speedometer()
  let timer: ReturnType<typeof setTimeout> | undefined
  let release = () => {}

  const pull = (d: number, smooth = false) => {
    const ease = smooth && !reducedMotion() ? `${SWIPE_MS}ms ease-out` : ''
    panel.style.transition = ease ? `translate ${ease}` : 'none'
    panel.style.translate = d ? `${d * out}px` : ''
    if (!dark) return
    dark.style.transition = ease ? `opacity ${ease}` : 'none'
    dark.style.opacity = d ? `${Math.max(0, 1 - d / panel.offsetWidth)}` : ''
  }
  const drop = () => {
    if (swipe === 'on') pull(0, true)
    swipe = 'off'
    release()
  }
  const move = (e: TouchEvent) => {
    const t = e.touches[0]
    if (!t || e.touches.length !== 1) return drop()
    if (swipe === 'maybe') {
      const dx = (t.clientX - x0) * out
      const dy = Math.abs(t.clientY - y0)
      if (Math.max(Math.abs(dx), dy) <= SWIPE_SLOP_PX) return
      // a long press may have opened a row's menu under this finger
      if (dx <= dy || document.querySelector('[data-radix-popper-content-wrapper]')) return drop()
      swipe = 'on'
      x0 = t.clientX
    }
    if (e.cancelable) e.preventDefault() // no scrolling up or down on the way
    speed(e.timeStamp, t.clientX)
    pull(Math.max(0, (t.clientX - x0) * out))
  }
  const lift = (e: TouchEvent) => {
    const t = e.changedTouches[0]
    if (swipe !== 'on' || !t) return drop()
    if (e.cancelable) e.preventDefault() // not a tap on the row under the finger
    if (!swipeCloses(Math.max(0, (t.clientX - x0) * out), speed(e.timeStamp, t.clientX) * out)) return drop()
    swipe = 'closing'
    release()
    if (reducedMotion()) return onClose()
    pull(panel.offsetWidth, true)
    timer = setTimeout(onClose, SWIPE_MS)
  }
  const start = (e: TouchEvent) => {
    if (swipe === 'closing') return
    drop()
    const t = e.touches[0]
    const el = e.target
    if (!t || e.touches.length !== 1 || !(el instanceof Element) || (window.visualViewport?.scale ?? 1) > 1.01) return
    // in a browser the strip at the left edge is the way back
    if (side === 'right' && t.clientX <= EDGE_PX && !isNativeShell()) return
    if (el.closest(OWN_DRAG) || scrollsInDirection(el, side === 'left' ? 'right' : 'left')) return
    swipe = 'maybe'
    x0 = t.clientX
    y0 = t.clientY
    speed = speedometer()
    // on the touched element itself: a row redrawn under the finger leaves the page, and still gets the rest of its touch
    const on = el as HTMLElement
    on.addEventListener('touchmove', move, { passive: false })
    on.addEventListener('touchend', lift)
    on.addEventListener('touchcancel', drop)
    release = () => {
      on.removeEventListener('touchmove', move)
      on.removeEventListener('touchend', lift)
      on.removeEventListener('touchcancel', drop)
    }
  }
  // Browsers decide before the touch whether a page may hold back scrolling: the empty touchmove listener says so.
  const mayHoldScroll = () => {}
  const roots = dark ? [panel, dark] : [panel]
  for (const r of roots) {
    r.addEventListener('touchstart', start, { passive: true })
    r.addEventListener('touchmove', mayHoldScroll, { passive: false })
  }
  return () => {
    clearTimeout(timer) // closed another way during the flight
    release()
    for (const r of roots) {
      r.removeEventListener('touchstart', start)
      r.removeEventListener('touchmove', mayHoldScroll)
    }
  }
}
