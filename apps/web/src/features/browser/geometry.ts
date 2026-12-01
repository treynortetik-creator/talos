// Where a point on the screen is in the frame. The frame is drawn "contain" inside its box: scaled to fit, centred, with bars on
// the sides that are not the page. A point on a bar is nowhere (null): nothing is sent for it.

export type Box = { left: number; top: number; width: number; height: number }

/** The part of `box` the frame covers once it is fitted and centred. */
export function drawnRect(box: Box, frameW: number, frameH: number): Box | null {
  if (!(box.width > 0 && box.height > 0 && frameW > 0 && frameH > 0)) return null
  const scale = Math.min(box.width / frameW, box.height / frameH)
  const width = frameW * scale
  const height = frameH * scale
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height }
}

/** A screen point as frame pixels (whole numbers, inside 0..w-1, 0..h-1), or null on a bar or with no frame. */
export function frameCoords(
  box: Box,
  frameW: number,
  frameH: number,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  const r = drawnRect(box, frameW, frameH)
  if (!r) return null
  if (clientX < r.left || clientX > r.left + r.width || clientY < r.top || clientY > r.top + r.height) return null
  const x = Math.floor(((clientX - r.left) / r.width) * frameW)
  const y = Math.floor(((clientY - r.top) / r.height) * frameH)
  return { x: Math.min(frameW - 1, Math.max(0, x)), y: Math.min(frameH - 1, Math.max(0, y)) }
}

/** The same, but a point off the frame is pulled onto its nearest edge (a drag that leaves the picture keeps going). */
export function frameCoordsClamped(
  box: Box,
  frameW: number,
  frameH: number,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  const r = drawnRect(box, frameW, frameH)
  if (!r) return null
  const cx = Math.min(r.left + r.width, Math.max(r.left, clientX))
  const cy = Math.min(r.top + r.height, Math.max(r.top, clientY))
  return frameCoords(box, frameW, frameH, cx, cy)
}

/** A wheel or drag distance on the screen as frame pixels (the same scale as the picture). */
export function frameDistance(box: Box, frameW: number, frameH: number, d: number): number {
  const r = drawnRect(box, frameW, frameH)
  return r ? Math.round((d * frameW) / r.width) : 0
}
