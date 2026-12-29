// The page side of the idle scene: one fixed layer over the app that never takes a tap or a key, hidden from assistive tech, and
// BELOW dialogs and sheets (their layer is z-40, ui/layers.ts), holding the jar's canvas and, at first, the old view's picture,
// which shrinks onto the patch and fades. The switch layer (look/layer.ts) takes taps and sits above sheets; this one is its own.
import type { Rect, Viewport } from '../framing.ts'
import { mountPicture } from '../layer.ts'
import { captureSnapshot } from '../snapshot.ts'
import { FADE_S, SHRINK_S } from './timeline.ts'

export const IDLE_LAYER_TEST_ID = 'idle-layer'
/** Under dialogs, sheets and menus (z-40), over the page's own floating controls (z-10 to z-30). */
export const IDLE_LAYER_Z = 39
const EASE = 'cubic-bezier(0.65, 0, 0.35, 1)'

export interface IdleLayer {
  layer: HTMLElement
  /** The jar goes under the picture. */
  attach(canvas: HTMLCanvasElement): void
  /** The picture shrinks onto `rect` and then fades (a compositor animation: no frames are drawn for it). */
  play(rect: Rect, vp: Viewport): void
  remove(): void
}

/** The layer with a picture of `root` in it, appended to the page. */
export function createIdleLayer(doc: Document, root: HTMLElement | null, vp: Viewport, backdrop: string): IdleLayer {
  const layer = doc.createElement('div')
  layer.dataset.testid = IDLE_LAYER_TEST_ID
  layer.setAttribute('aria-hidden', 'true')
  layer.style.cssText = `position:fixed;inset:0;z-index:${IDLE_LAYER_Z};pointer-events:none;overflow:hidden;background:${backdrop};`
  const picture = mountPicture(doc, layer, root ? captureSnapshot(root) : null, vp)
  const animations: Animation[] = []
  return {
    layer,
    attach(canvas) {
      layer.insertBefore(canvas, layer.firstChild)
    },
    play(rect, v) {
      if (!picture) return
      const to = `translate(${rect.x}px, ${rect.y}px) scale(${rect.w / v.w}, ${rect.h / v.h})`
      if (typeof picture.animate !== 'function') {
        picture.style.transform = to
        picture.style.opacity = '1'
        return
      }
      const fade = picture.animate([{ opacity: 1 }, { opacity: 0 }], {
        delay: SHRINK_S * 1000,
        duration: FADE_S * 1000,
        easing: 'ease-out',
        fill: 'both',
      })
      // gone from sight, the copy of a long thread would go on holding hundreds of megabytes of drawn layers
      fade.onfinish = () => picture.remove()
      animations.push(
        fade,
        picture.animate([{ transform: 'none' }, { transform: to }], {
          duration: SHRINK_S * 1000,
          easing: EASE,
          fill: 'forwards',
        }),
      )
    },
    remove() {
      for (const a of animations) a.cancel()
      animations.length = 0
      layer.querySelector('canvas')?.remove()
      layer.remove()
    },
  }
}
