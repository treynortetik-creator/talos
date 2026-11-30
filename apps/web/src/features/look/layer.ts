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
  let picture: HTMLElement | null = null
  if (snapshot) {
    picture = snapshot.node
    picture.style.cssText = `${picture.style.cssText};position:absolute;left:0;top:0;margin:0;width:${vp.w}px;height:${vp.h}px;transform-origin:0 0;pointer-events:none;will-change:transform`
    layer.append(picture)
  }
  doc.body.append(layer)
  // scroll places only stick once the copy is in the page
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
  return { layer, picture }
}
