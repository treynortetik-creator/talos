// The short crossfade: Reduce Motion, a device that cannot do the 3D, or a session that saw it fail. The old view's picture
// fades out over the real new view. Small, and in the main bundle, so it never waits for the 3D chunk.

import { startHeaderZoom } from './headerZoom.ts'
import { makeLayer } from './layer.ts'
import type { Snapshot } from './snapshot.ts'

export const CROSSFADE_MS = 150

export function startCrossfade(
  doc: Document,
  snapshot: Snapshot,
  vp: { w: number; h: number },
  title = '',
  /** the arriving view, whose header title zooms into place; null under Reduce Motion (a plain crossfade, nothing moves) */
  view: ParentNode | null = null,
): { end(): void } {
  const { layer } = makeLayer(doc, snapshot, 'crossfade', vp, '')
  const anim = layer.animate?.([{ opacity: 1 }, { opacity: 0 }], {
    duration: CROSSFADE_MS,
    easing: 'ease-out',
    fill: 'forwards',
  })
  if (view) startHeaderZoom(view, title, vp)
  let done = false
  const timer = setTimeout(end, CROSSFADE_MS + 60)
  function end() {
    if (done) return
    done = true
    clearTimeout(timer)
    anim?.cancel()
    layer.remove()
  }
  return { end }
}
