// The idle scene's two painted figures are a cut-out rig: twelve flat pieces in one atlas, moved every frame from a small
// keyframe file (assets/idle_motion.json). Nothing is pre-rendered. This is the evaluator: for a time it returns the pieces in
// draw order, each with the 2D matrix that carries the piece from where it rests to where it is drawn. Pure, no DOM, so it is
// tested against values from the art set's own reference player (test/look/idle-rig.test.ts).
//
// Rotation is in degrees, positive clockwise on screen (y down). Matrices are canvas order [a, b, c, d, e, f]:
// x' = a*x + c*y + e, y' = b*x + d*y + f.

/** [t, v0.., ease]: the ease named on a key applies to the segment that starts there. */
export type Key = readonly (number | string)[]
export interface Channels {
  rot?: readonly Key[]
  off?: readonly Key[]
  scale?: readonly Key[]
  /** idle sway added to the rotation: [amplitude in degrees, period in seconds, phase in cycles] */
  osc?: ReadonlyArray<readonly [number, number, number]>
}
/** The cup lists the hand that holds it over time: the block with the greatest `from` not after t applies. */
export interface AttachBlock extends Channels {
  from: number
  to: number
  parent: string
  order: number
}
export interface Track extends Channels {
  attach?: readonly AttachBlock[]
}
export interface RigPiece {
  x: number
  y: number
  w: number
  h: number
  order: number
  parent?: string | null
  /** the joint in patch pixels */
  pivot_world: readonly [number, number]
  /** [sx, sy, w, h] inside the atlas image */
  atlas: readonly [number, number, number, number]
}
export interface Rig {
  duration: number
  /** the patch image's size in pixels: where every piece's x, y is measured */
  size: readonly [number, number]
  eases: Readonly<Record<string, readonly [number, number, number, number]>>
  pieces: Readonly<Record<string, RigPiece>>
  tracks: Readonly<Record<string, Track>>
}
export type Matrix = [number, number, number, number, number, number]
export interface Posed {
  name: string
  piece: RigPiece
  order: number
  matrix: Matrix
}

/** CSS cubic-bezier easing: solves x(s) = u by bisection and returns y(s). */
export function bezier([x1, y1, x2, y2]: readonly [number, number, number, number], u: number): number {
  if (u <= 0) return 0
  if (u >= 1) return 1
  let lo = 0
  let hi = 1
  for (let i = 0; i < 40; i++) {
    const s = (lo + hi) / 2
    const x = 3 * (1 - s) ** 2 * s * x1 + 3 * (1 - s) * s * s * x2 + s ** 3
    if (x < u) lo = s
    else hi = s
  }
  const s = (lo + hi) / 2
  return 3 * (1 - s) ** 2 * s * y1 + 3 * (1 - s) * s * s * y2 + s ** 3
}

/** The value of one channel at time t (n numbers per key); null when the channel has no keys. */
export function channel(keys: readonly Key[] | undefined, t: number, n: number, eases: Rig['eases']): number[] | null {
  if (!keys || keys.length === 0) return null
  const vals = (k: Key) => k.slice(1, 1 + n) as number[]
  const first = keys[0] as Key
  if (t <= (first[0] as number)) return vals(first)
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i] as Key
    const b = keys[i + 1] as Key
    const ta = a[0] as number
    const tb = b[0] as number
    if (ta <= t && t < tb) {
      const u = (t - ta) / (tb - ta)
      const name = a[1 + n] as string | undefined
      const curve = name === undefined || name === 'linear' ? undefined : eases[name]
      const e = name === 'hold' ? 0 : curve ? bezier(curve, u) : u
      const bv = vals(b)
      return vals(a).map((v, j) => v * (1 - e) + (bv[j] as number) * e)
    }
  }
  return vals(keys[keys.length - 1] as Key)
}

/** Canvas-order affine product A * B. */
export function mul(A: Matrix, B: Matrix): Matrix {
  const [a, b, c, d, e, f] = A
  const [g, h, i, j, k, l] = B
  return [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f]
}

function activeBlock(track: Track, t: number): Channels & { parent?: string; order?: number } {
  if (!track.attach) return track
  let cur = track.attach[0] as AttachBlock
  for (const blk of track.attach) if (t >= blk.from - 1e-9) cur = blk
  return cur
}

/** The pieces at time t (seconds; the caller loops it with `t % rig.duration`), in draw order, each with its world matrix. */
export function evalRig(rig: Rig, t: number): Posed[] {
  const world: Record<string, Matrix> = {}
  const blocks: Record<string, ReturnType<typeof activeBlock>> = {}
  for (const n of Object.keys(rig.pieces)) blocks[n] = activeBlock(rig.tracks[n] ?? {}, t)
  const get = (n: string): Matrix => {
    const have = world[n]
    if (have) return have
    const p = rig.pieces[n] as RigPiece
    const blk = blocks[n] as ReturnType<typeof activeBlock>
    const parent = blk.parent !== undefined ? blk.parent : p.parent
    const [px, py] = p.pivot_world
    let deg = (channel(blk.rot, t, 1, rig.eases) ?? [0])[0] as number
    for (const [amp, period, phase] of blk.osc ?? []) deg += amp * Math.sin(2 * Math.PI * (t / period + phase))
    const [dx, dy] = (channel(blk.off, t, 2, rig.eases) ?? [0, 0]) as [number, number]
    const [sx, sy] = (channel(blk.scale, t, 2, rig.eases) ?? [1, 1]) as [number, number]
    const r = (deg * Math.PI) / 180
    const cs = Math.cos(r)
    const sn = Math.sin(r)
    const a = cs * sx
    const b = sn * sx
    const c = -sn * sy
    const d = cs * sy
    // local = T(off) * T(pivot) * R(rot) * S(scale) * T(-pivot)
    const local: Matrix = [a, b, c, d, dx + px - (a * px + c * py), dy + py - (b * px + d * py)]
    const m = parent ? mul(get(parent), local) : local
    world[n] = m
    return m
  }
  return Object.keys(rig.pieces)
    .map((name) => {
      const blk = blocks[name] as ReturnType<typeof activeBlock>
      const piece = rig.pieces[name] as RigPiece
      return { name, piece, order: blk.order !== undefined ? blk.order : piece.order, matrix: get(name) }
    })
    .sort((p, q) => p.order - q.order)
}

/** Draws the figures at time t onto a 2D context the size of `rig.size` (it is not cleared here). */
export function drawRig(g: CanvasRenderingContext2D, atlas: CanvasImageSource, rig: Rig, t: number): void {
  for (const { piece, matrix } of evalRig(rig, t)) {
    const [sx, sy, w, h] = piece.atlas
    g.setTransform(matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5])
    g.drawImage(atlas, sx, sy, w, h, piece.x, piece.y, w, h)
  }
  g.setTransform(1, 0, 0, 1, 0, 0)
}
