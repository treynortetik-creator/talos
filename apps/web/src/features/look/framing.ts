// The geometry of a switch, with no 3D library: where the jar must be turned and leaned so a slot's panel faces the camera
// and sits at the centre of the screen, how far away the camera stands, and the rectangle the panel then covers. The DOM
// layer needs these rectangles at once (before the 3D chunk has loaded); the stage uses the same functions to draw.
import { radiusAt } from './jarProfile.ts'
import { BAND_VIEW, FOV_DEG, type SlotSpec } from './jarSpec.ts'

export interface Viewport {
  w: number
  h: number
}
export interface Rect {
  x: number
  y: number
  w: number
  h: number
}
/** Where the camera looks: the panel of a slot, with the jar turned to `angle` and leaned by `tilt`. */
export interface Pose {
  /** radians around the axis of the panel to face */
  angle: number
  z: number
  tilt: number
  radius: number
  /** camera distance to the panel centre while at rest */
  rest: number
}

export const PULL_BACK = 1.4
/** Of the arrive, the first share is the lift: the panel leaves the jar and flattens onto the rectangle the live screen takes over at. */
export const LIFT_SHARE = 0.3
export const TAN_HALF = Math.tan((FOV_DEG * Math.PI) / 360)
/** The widest share of a portrait screen's width that a panel may take at rest. */
const PORTRAIT_FRACTION = 0.7

function poseWithout(s: SlotSpec): Omit<Pose, 'rest'> {
  return { angle: (s.angleDeg * Math.PI) / 180, z: s.z, tilt: s.tilt, radius: s.radius }
}

export function poseOf(s: SlotSpec, vp: Viewport): Pose {
  return { ...poseWithout(s), rest: restDistance(s, vp) }
}

/**
 * The rectangle (screen px) a slot's panel covers when the camera is `distance` from its centre and the jar is turned and
 * leaned to face it. Found by projecting a grid of points on the real surface (the outline's radius, a hair above it), so it is
 * what the 3D scene draws: on a sloping part of the jar the panel's patch is taller than its height in the jar's own units.
 */
export function panelRect(s: SlotSpec, vp: Viewport, distance: number): Rect {
  const t = jarTransform({ ...poseWithout(s), rest: 0 })
  const a0 = (s.angleDeg * Math.PI) / 180
  const cy = Math.cos(t.rotationY)
  const sy = Math.sin(t.rotationY)
  const cx = Math.cos(t.rotationX)
  const sx = Math.sin(t.rotationX)
  const aspect = vp.w / vp.h
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const u of [-0.5, 0, 0.5])
    for (const v of [-0.5, 0, 0.5]) {
      const y = s.z + v * s.panelH
      const r = radiusAt(y) + 0.002
      const a = a0 + (u * s.panelW) / s.radius
      const lx = r * Math.cos(a)
      const lz = -r * Math.sin(a)
      // yaw about y, then lean about x, then the offset that puts the panel centre at the origin
      const x1 = lx * cy + lz * sy
      const z1 = -lx * sy + lz * cy
      const y2 = y * cx - z1 * sx + t.position[1]
      const z2 = y * sx + z1 * cx + t.position[2]
      const x2 = x1 + t.position[0]
      const depth = distance - z2
      const px = ((x2 / (depth * TAN_HALF * aspect) + 1) / 2) * vp.w
      const py = ((1 - y2 / (depth * TAN_HALF)) / 2) * vp.h
      minX = Math.min(minX, px)
      maxX = Math.max(maxX, px)
      minY = Math.min(minY, py)
      maxY = Math.max(maxY, py)
    }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

/**
 * The band view: the Blender hint says the band fills 1/2.3 of the screen's height, so the panel's patch (as projected, which on
 * a sloping part of the jar is taller than the panel's own height) is given that same share of the height, whichever band it is
 * on. Then pulled back on a portrait screen so the panel's width fits.
 */
export function restDistance(s: SlotSpec, vp: Viewport): number {
  const wantH = (s.panelH / (s.bandH * BAND_VIEW)) * vp.h
  let d = (s.bandH * BAND_VIEW) / 2 / TAN_HALF
  for (let i = 0; i < 4; i++) d *= panelRect(s, vp, d).h / wantH
  const w = panelRect(s, vp, d).w
  return w > vp.w * PORTRAIT_FRACTION ? d * (w / (vp.w * PORTRAIT_FRACTION)) : d
}

/** The close view: the whole panel just fits the screen. */
export function closeDistance(s: SlotSpec, vp: Viewport): number {
  let d = restDistance(s, vp) / 4
  for (let i = 0; i < 4; i++) {
    const r = panelRect(s, vp, d)
    d *= Math.max(r.w / vp.w, r.h / vp.h)
  }
  return Math.max(0.05, d)
}

export function restRect(s: SlotSpec, vp: Viewport): Rect {
  return panelRect(s, vp, restDistance(s, vp))
}

/** How to place the jar so the panel's centre is at the world origin, facing +z (the camera looks down -z from +z). */
export function jarTransform(p: Pose): { rotationY: number; rotationX: number; position: [number, number, number] } {
  const y1 = p.z * Math.cos(p.tilt) - p.radius * Math.sin(p.tilt)
  const z1 = p.z * Math.sin(p.tilt) + p.radius * Math.cos(p.tilt)
  return { rotationY: -Math.PI / 2 - p.angle, rotationX: p.tilt, position: [0, -y1, -z1] }
}

const TAU = Math.PI * 2
/** The turn from one angle to the other: the short way round; a full turn when it is the same panel. */
export function turnDelta(from: number, to: number, same: boolean): number {
  if (same) return TAU
  let d = (to - from) % TAU
  if (d > Math.PI) d -= TAU
  if (d <= -Math.PI) d += TAU
  return d
}

export function lerpPose(a: Pose, b: Pose, e: number, same: boolean): Pose {
  const l = (x: number, y: number) => x + (y - x) * e
  return {
    angle: a.angle + turnDelta(a.angle, b.angle, same) * e,
    z: l(a.z, b.z),
    tilt: l(a.tilt, b.tilt),
    radius: l(a.radius, b.radius),
    rest: l(a.rest, b.rest),
  }
}

export const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)
const clamp01 = (t: number) => Math.min(1, Math.max(0, t))

/** Camera distance during the leave: from the close view back to the band view. */
export function leaveDistance(s: SlotSpec, vp: Viewport, t: number): number {
  const c = closeDistance(s, vp)
  const r = restDistance(s, vp)
  return c * (r / c) ** easeInOut(clamp01(t))
}
/** During the arrive: from the band view in to the close view. */
export function arriveDistance(s: SlotSpec, vp: Viewport, t: number): number {
  const c = closeDistance(s, vp)
  const r = restDistance(s, vp)
  return r * (c / r) ** easeInOut(clamp01(t))
}
/** During the turn: out and back in around the (moving) band view. */
export function turnDistance(rest: number, t: number): number {
  return rest * (1 + (PULL_BACK - 1) * Math.sin(Math.PI * easeInOut(clamp01(t))))
}
