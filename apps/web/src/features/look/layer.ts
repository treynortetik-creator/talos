// The fixed layer a switch draws in: over the whole app, never takes a tap or a key, hidden from assistive tech.
import type { Snapshot } from './snapshot.ts'
import type { Mode, Viewport } from './types.ts'

export const LAYER_TEST_ID = 'look-layer'
/** Above sheets and toasts (z-50). */
const LAYER_Z = '60'

/** The layer with the old view's picture in it (full size, from the top-left corner), appended to the page. */
export function makeLayer(
  doc: Document,
  snapshot: Snapshot | null,
  mode: Mode,
  vp: Viewport,
  backdrop: string,
): { layer: HTMLElement; picture: HTMLElement | null } {
  const layer = doc.createElement('div')
  layer.dataset.testid = LAYER_TEST_ID
  layer.dataset.lookMode = mode
  layer.setAttribute('aria-hidden', 'true')
  layer.style.cssText = `position:fixed;inset:0;z-index:${LAYER_Z};pointer-events:none;overflow:hidden;${
    mode === 'amphora' ? `background:${backdrop};` : ''
  }`
  return { layer, picture: mountPicture(doc, layer, snapshot, vp) }
}

/**
 * Puts the old view's picture (full size, from the top-left corner) into `layer`, appends the layer to the page and gives the
 * picture its scroll places back, which only stick once the copy is in the page. Returns the picture, or null without a snapshot.
 */
export function mountPicture(
  doc: Document,
  layer: HTMLElement,
  snapshot: Snapshot | null,
  vp: Viewport,
): HTMLElement | null {
  const picture = snapshot?.node ?? null
  if (picture) {
    picture.style.cssText = `${picture.style.cssText};position:absolute;left:0;top:0;margin:0;width:${vp.w}px;height:${vp.h}px;transform-origin:0 0;pointer-events:none;will-change:transform`
    layer.append(picture)
  }
  doc.body.append(layer)
  if (picture && snapshot) {
    const all = picture.querySelectorAll<HTMLElement>('*')
    for (const s of snapshot.scrolls) {
      const el = all[s.index]
      if (el) {
        el.scrollTop = s.top
        el.scrollLeft = s.left
      }
    }
  }
  return picture
}
