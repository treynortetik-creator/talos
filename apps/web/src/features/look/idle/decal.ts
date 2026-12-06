// The gift patch as a decal on the jar: a curved grid on the lathe's own surface (the same u, v as the albedo, so the normal and
// occlusion maps line up) that shows the clean clay patch with the two painted figures drawn over it, live. The figures are a
// cut-out rig (rig.ts): each frame a 2D canvas the size of the patch image is cleared to the clay, the pieces are drawn in order
// with their matrices, and the canvas is uploaded as the decal's colour map (second UV set: 0..1 across the patch). Lit like the
// jar (same maps, same lights). Part of the lazy 3D chunk.
import {
  BufferGeometry,
  CanvasTexture,
  DoubleSide,
  Float32BufferAttribute,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  MeshStandardMaterial,
  SRGBColorSpace,
  type Texture,
} from 'three'
import motion from '../assets/idle_motion.json'
import { JAR_HEIGHT, radiusAt, slopeAt } from '../jarProfile.ts'
import { IDLE_ART } from '../textures.ts'
import { drawRig, type Rig } from './rig.ts'
import { PATCH_U0, PATCH_U1, PATCH_Z0, PATCH_Z1 } from './timeline.ts'

const urls = import.meta.glob('../assets/idle_*.webp', { query: '?url', import: 'default', eager: true }) as Record<
  string,
  string
>
const rig = motion as unknown as Rig

export interface Decal {
  mesh: Mesh
  /** Draws the figures at `t` seconds into the rig loop and uploads the canvas. */
  update(t: number): void
  /** The colour map, to upload ahead of the first frame. */
  texture: Texture
  dispose(): void
}

async function image(name: string): Promise<HTMLImageElement> {
  const url = urls[`../assets/${name}`]
  if (!url) throw new Error(`the idle art is missing: ${name}`)
  const img = new Image()
  img.decoding = 'async'
  img.src = url
  await img.decode()
  return img
}

/** The patch grid: rows follow the outline's radius, a hair above the surface; uv = the jar's, uv1 = across the patch image. */
function geometry(): BufferGeometry {
  const cols = 32
  const rows = 16
  const pos: number[] = []
  const nor: number[] = []
  const uv: number[] = []
  const uv1: number[] = []
  for (let j = 0; j <= rows; j++) {
    const v = j / rows
    const z = PATCH_Z0 + v * (PATCH_Z1 - PATCH_Z0)
    const r = radiusAt(z) + 0.0015
    const slope = slopeAt(z)
    const len = Math.hypot(1, slope)
    for (let i = 0; i <= cols; i++) {
      const u = i / cols
      const around = PATCH_U0 + u * (PATCH_U1 - PATCH_U0)
      const a = 2 * Math.PI * around
      pos.push(r * Math.cos(a), z, -r * Math.sin(a))
      nor.push(Math.cos(a) / len, -slope / len, -Math.sin(a) / len)
      uv.push(around, z / JAR_HEIGHT)
      uv1.push(u, v)
    }
  }
  const idx: number[] = []
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const a = j * (cols + 1) + i
      const b = a + cols + 1
      idx.push(a, a + 1, b + 1, a, b + 1, b)
    }
  const g = new BufferGeometry()
  g.setAttribute('position', new Float32BufferAttribute(pos, 3))
  g.setAttribute('normal', new Float32BufferAttribute(nor, 3))
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2))
  g.setAttribute('uv1', new Float32BufferAttribute(uv1, 2))
  g.setIndex(idx)
  return g
}

/**
 * Loads the atlas and the clay patch and builds the decal (hidden). `maps` are the jar's own normal and orm textures, shared, not
 * owned: this decal never disposes them.
 */
export async function buildDecal(
  maps: { normal: Texture | null; orm: Texture | null },
  maxAnisotropy: number,
): Promise<Decal> {
  const [atlas, clay] = await Promise.all([image(IDLE_ART.atlas), image(IDLE_ART.patch)])
  const [W, H] = rig.size
  const clayCanvas = document.createElement('canvas')
  clayCanvas.width = W
  clayCanvas.height = H
  const cg = clayCanvas.getContext('2d') as CanvasRenderingContext2D
  cg.imageSmoothingQuality = 'high'
  cg.drawImage(clay, 0, 0, W, H)
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const g = canvas.getContext('2d') as CanvasRenderingContext2D
  const tex = new CanvasTexture(canvas)
  tex.colorSpace = SRGBColorSpace
  tex.channel = 1
  tex.anisotropy = maxAnisotropy
  tex.generateMipmaps = true
  tex.minFilter = LinearMipmapLinearFilter
  tex.magFilter = LinearFilter
  const { normal, orm } = maps
  const mat = new MeshStandardMaterial({
    map: tex,
    roughness: orm ? 1 : 0.5,
    metalness: 0,
    ...(orm ? { roughnessMap: orm, aoMap: orm } : {}),
    ...(normal ? { normalMap: normal } : {}),
    side: DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  })
  const geo = geometry()
  const mesh = new Mesh(geo, mat)
  mesh.visible = false
  mesh.frustumCulled = false
  let drawnAt = Number.NaN
  const update = (t: number) => {
    if (t === drawnAt) return
    drawnAt = t
    g.globalCompositeOperation = 'copy'
    g.drawImage(clayCanvas, 0, 0)
    g.globalCompositeOperation = 'source-over'
    drawRig(g, atlas, rig, t)
    tex.needsUpdate = true
  }
  update(0)
  return {
    mesh,
    update,
    texture: tex,
    dispose() {
      geo.dispose()
      mat.dispose()
      tex.dispose()
      canvas.width = 0
      clayCanvas.width = 0
    },
  }
}
