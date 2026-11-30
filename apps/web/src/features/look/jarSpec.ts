// Where each of the 12 panels sits on the jar: a typed, trimmed copy of slots.json (the jar's own numbers: height of the
// panel centre, panel size, surface radius there, the band's height). Metres, glTF Y-up; a point at angle a, height y and
// radius r is [r cos a, y, -r sin a]. `tilt` (how far the jar leans so the surface at the panel faces the camera) comes from the
// outline's slope at that height. The main bundle needs this at once, to know the panel's rectangle before the 3D chunk loads.
import { slopeAt } from './jarProfile.ts'
import { type Slot, slotAt } from './slots.ts'

export interface SlotSpec {
  id: string
  /** degrees around the axis */
  angleDeg: number
  /** height of the panel centre */
  z: number
  panelW: number
  panelH: number
  /** surface radius at the panel centre */
  radius: number
  /** height of the band the panel sits in */
  bandH: number
  /** radians the jar leans (top toward the camera when positive) */
  tilt: number
}

// band: z centre, panel w, panel h, radius, band height (slots.json)
const BANDS = [
  { z: 0.51, w: 0.3129, h: 0.176, r: 0.5187, bandH: 0.22 }, // lower
  { z: 0.92, w: 0.5689, h: 0.32, r: 0.7327, bandH: 0.4 }, // main
  { z: 1.28, w: 0.2844, h: 0.16, r: 0.7136, bandH: 0.2 }, // upper
] as const

export function slotSpec(slot: Slot): SlotSpec {
  const b = BANDS[slot.band] as (typeof BANDS)[number]
  return {
    id: slot.id,
    angleDeg: slot.angleDeg,
    z: b.z,
    panelW: b.w,
    panelH: b.h,
    radius: b.r,
    bandH: b.bandH,
    tilt: Math.atan(-slopeAt(b.z)),
  }
}

export const SLOT_SPECS: readonly SlotSpec[] = Array.from({ length: 12 }, (_, i) => slotSpec(slotAt(i)))

/** The jar's vertical field of view in the 3D scene. */
export const FOV_DEG = 30
/** The Blender camera hint: the band fills 1/2.3 of the view's height; the close view is 0.62 of that distance. */
export const BAND_VIEW = 2.3
