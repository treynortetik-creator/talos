// The live screen is placed at `restRect`: the drawn panel on the jar must cover the same rectangle at rest, or the hand-off jumps.
import { Euler, PerspectiveCamera, Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import { jarTransform, poseOf, restDistance, restRect } from '../../src/features/look/framing.ts'
import { radiusAt } from '../../src/features/look/jarProfile.ts'
import { FOV_DEG, SLOT_SPECS } from '../../src/features/look/jarSpec.ts'

/** Where the panel's edges really land on screen (px), through three's own camera, jar transform and the surface outline. */
function projected(i: number, vp: { w: number; h: number }) {
  const s = SLOT_SPECS[i]
  const pose = poseOf(s, vp)
  const t = jarTransform(pose)
  const cam = new PerspectiveCamera(FOV_DEG, vp.w / vp.h, 0.02, 20)
  cam.position.set(0, 0, restDistance(s, vp))
  cam.lookAt(0, 0, 0)
  cam.updateMatrixWorld()
  cam.updateProjectionMatrix()
  const e = new Euler(t.rotationX, t.rotationY, 0)
  const a0 = (s.angleDeg * Math.PI) / 180
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const u of [-0.5, 0, 0.5])
    for (const v of [-0.5, 0, 0.5]) {
      const y = s.z + v * s.panelH
      const r = radiusAt(y) + 0.002
      const a = a0 + (u * s.panelW) / s.radius
      const p = new Vector3(r * Math.cos(a), y, -r * Math.sin(a)).applyEuler(e).add(new Vector3(...t.position))
      p.project(cam)
      const px = ((p.x + 1) / 2) * vp.w
      const py = ((1 - p.y) / 2) * vp.h
      minX = Math.min(minX, px)
      maxX = Math.max(maxX, px)
      minY = Math.min(minY, py)
      maxY = Math.max(maxY, py)
    }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

describe('the panel on the jar covers the rectangle the live screen is placed at', () => {
  for (const vp of [
    { w: 1440, h: 900 },
    { w: 393, h: 852 },
  ])
    it(`every slot, at ${vp.w}x${vp.h}, within 2% of the screen`, () => {
      for (let i = 0; i < 12; i++) {
        const want = restRect(SLOT_SPECS[i], vp)
        const got = projected(i, vp)
        const tol = 0.02
        expect(Math.abs(got.x - want.x) / vp.w, `slot ${i} x`).toBeLessThan(tol)
        expect(Math.abs(got.y - want.y) / vp.h, `slot ${i} y`).toBeLessThan(tol)
        expect(Math.abs(got.w - want.w) / vp.w, `slot ${i} w`).toBeLessThan(tol)
        expect(Math.abs(got.h - want.h) / vp.h, `slot ${i} h`).toBeLessThan(tol)
      }
    })
})
