import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  arriveDistance,
  closeDistance,
  jarTransform,
  leaveDistance,
  lerpPose,
  panelRect,
  poseOf,
  restDistance,
  restRect,
  turnDelta,
} from '../../src/features/look/framing.ts'
import { AROUND, catmull, JAR_HEIGHT, PROFILE, radiusAt, SMOOTH } from '../../src/features/look/jarProfile.ts'
import { SLOT_SPECS } from '../../src/features/look/jarSpec.ts'

interface JsonSlot {
  id: string
  angle_deg: number
  z_center_m: number
  panel_w_m: number
  panel_h_m: number
  surface_radius_m: number
  band_z0_m: number
  band_z1_m: number
  center_gltf: [number, number, number]
}
const json = JSON.parse(readFileSync(join(__dirname, 'slots.json'), 'utf8')) as { slots: JsonSlot[] }

describe('the jar in code matches the approved scene', () => {
  it('has the Blender outline: 17 points, 12 steps per segment, 160 around', () => {
    expect(PROFILE).toHaveLength(17)
    expect(SMOOTH).toHaveLength(16 * 12 + 1)
    expect(AROUND).toBe(160)
    expect(catmull(PROFILE, 12)).toEqual(SMOOTH)
    expect(SMOOTH[0]).toEqual([0, 0.3])
    expect(SMOOTH[SMOOTH.length - 1]).toEqual([JAR_HEIGHT, 0.31])
  })

  it('keeps the 12 slots of slots.json, in the same order as the thread map', () => {
    const order = ['lower', 'main', 'upper']
    const sorted = [...json.slots].sort(
      (a, b) => order.indexOf(a.id.split('-')[0] as string) - order.indexOf(b.id.split('-')[0] as string),
    )
    expect(sorted.map((s) => s.id)).toEqual(SLOT_SPECS.map((s) => s.id))
    sorted.forEach((j, i) => {
      const s = SLOT_SPECS[i]
      expect(s.angleDeg).toBe(j.angle_deg)
      expect(s.z).toBe(j.z_center_m)
      expect(s.panelW).toBe(j.panel_w_m)
      expect(s.panelH).toBe(j.panel_h_m)
      expect(s.radius).toBe(j.surface_radius_m)
      expect(s.bandH).toBeCloseTo(j.band_z1_m - j.band_z0_m, 6)
    })
  })

  it('has every slot centre on the surface within 1 mm, in slots.json own coordinates', () => {
    for (const j of json.slots) {
      const [x, y, z] = j.center_gltf
      const a = (j.angle_deg * Math.PI) / 180
      expect(Math.abs(x - j.surface_radius_m * Math.cos(a)), j.id).toBeLessThan(0.001)
      expect(Math.abs(z + j.surface_radius_m * Math.sin(a)), j.id).toBeLessThan(0.001)
      expect(Math.abs(Math.hypot(x, z) - radiusAt(y)), j.id).toBeLessThan(0.001)
    }
  })
})

describe('framing', () => {
  const landscape = { w: 1440, h: 900 }
  const portrait = { w: 393, h: 852 }

  it('turns the jar so the panel faces the camera, centred on the origin', () => {
    for (const s of SLOT_SPECS) {
      const p = poseOf(s, landscape)
      const t = jarTransform(p)
      const a = p.angle
      // the panel centre in jar space, then yaw about y, then lean about x, then the offset
      const local = [p.radius * Math.cos(a), p.z, -p.radius * Math.sin(a)]
      const cy = Math.cos(t.rotationY)
      const sy = Math.sin(t.rotationY)
      const x1 = local[0] * cy + (local[2] as number) * sy
      const z1 = -local[0] * sy + (local[2] as number) * cy
      const cx = Math.cos(t.rotationX)
      const sx = Math.sin(t.rotationX)
      const y2 = (local[1] as number) * cx - z1 * sx
      const z2 = (local[1] as number) * sx + z1 * cx
      expect(x1 + t.position[0], s.id).toBeCloseTo(0, 9)
      expect(y2 + t.position[1], s.id).toBeCloseTo(0, 9)
      expect(z2 + t.position[2], s.id).toBeCloseTo(0, 9)
      // its outward direction (cos a, 0, -sin a) ends up pointing along +z before the lean
      const nz = -Math.cos(a) * sy - Math.sin(a) * cy
      expect(nz, s.id).toBeCloseTo(1, 9)
    }
  })

  it('gives every panel the same share of the screen height at rest, on a landscape screen', () => {
    for (const s of SLOT_SPECS) {
      const r = restRect(s, landscape)
      expect(r.h / landscape.h, s.id).toBeCloseTo(s.panelH / (s.bandH * 2.3), 2)
      // the panel's centre is the screen's centre; its edges are not quite symmetric about it (the surface curves away)
      expect(Math.abs(r.x + r.w / 2 - landscape.w / 2) / landscape.w).toBeLessThan(0.02)
      expect(Math.abs(r.y + r.h / 2 - landscape.h / 2) / landscape.h).toBeLessThan(0.03)
    }
  })

  it('keeps a panel inside a portrait screen, and the close view fills the width', () => {
    for (const s of SLOT_SPECS) {
      const r = restRect(s, portrait)
      expect(r.w, s.id).toBeLessThanOrEqual(portrait.w * 0.72)
      const close = panelRect(s, portrait, closeDistance(s, portrait))
      expect(close.w, s.id).toBeLessThanOrEqual(portrait.w * 1.005)
      expect(close.w >= portrait.w * 0.97 || close.h >= portrait.h * 0.97, s.id).toBe(true)
      expect(restDistance(s, portrait)).toBeGreaterThan(closeDistance(s, portrait))
    }
  })

  it('pulls back from the close view to the band view and in again', () => {
    const s = SLOT_SPECS[5]
    expect(leaveDistance(s, landscape, 0)).toBeCloseTo(closeDistance(s, landscape), 9)
    expect(leaveDistance(s, landscape, 1)).toBeCloseTo(restDistance(s, landscape), 9)
    expect(arriveDistance(s, landscape, 0)).toBeCloseTo(restDistance(s, landscape), 9)
    expect(arriveDistance(s, landscape, 1)).toBeCloseTo(closeDistance(s, landscape), 9)
  })

  it('takes the short way round, and a full turn for the same panel', () => {
    expect(turnDelta(0.1, 0.1 + Math.PI / 2, false)).toBeCloseTo(Math.PI / 2, 9)
    expect(turnDelta(0.1, 2 * Math.PI - 0.1, false)).toBeCloseTo(-0.2, 9)
    expect(turnDelta(1, 1, true)).toBeCloseTo(2 * Math.PI, 9)
    const a = poseOf(SLOT_SPECS[5], landscape)
    expect(lerpPose(a, a, 1, true).angle).toBeCloseTo(a.angle + 2 * Math.PI, 9)
    expect(lerpPose(a, a, 1, true).z).toBe(a.z)
  })
})
