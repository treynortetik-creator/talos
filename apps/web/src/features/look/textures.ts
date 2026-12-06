// The jar's textures, behind one small manifest, so a new art set is new files in `assets/` plus an edit here. Each map has a
// full-size file (`hi`) and a smaller one (`lo`) on the same UVs; the roughness and normal maps are optional (without them the
// material keeps its flat values: clay 0.5, glaze 0.3). Pure, so the choice and the budget can be tested.
//
// v4 (aged): albedo 2048 or 1024 wide, one orm map (R = occlusion, G = roughness, B = metalness, unused: the clay and glaze are
// not metal) shared by both sets, and the normal map in two sizes. The files come from the art set as made, except normal_1024.webp,
// which is normal_2048.webp scaled once to 1024x512 with Pillow 11.3 (Image.resize, LANCZOS, WebP quality 95, method 6).

export interface TextureFile {
  /** file name inside assets/ */
  hi: string
  lo: string
  /** width in pixels of each, to compare with what the GPU can take */
  hiWidth: number
  loWidth: number
}
export interface TextureManifest {
  albedo: TextureFile
  /** R = ambient occlusion, G = roughness (one texture serves aoMap and roughnessMap) */
  orm?: TextureFile
  normal?: TextureFile
}
export type SetSize = 'hi' | 'lo'

export const MANIFEST: TextureManifest = {
  albedo: { hi: 'albedo_2048.webp', lo: 'albedo_1024.webp', hiWidth: 2048, loWidth: 1024 },
  orm: { hi: 'orm_1024.webp', lo: 'orm_1024.webp', hiWidth: 1024, loWidth: 1024 },
  normal: { hi: 'normal_2048.webp', lo: 'normal_1024.webp', hiWidth: 2048, loWidth: 1024 },
}

export const IDLE_ART = { atlas: 'idle_atlas.webp', patch: 'idle_patch.webp' } as const

/** The most one set of textures may weigh on the wire, for any one device: 1.2 MB. */
export const TEXTURE_BUDGET_BYTES = 1_200_000

export interface Device {
  /** navigator.deviceMemory in GB; undefined where the browser hides it (Safari) */
  deviceMemory: number | undefined
  /** the GPU's MAX_TEXTURE_SIZE */
  maxTextureSize: number
  /** the screen's width in CSS pixels */
  screenWidth: number
}
const PHONE_WIDTH = 768

/** The smaller set on a device with little memory, a small GPU limit, or (memory unknown) a phone-sized screen. */
export function pickSet(d: Device, m: TextureManifest = MANIFEST): SetSize {
  if (d.deviceMemory !== undefined && d.deviceMemory <= 4) return 'lo'
  if (d.maxTextureSize < 2048) return 'lo'
  if (d.maxTextureSize < m.albedo.hiWidth) return 'lo'
  if (d.deviceMemory === undefined && d.screenWidth < PHONE_WIDTH) return 'lo'
  return 'hi'
}

/** The file names one device loads, for the budget. */
export function filesOf(m: TextureManifest, size: SetSize): string[] {
  return [m.albedo, m.orm, m.normal].flatMap((f) => (f ? [f[size]] : []))
}

/** The urls (from the build's name-to-url table) of the set a device will load, for fetching ahead. A file the build lacks is left out. */
export function textureUrlsFor(d: Device, urls: Record<string, string>, m: TextureManifest = MANIFEST): string[] {
  return filesOf(m, pickSet(d, m)).flatMap((f) => {
    const u = urls[`./assets/${f}`]
    return u ? [u] : []
  })
}
