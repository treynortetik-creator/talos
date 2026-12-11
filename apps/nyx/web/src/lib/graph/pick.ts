// A click or a tap picks the page whose drawn disc is under the click's own position. The library gives a click the page it last saw the pointer over, found by a throttled
// raycast: a phone tap with no move before it, or a click on a slow frame, was released before that raycast ran, so the click named no page (a dead tap). So every click picks
// by its own position: each page is projected to the screen, and the nearest centre within its drawn radius wins. Pure: a projector stands in for the camera.
export interface PickNode {
  id: number;
  x: number;
  y: number;
  z: number;
  /** In scene units. */
  radius: number;
}
export interface Projector {
  /** Where the page's centre is on the screen, in pixels from the canvas's top left. */
  toScreen(n: PickNode): { x: number; y: number };
  /** How far the page is from the camera. */
  distance(n: PickNode): number;
  /** Pixels one scene unit is, at distance 1. */
  perUnit: number;
}

/** A disc is never easier to miss than this many pixels, however far or small. */
export const MIN_REACH = 10;

export function pickAt(nodes: Iterable<PickNode>, p: Projector, at: { x: number; y: number }): number | null {
  let best: { id: number; d: number } | null = null;
  for (const n of nodes) {
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y) || !Number.isFinite(n.z)) continue; // the layout has not placed it yet
    const s = p.toScreen(n);
    const reach = Math.max(MIN_REACH, (n.radius * p.perUnit) / Math.max(p.distance(n), 1e-6));
    const d = Math.hypot(s.x - at.x, s.y - at.y);
    if (d <= reach && (!best || d < best.d || (d === best.d && n.id < best.id))) best = { id: n.id, d };
  }
  return best ? best.id : null;
}
