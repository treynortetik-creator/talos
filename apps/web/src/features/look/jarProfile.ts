// The jar's outline, ported exactly from the Blender scene that made the approved clip (scene_base.py): 17 (height, radius)
// points in metres, smoothed with the same Catmull-Rom (12 steps per segment). Small and pure: the main bundle needs it to
// know where each panel sits; the geometry itself is built in the lazy chunk from the same numbers.

export const JAR_HEIGHT = 2.06
/** Segments around the axis, as in the Blender scene. */
export const AROUND = 160
/** (height z, radius r) */
export const PROFILE: ReadonlyArray<readonly [number, number]> = [
  [0, 0.3],
  [0.04, 0.3],
  [0.07, 0.24],
  [0.14, 0.17],
  [0.22, 0.22],
  [0.4, 0.42],
  [0.65, 0.62],
  [0.95, 0.74],
  [1.2, 0.74],
  [1.4, 0.64],
  [1.55, 0.46],
  [1.66, 0.3],
  [1.72, 0.25],
  [1.9, 0.24],
  [1.96, 0.3],
  [2.02, 0.33],
  [2.06, 0.31],
]

/** scene_base.py `catmull`: the end points are doubled, `n` samples per segment, the last point appended. */
export function catmull(pts: ReadonlyArray<readonly [number, number]>, n = 12): Array<[number, number]> {
  const out: Array<[number, number]> = []
  const P = [pts[0], ...pts, pts[pts.length - 1]] as Array<readonly [number, number]>
  for (let i = 1; i < P.length - 2; i++) {
    const p0 = P[i - 1] as readonly [number, number]
    const p1 = P[i] as readonly [number, number]
    const p2 = P[i + 1] as readonly [number, number]
    const p3 = P[i + 2] as readonly [number, number]
    for (let k = 0; k < n; k++) {
      const t = k / n
      const c = (a: number, b: number, c2: number, d: number) =>
        0.5 * (2 * b + (-a + c2) * t + (2 * a - 5 * b + 4 * c2 - d) * t * t + (-a + 3 * b - 3 * c2 + d) * t ** 3)
      out.push([c(p0[0], p1[0], p2[0], p3[0]), c(p0[1], p1[1], p2[1], p3[1])])
    }
  }
  out.push([...(pts[pts.length - 1] as readonly [number, number])] as [number, number])
  return out
}

/** The smoothed outline, (z, r) from the foot to the lip. */
export const SMOOTH: ReadonlyArray<readonly [number, number]> = catmull(PROFILE)

/** The surface radius at height z (linear between the smoothed samples). */
export function radiusAt(z: number): number {
  const last = SMOOTH[SMOOTH.length - 1] as readonly [number, number]
  if (z >= last[0]) return last[1]
  for (let i = 0; i < SMOOTH.length - 1; i++) {
    const a = SMOOTH[i] as readonly [number, number]
    const b = SMOOTH[i + 1] as readonly [number, number]
    if (z >= a[0] && z <= b[0]) return b[0] === a[0] ? a[1] : a[1] + ((b[1] - a[1]) * (z - a[0])) / (b[0] - a[0])
  }
  return (SMOOTH[0] as readonly [number, number])[1]
}

/** dr/dz at height z, from a symmetric step of 1 cm. */
export function slopeAt(z: number): number {
  const h = 0.01
  return (radiusAt(z + h) - radiusAt(z - h)) / (2 * h)
}
