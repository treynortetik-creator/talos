// The jar as three.js objects, built in code from the same numbers as the Blender scene that made the approved clip
// (scene_base.py): the lathe of the smoothed outline, two handles, the mouth cap, the band atlas as the base colour. Part of
// the lazy 3D chunk. This file is the seam to the art: another jar means another `buildJar`, nothing else changes.
import {
  BufferGeometry,
  CanvasTexture,
  CatmullRomCurve3,
  CircleGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  SRGBColorSpace,
  type Texture,
  TextureLoader,
  TubeGeometry,
  Vector3,
} from 'three'
import { AROUND, JAR_HEIGHT, radiusAt, SMOOTH } from './jarProfile.ts'
import { SLOT_SPECS, type SlotSpec } from './jarSpec.ts'
import { nameOnlyDraw, type PanelDraw, paintDraw, SMALL_TEXTURE } from './panelDraw.ts'
import { IDLE_ART, MANIFEST, pickSet, type TextureFile, textureUrlsFor } from './textures.ts'

export interface Jar {
  group: Group
  /** The 12 panels, in slot order; each is a curved patch lying on the surface. */
  panels: Mesh[]
  /** Draws one panel (a canvas texture made now, not part of the atlas). */
  setPanel(slotIndex: number, draw: PanelDraw, size: { w: number; h: number }, crisp?: boolean): void
  /** The textures of the drawn panels, to upload ahead of the first frame. */
  textures(): Texture[]
  /** The jar's own textures (the maps and the blank cartouche), uploaded one per slice while the stage is built. */
  baseTextures: Texture[]
  /** The jar's normal and occlusion/roughness maps, shared with anything lying on the surface (the idle scene's decal). */
  maps: { normal: Texture | null; orm: Texture | null }
  /** The most the GPU filters anisotropically. */
  maxAnisotropy: number
  /** Takes a panel off the jar (the live screen has taken its place). */
  hidePanel(slotIndex: number): void
  /**
   * Ends one switch's use of the jar: the drawn panels' textures and canvases and the lifted copies go, every panel is back on the
   * shared blank one and visible. The renderer's programs and the jar's own textures stay, so the next switch pays for no compile.
   */
  resetPanels(): void
  /** Puts the drawn-panel material on one panel, so a warm-up draw compiles its program (undone by `resetPanels`). */
  prime(): void
  /**
   * A copy of a drawn panel as its own mesh, not part of the jar: it starts exactly on the curved patch (as the jar stands now)
   * and `set(t)` moves every point of it toward where `flat(u, v)` says (u, v in 0..1 across the panel, v up), so it lifts off the
   * surface and un-curves. It draws with the panel's own texture. The caller adds `mesh` to the scene and disposes of it with the jar.
   */
  liftPanel(
    slotIndex: number,
    flat: (u: number, v: number) => [number, number, number],
  ): { mesh: Mesh; set(t: number): void }
  dispose(): void
}

const GLAZE = 0x030201

/** One curved patch on the surface at a slot: a grid whose rows follow the outline's radius, a hair above the surface. */
function panelGeometry(s: SlotSpec): BufferGeometry {
  const cols = 24
  const rows = 8
  const a0 = (s.angleDeg * Math.PI) / 180
  const pos: number[] = []
  const uv: number[] = []
  for (let j = 0; j <= rows; j++) {
    const v = j / rows
    const y = s.z + (v - 0.5) * s.panelH
    const r = radiusAt(y) + 0.002
    for (let i = 0; i <= cols; i++) {
      const u = i / cols
      // the arc runs with the angle: left to right as seen facing the panel
      const a = a0 + ((u - 0.5) * s.panelW) / s.radius
      pos.push(r * Math.cos(a), y, -r * Math.sin(a))
      uv.push(u, v)
    }
  }
  const idx: number[] = []
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const a = j * (cols + 1) + i
      const b = a + cols + 1
      idx.push(a, b, a + 1, a + 1, b, b + 1)
    }
  const g = new BufferGeometry()
  g.setAttribute('position', new Float32BufferAttribute(pos, 3))
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2))
  g.setIndex(idx)
  g.computeVertexNormals()
  return g
}

/** scene_base.py's lathe: rows of the smoothed outline, `AROUND` segments, uv = (j / AROUND, z / height). */
function lathe(): BufferGeometry {
  const pos: number[] = []
  const nor: number[] = []
  const uv: number[] = []
  const n = SMOOTH.length
  for (let i = 0; i < n; i++) {
    const [z, r] = SMOOTH[i] as readonly [number, number]
    const a = SMOOTH[Math.max(0, i - 1)] as readonly [number, number]
    const b = SMOOTH[Math.min(n - 1, i + 1)] as readonly [number, number]
    const slope = b[0] === a[0] ? 0 : (b[1] - a[1]) / (b[0] - a[0])
    const len = Math.hypot(1, slope)
    for (let j = 0; j <= AROUND; j++) {
      const ang = (2 * Math.PI * j) / AROUND
      const c = Math.cos(ang)
      const s = Math.sin(ang)
      pos.push(r * c, z, -r * s)
      nor.push(c / len, -slope / len, -s / len)
      uv.push(j / AROUND, z / JAR_HEIGHT)
    }
  }
  const idx: number[] = []
  for (let i = 0; i < n - 1; i++)
    for (let j = 0; j < AROUND; j++) {
      const a = i * (AROUND + 1) + j
      const b = a + AROUND + 1
      idx.push(a, a + 1, b + 1, a, b + 1, b)
    }
  const g = new BufferGeometry()
  g.setAttribute('position', new Float32BufferAttribute(pos, 3))
  g.setAttribute('normal', new Float32BufferAttribute(nor, 3))
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2))
  g.setIndex(idx)
  return g
}

/** The Blender handle: four (radius, height) points at an angle, smooth through them (a Catmull-Rom curve stands in for AUTO Bezier handles). */
function handle(angleDeg: number): TubeGeometry {
  const a = (angleDeg * Math.PI) / 180
  const pts = [
    [0.22, 1.8],
    [0.58, 1.88],
    [0.72, 1.62],
    [0.6, 1.44],
  ].map(([r, z]) => new Vector3((r as number) * Math.cos(a), z as number, -(r as number) * Math.sin(a)))
  return new TubeGeometry(new CatmullRomCurve3(pts, false, 'centripetal'), 48, 0.035, 8, false)
}

function canvasOf(draw: PanelDraw, size: { w: number; h: number }): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = size.w
  c.height = size.h
  const g = c.getContext('2d')
  if (g) paintDraw(g, draw, size.w, size.h)
  return c
}

const urls_ = import.meta.glob('./assets/*.webp', { query: '?url', import: 'default', eager: true }) as Record<
  string,
  string
>

/** A texture whose image is decoded already (off the main thread, where the browser can), so its upload does not decode it. */
async function load(url: string): Promise<Texture> {
  const tex = await new Promise<Texture>((resolve, reject) => {
    new TextureLoader().load(url, resolve, undefined, () => reject(new Error('the jar texture did not load')))
  })
  const img = tex.image as { decode?: () => Promise<void> } | null
  await img?.decode?.().catch(() => {}) // a decode the browser refuses here is done at the upload, as before
  return tex
}

/** Warms the browser cache at low priority for the first jar switch and the idle scene. */
export function prefetchTextures(): void {
  const urls = textureUrlsFor(
    {
      deviceMemory: (navigator as { deviceMemory?: number }).deviceMemory,
      maxTextureSize: 16384, // the GPU's own limit is only known once there is a renderer; this guesses the usual
      screenWidth: Math.min(window.screen?.width || window.innerWidth, window.innerWidth),
    },
    urls_,
  )
  const idleUrls = Object.values(IDLE_ART).map((name) => urls_[`./assets/${name}`])
  for (const url of [...urls, ...idleUrls]) {
    if (!url) continue
    const img = new Image()
    img.fetchPriority = 'low'
    img.decoding = 'async'
    img.src = url
  }
}

export interface GpuLimits {
  maxAnisotropy: number
  maxTextureSize: number
}

/** Builds the jar, waiting for its texture files (same origin; the smaller set on a device with little memory). */
/** How many of the jar's own textures there are (`Jar.baseTextures`, at most): the maps and the blank cartouche. */
export const BASE_TEXTURES = 4

/**
 * The jar: its texture files fetched and decoded, then (after `pace`, when given: the stage's wait for a quiet page) its
 * materials, geometry and cartouche put together.
 */
export async function buildJar(gpu: GpuLimits, pace?: () => Promise<void>): Promise<Jar> {
  const { maxAnisotropy } = gpu
  const size = pickSet({
    deviceMemory: (navigator as { deviceMemory?: number }).deviceMemory,
    maxTextureSize: gpu.maxTextureSize,
    screenWidth: Math.min(window.screen?.width || window.innerWidth, window.innerWidth),
  })
  const file = (f: TextureFile | undefined) => {
    const url = f ? urls_[`./assets/${f[size]}`] : undefined
    return url ? load(url) : Promise.resolve(null)
  }
  const [atlas, orm, normalMap] = await Promise.all([file(MANIFEST.albedo), file(MANIFEST.orm), file(MANIFEST.normal)])
  if (!atlas) throw new Error('the jar texture is missing')
  await pace?.()
  atlas.colorSpace = SRGBColorSpace
  atlas.anisotropy = maxAnisotropy
  // The orm map (R = occlusion, G = roughness) serves both; the roughness value then scales it, so 1. Without one the clay is flat
  // 0.5. aoMap reads the first UV set (texture.channel 0, the default in this three.js), the one the lathe already has.
  const clay = new MeshStandardMaterial({
    map: atlas,
    roughness: orm ? 1 : 0.5,
    metalness: 0,
    ...(orm ? { roughnessMap: orm, aoMap: orm } : {}),
    ...(normalMap ? { normalMap } : {}),
  })
  // handles and cap have no UVs: a plain dark, slightly worn glaze, no maps
  const glaze = new MeshStandardMaterial({ color: GLAZE, roughness: 0.6, metalness: 0 })
  const group = new Group()
  const geometries: BufferGeometry[] = []
  const add = (g: BufferGeometry, m: MeshStandardMaterial): Mesh => {
    geometries.push(g)
    const mesh = new Mesh(g, m)
    group.add(mesh)
    return mesh
  }
  add(lathe(), clay)
  add(handle(0), glaze)
  add(handle(180), glaze)
  const cap = new CircleGeometry(0.3, 64)
  cap.rotateX(-Math.PI / 2)
  add(cap, glaze).position.y = 2.0
  glaze.side = DoubleSide

  // one shared blank cartouche for the panels with nothing on them; a panel that is drawn gets a texture of its own
  const blank = new CanvasTexture(canvasOf(nameOnlyDraw(null), SMALL_TEXTURE))
  blank.colorSpace = SRGBColorSpace
  const blankMat = new MeshStandardMaterial({ map: blank, roughness: 0.3, metalness: 0, side: DoubleSide })
  // One drawn-panel material per slot, kept for the life of the jar: its program stays compiled between switches (a material that
  // is disposed takes its program with it when it is the last user). Between switches each shows the blank cartouche's texture.
  const pool = SLOT_SPECS.map(() => new MeshBasicMaterial({ map: blank, side: DoubleSide, toneMapped: false }))
  const drawn = new Map<number, { tex: CanvasTexture; canvas: HTMLCanvasElement }>()
  const lifts: BufferGeometry[] = []
  const panels = SLOT_SPECS.map((s) => add(panelGeometry(s), blankMat))
  return {
    group,
    panels,
    baseTextures: [atlas, orm, normalMap, blank].filter((t): t is Texture => t !== null), // BASE_TEXTURES at most
    maps: { normal: normalMap, orm },
    maxAnisotropy,
    setPanel(i, draw, size, crisp = false) {
      const canvas = canvasOf(draw, size)
      const tex = new CanvasTexture(canvas)
      tex.colorSpace = SRGBColorSpace
      tex.anisotropy = maxAnisotropy
      if (crisp) {
        // drawn at about the size it shows at: no mip levels, so the text stays as sharp as the live screen's
        tex.generateMipmaps = false
        tex.minFilter = LinearFilter
      }
      const old = drawn.get(i)
      // unlit: the panel must read as the screen it stands for, not as clay in the key light
      const mat = pool[i] as MeshBasicMaterial
      mat.map = tex
      mat.needsUpdate = true
      old?.tex.dispose()
      if (old) old.canvas.width = 0
      drawn.set(i, { tex, canvas })
      ;(panels[i] as Mesh).material = mat
    },
    liftPanel(i, flat) {
      const src = (panels[i] as Mesh).geometry
      group.updateMatrixWorld(true)
      const pos = src.getAttribute('position')
      const uv = src.getAttribute('uv')
      const from: number[] = []
      const to: number[] = []
      const v = new Vector3()
      for (let k = 0; k < pos.count; k++) {
        v.fromBufferAttribute(pos, k).applyMatrix4(group.matrixWorld)
        from.push(v.x, v.y, v.z)
        to.push(...flat(uv.getX(k), uv.getY(k)))
      }
      const g = new BufferGeometry()
      g.setAttribute('position', new Float32BufferAttribute(from.slice(), 3))
      g.setAttribute('uv', uv.clone())
      g.setIndex(src.getIndex())
      lifts.push(g)
      const mesh = new Mesh(g, (panels[i] as Mesh).material)
      mesh.frustumCulled = false
      const attr = g.getAttribute('position')
      return {
        mesh,
        set(t) {
          for (let k = 0; k < from.length; k++)
            attr.array[k] = (from[k] as number) + ((to[k] as number) - (from[k] as number)) * t
          attr.needsUpdate = true
        },
      }
    },
    textures() {
      return [...drawn.values()].map((d) => d.tex)
    },
    hidePanel(i) {
      const p = panels[i]
      if (p) p.visible = false
    },
    resetPanels() {
      for (const [i, { tex, canvas }] of drawn) {
        const mat = pool[i] as MeshBasicMaterial
        mat.map = blank
        tex.dispose()
        canvas.width = 0 // give the pixels back now, not when the page next collects
      }
      drawn.clear()
      for (const g of lifts) g.dispose()
      lifts.length = 0
      for (const p of panels) {
        p.material = blankMat
        p.visible = true
      }
    },
    prime() {
      ;(panels[0] as Mesh).material = pool[0] as MeshBasicMaterial
    },
    dispose() {
      for (const g of [...geometries, ...lifts]) g.dispose()
      for (const m of [clay, glaze, blankMat, ...pool]) m.dispose()
      for (const { tex, canvas } of drawn.values()) {
        tex.dispose()
        canvas.width = 0
      }
      blank.dispose()
      for (const t of [atlas, orm, normalMap]) t?.dispose()
    },
  }
}
