// The idle scene's timeline and camera, with no 3D library and no DOM: for a time (seconds since the layer went up) and a screen
// size, where the camera and the jar are, how far the painted figures have got, and how much of the old view's picture is left.
// The page side reads the shrink and the fade from here; the 3D side reads the pose. Pure, so it is tested on plain numbers.
//
//   shrink    0.0 -  0.9   the old view's picture shrinks onto the jar's gift patch (a CSS animation; no frames are drawn)
//   fade      0.9 -  1.4   the picture fades away over the patch; the camera holds still, so the picture never sits under a moving jar
//   approach  1.4 -  2.6   the camera closes in on the patch
//   play      2.6 -  8.6   the figures pass the cup (one loop of the rig: 6 s)
//   pull      8.6 - 11.0   the camera pulls back to the whole upright jar
//   turn     11.0 - 132.0  a slow turn, eased in over 2 s then 12 degrees a second: four times round
//   still   132.0 -  ...   it stands as it did before the turn, and no frame is drawn, until the owner comes back
import {
  closeDistance,
  easeInOut,
  jarTransform,
  type Rect,
  restDistance,
  restRect,
  TAN_HALF,
  type Viewport,
} from '../framing.ts'
import { JAR_HEIGHT, radiusAt, slopeAt } from '../jarProfile.ts'
import type { SlotSpec } from '../jarSpec.ts'

/** The patch on the jar's albedo, in the art set's own numbers (4096 x 2048 albedo: x 775, y 963, 497 x 361). */
export const PATCH = { x: 775, y: 963, w: 497, h: 361, albedoW: 4096, albedoH: 2048 } as const
/** u across the jar, and height in metres, of the patch's edges (ASSETS.md, "Coordinate space"). */
export const PATCH_U0 = PATCH.x / PATCH.albedoW
export const PATCH_U1 = (PATCH.x + PATCH.w) / PATCH.albedoW
export const PATCH_Z1 = JAR_HEIGHT * (1 - PATCH.y / PATCH.albedoH)
export const PATCH_Z0 = JAR_HEIGHT * (1 - (PATCH.y + PATCH.h) / PATCH.albedoH)

const PATCH_Z = (PATCH_Z0 + PATCH_Z1) / 2
const PATCH_R = radiusAt(PATCH_Z)
/** The patch as a panel for the camera maths in framing.ts: centred on the 90 degree gift panel. */
export const IDLE_SPEC: SlotSpec = {
  id: 'idle',
  angleDeg: ((PATCH_U0 + PATCH_U1) / 2) * 360,
  z: PATCH_Z,
  panelW: (PATCH_U1 - PATCH_U0) * 2 * Math.PI * PATCH_R,
  panelH: PATCH_Z1 - PATCH_Z0,
  radius: PATCH_R,
  bandH: 0.4,
  tilt: Math.atan(-slopeAt(PATCH_Z)),
}

export const SHRINK_S = 0.9
export const FADE_S = 0.5
export const APPROACH_S = 1.2
/** The camera starts to move once the picture has gone. */
export const APPROACH_START_S = SHRINK_S + FADE_S
export const PLAY_START_S = APPROACH_START_S + APPROACH_S
/** One loop of the rig (motion.json's `duration`). */
export const RIG_LOOP_S = 6
export const PULL_START_S = PLAY_START_S + RIG_LOOP_S
export const PULL_S = 2.4
export const TURN_START_S = PULL_START_S + PULL_S
const TURN_RAMP_S = 2
const TURN_RAD_PER_S = (12 * Math.PI) / 180
/** Four times round: two minutes. */
export const TURNS_S = (4 * 2 * Math.PI) / TURN_RAD_PER_S
/** When the jar stands still: its front is back where the turn began. */
export const STILL_S = TURN_START_S + TURN_RAMP_S / 2 + TURNS_S

/** How much further round the jar has turned `s` seconds into the turn: eased in over the ramp, then steady. */
export function turnAngle(s: number): number {
  if (s <= 0) return 0
  if (s < TURN_RAMP_S) return (TURN_RAD_PER_S * s * s) / (2 * TURN_RAMP_S)
  return TURN_RAD_PER_S * (s - TURN_RAMP_S / 2)
}

/** The camera distance at which the whole jar (and its handles) fits the screen with a margin. */
export function wholeDistance(vp: Viewport): number {
  const aspect = vp.w / vp.h
  const byHeight = (JAR_HEIGHT * 1.2) / (2 * TAN_HALF)
  const byWidth = (1.6 * 1.15) / (2 * TAN_HALF * aspect)
  return Math.max(byHeight, byWidth)
}

export interface IdlePose {
  rotationY: number
  rotationX: number
  position: [number, number, number]
  /** camera distance from the origin */
  distance: number
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x))
const lerp = (a: number, b: number, e: number) => a + (b - a) * e

/** The close view of the patch, and the band view the picture lands in. */
export function patchPose(vp: Viewport, view: 'rest' | 'close'): IdlePose {
  const t = jarTransform({
    angle: (IDLE_SPEC.angleDeg * Math.PI) / 180,
    z: IDLE_SPEC.z,
    tilt: IDLE_SPEC.tilt,
    radius: IDLE_SPEC.radius,
    rest: 0,
  })
  return {
    rotationY: t.rotationY,
    rotationX: t.rotationX,
    position: t.position,
    distance: view === 'rest' ? restDistance(IDLE_SPEC, vp) : closeDistance(IDLE_SPEC, vp),
  }
}

/** The rectangle (screen px) the old view's picture shrinks onto. */
export function landingRect(vp: Viewport): Rect {
  return restRect(IDLE_SPEC, vp)
}

/** The pose at time t: still at the band view while the picture shrinks, in to the close view, held, out to the whole jar, turning. */
export function poseAt(t: number, vp: Viewport): IdlePose {
  const band = patchPose(vp, 'rest')
  const close = patchPose(vp, 'close')
  if (t <= APPROACH_START_S) return band
  if (t < PLAY_START_S) {
    const e = easeInOut(clamp01((t - APPROACH_START_S) / APPROACH_S))
    return { ...close, distance: band.distance * (close.distance / band.distance) ** e }
  }
  if (t < PULL_START_S) return close
  const whole: IdlePose = {
    rotationY: close.rotationY,
    rotationX: 0,
    position: [0, -JAR_HEIGHT / 2, 0],
    distance: wholeDistance(vp),
  }
  const e = easeInOut(clamp01((t - PULL_START_S) / PULL_S))
  return {
    rotationY: lerp(close.rotationY, whole.rotationY, e) - turnAngle(t - TURN_START_S),
    rotationX: lerp(close.rotationX, 0, e),
    position: [0, lerp(close.position[1], whole.position[1], e), lerp(close.position[2], whole.position[2], e)],
    distance: close.distance * (whole.distance / close.distance) ** e,
  }
}

/** Where the figures are in their loop at time t (seconds into the rig): the opening pose before and after the one loop. */
export function figuresAt(t: number): number {
  if (t < PLAY_START_S || t >= PULL_START_S) return 0
  return t - PLAY_START_S
}
