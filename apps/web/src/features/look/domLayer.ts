// The page side of a switch: a fixed layer over the app (never takes a tap or a key), the old view as a picture, and the
// real new view animated into place. Everything is removed by `end()`.

import { endHeaderZoom, startHeaderZoom } from './headerZoom.ts'
import { makeLayer } from './layer.ts'
import type { Snapshot } from './snapshot.ts'
import { type TapKeys, type TextField, watchTapKeys } from './tapKeys.ts'
import type { Dom, Rect, Viewport } from './types.ts'

/** The real view is lifted one step above the layer while it grows. */
const VIEW_Z = '61'
const EASE = 'cubic-bezier(0.65, 0, 0.35, 1)'
const OVERSHOOT = 1.04

export interface DomOptions {
  doc: Document
  snapshot: Snapshot | null
  /** the real, current view: grows out of its panel at the end */
  view: () => HTMLElement | null
  viewport: () => Viewport
  backdrop: () => string
  /** the arriving view's name: its header title (marked `data-look-title`) is the one zoomed */
  title?: string
  /** a tap on the layer: the switch jumps to its end */
  onTap?: () => void
}

const transformFor = (r: Rect, vp: Viewport) => `translate(${r.x}px, ${r.y}px) scale(${r.w / vp.w}, ${r.h / vp.h})`

/** After a tap has ended the switch, the rest of that tap (its mouseup and click; touchend for a touch) arrives once the layer is
 *  gone and would land on the live view beneath. Swallow it: up to the tap's click, the next press (a new tap, which works as
 *  usual), or 350 ms at most. The next press matters for a touch: its touchstart was cancelled, so its own click never comes. */
export function swallowRestOfTap(doc: Document, ms = 350): void {
  const types = ['mouseup', 'touchend', 'click'] as const
  const stop = (e: Event) => {
    e.stopImmediatePropagation()
    e.preventDefault()
    if (e.type === 'click') off()
  }
  const off = () => {
    for (const t of types) doc.removeEventListener(t, stop, { capture: true })
    doc.removeEventListener('pointerdown', off, { capture: true })
    clearTimeout(timer)
  }
  for (const t of types) doc.addEventListener(t, stop, { capture: true, passive: false })
  doc.addEventListener('pointerdown', off, { capture: true })
  const timer = setTimeout(off, ms)
}

/** A tap that ended the switch is not passed on, but a tap that landed in a text box must still put the caret there: the owner
 *  switches thread and clicks the message box at once, and would otherwise type into nothing. Run after the switch has ended,
 *  so the box is the live one beneath (its keyboard rises at the end of the turn, not in the middle). Only text fields here; a
 *  button or link under the tap stays swallowed, but for a thread in the list (openThreadAt). Returns the field that has the caret
 *  now, if any. */
export function focusFieldAt(doc: Document, x: number, y: number): TextField | null {
  const el = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(x, y) : null
  if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && el.type === 'text')) {
    el.focus()
    if (doc.activeElement === el) return el
  }
  return null
}

/** A tap that ended the switch on another thread in the list: that thread is what the owner wants now, so it opens without a second tap. */
function openThreadAt(doc: Document, x: number, y: number): void {
  const el = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(x, y) : null
  el?.closest<HTMLElement>('nav a[href^="/t/"]:not([aria-current="page"])')?.click()
}

export function createDom(o: DomOptions): Dom {
  const focusUnder = (e: Event) => {
    const p = e as Partial<PointerEvent>
    if (typeof p.clientX !== 'number' || typeof p.clientY !== 'number') return null
    const field = focusFieldAt(o.doc, p.clientX, p.clientY)
    if (!field && !p.button) openThreadAt(o.doc, p.clientX, p.clientY)
    return field
  }
  /** letters typed while a tap on the switch is under way (set in begin) */
  let keys: TapKeys | null = null
  // a tap ends the switch at once, the title's zoom included; the zoom otherwise runs on past the layer (headerZoom.ts)
  const onTap = (e: Event) => {
    const typed = keys
    keys = null // released here: ending the switch must not leave it waiting for this same release
    endHeaderZoom()
    o.onTap?.()
    typed?.release(() => focusUnder(e))
  }
  let layer: HTMLElement | null = null
  let picture: HTMLElement | null = null
  let canvas: HTMLCanvasElement | null = null
  const animations: Animation[] = []
  let lifted: HTMLElement | null = null
  /** takes away the growing view's tap guard (set in arrive) */
  let unblock: (() => void) | null = null
  /** the page's own overflow-x, clipped while the live view overshoots (arrive), put back at end */
  let clippedRoot: { el: HTMLElement; was: string } | null = null
  let zoomed = false
  const zoom = () => {
    if (zoomed) return
    zoomed = true
    startHeaderZoom(o.view(), o.title ?? '', o.viewport())
  }

  function animate(el: Element, frames: Keyframe[], options: KeyframeAnimationOptions) {
    if (typeof el.animate !== 'function') return
    animations.push(el.animate(frames, options))
  }

  return {
    begin(mode) {
      const made = makeLayer(o.doc, o.snapshot, mode, o.viewport(), o.backdrop())
      layer = made.layer
      // The 3D switch takes every tap: the page beneath is already the new thread, and must not be touched half way (a tap into its
      // composer would raise the keyboard mid-turn). A tap jumps the switch to its end; it is not passed on.
      layer.style.pointerEvents = 'auto'
      keys = watchTapKeys(o.doc, focusUnder)
      for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend', 'contextmenu'])
        layer.addEventListener(
          type,
          (e) => {
            if (type === 'pointerdown' || type === 'mousedown') keys?.press(e)
            e.stopPropagation()
            e.preventDefault()
          },
          { passive: false },
        )
      layer.addEventListener('pointerup', (e) => {
        e.stopPropagation()
        onTap(e) // first: the thread it may open is opened by a click of our own
        swallowRestOfTap(o.doc)
      })
      picture = made.picture
    },
    setMode(mode) {
      if (!layer) return
      layer.dataset.lookMode = mode
      layer.style.background = 'transparent'
    },
    leave(rect, ms) {
      if (!picture) return
      const vp = o.viewport()
      const to = transformFor(rect, vp)
      animate(picture, [{ transform: 'none' }, { transform: to }], { duration: ms, easing: EASE, fill: 'forwards' })
      if (typeof picture.animate !== 'function') picture.style.transform = to
    },
    attachStage(c) {
      canvas = c
      if (layer) layer.insertBefore(c, layer.firstChild)
    },
    hideOutgoing() {
      if (picture) picture.style.visibility = 'hidden'
    },
    lift() {
      zoom()
    },
    arrive(rect, ms) {
      const view = o.view()
      if (!view) return
      const vp = o.viewport()
      lifted = view
      // The overshoot scales the live view past the viewport for a moment; clip the page so it never scrolls sideways then.
      const root = view.ownerDocument.documentElement
      clippedRoot = { el: root, was: root.style.overflowX }
      root.style.overflowX = 'clip'
      view.style.zIndex = VIEW_Z
      view.style.transformOrigin = '0 0'
      view.style.willChange = 'transform'
      view.style.pointerEvents = 'none' // a tap on it reaches the layer beneath, which ends the switch
      // ...except its own descendants that set pointer-events back on (floating buttons, banners): a capture listener on the
      // document takes those taps too, so nothing in the growing view fires mid-switch, and the tap ends the switch like the layer's.
      const doc = view.ownerDocument
      const inView = (e: Event) => e.target instanceof Node && view.contains(e.target)
      const block = (e: Event) => {
        if (!inView(e)) return
        if (e.type === 'pointerdown' || e.type === 'mousedown') keys?.press(e)
        e.stopImmediatePropagation()
        e.preventDefault()
      }
      const types = ['pointerdown', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend', 'contextmenu'] as const
      const tap = (e: Event) => {
        if (!inView(e)) return
        block(e)
        onTap(e)
        swallowRestOfTap(doc)
      }
      for (const t of types) doc.addEventListener(t, block, { capture: true, passive: false })
      doc.addEventListener('pointerup', tap, { capture: true })
      unblock = () => {
        for (const t of types) doc.removeEventListener(t, block, { capture: true })
        doc.removeEventListener('pointerup', tap, { capture: true })
      }
      const grow = (OVERSHOOT - 1) / 2
      animate(
        view,
        [
          { transform: transformFor(rect, vp), easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' },
          {
            transform: `translate(${-vp.w * grow}px, ${-vp.h * grow}px) scale(${OVERSHOOT})`,
            offset: 0.72,
            easing: 'ease-in-out',
          },
          { transform: 'none' },
        ],
        { duration: ms, fill: 'both' },
      )
    },
    crossfade(ms) {
      zoom() // a switch that fell back before its lift still lands on its title
      if (!layer) return
      animate(layer, [{ opacity: 1 }, { opacity: 0 }], { duration: ms, easing: 'ease-out', fill: 'forwards' })
      if (typeof layer.animate !== 'function') layer.style.opacity = '0'
    },
    end() {
      keys?.end()
      keys = null
      unblock?.()
      unblock = null
      for (const a of animations) a.cancel()
      animations.length = 0
      if (lifted) {
        lifted.style.removeProperty('z-index')
        lifted.style.removeProperty('transform-origin')
        lifted.style.removeProperty('will-change')
        lifted.style.removeProperty('pointer-events')
        lifted = null
      }
      if (clippedRoot) {
        if (clippedRoot.was) clippedRoot.el.style.overflowX = clippedRoot.was
        else clippedRoot.el.style.removeProperty('overflow-x')
        clippedRoot = null
      }
      canvas?.remove()
      layer?.remove()
      layer = picture = canvas = null
    },
  }
}
