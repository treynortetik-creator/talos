// The black-figure icon set (public/icons/greek): which art there is, which tile colour is drawn, and where the files are.
//
// The small files are made from the 512 px tiles with macOS `sips -Z` (this Mac has no WebP encoder), from the folder that
// holds them, once per size and tile. Regenerate with:
//   REPO=<this repo>; for f in *-terracotta.png *-cream.png; do for s in 28 56 96; do sips -Z $s "$f" --out "$REPO/apps/web/public/icons/greek/${f%.png}-$s.png"; done; done
// Display sizes run from 18 to 48 px: the 28, 56 and 96 px files are offered as `w` candidates with `sizes` set to the draw size,
// so each place gets a sharp one. Add a name here only with all six files (two tiles, three sizes).
import { GREEK_TILES, type GreekTile, greekThreadIcon } from '@talos-app/protocol'
import { useSyncExternalStore } from 'react'

/** The nav icons, one per place. */
export const GREEK_NAV_ICONS = [
  'mascot',
  'needs',
  'search',
  'newthread',
  'terminal',
  'files',
  'settings',
  'bug',
  'nyx',
] as const
export type GreekNavIcon = (typeof GREEK_NAV_ICONS)[number]

/** Every name that has art on disk: the nav icons, the gallery figures. */
export const GREEK_ART_NAMES: readonly string[] = [
  'apollo',
  'artemis',
  'athena',
  'bug',
  'dionysus',
  'discus',
  'files',
  'hephaestus',
  'hercules',
  'hermes',
  'hestia',
  'helios',
  'mascot',
  'needs',
  'newthread',
  'nike',
  'nyx',
  'owl',
  'pegasus',
  'poseidon',
  'prometheus',
  'runner',
  'search',
  'settings',
  'terminal',
  'zeus',
]
const HAS_ART = new Set(GREEK_ART_NAMES)
export const hasGreekArt = (name: string) => HAS_ART.has(name)

export const GREEK_FILE_PX = [28, 56, 96] as const
export type GreekSrc = { src: string; srcSet: string; sizes: string }
/** The files of one named tile, as width candidates for an image drawn `size` px wide (the browser picks by its pixel ratio). */
export function greekSrc(name: string, tile: GreekTile, size = 28): GreekSrc {
  const f = (px: number) => `/icons/greek/${name}-${tile}-${px}.png`
  const fallback = GREEK_FILE_PX.find((px) => px >= size) ?? 96
  return {
    src: f(fallback),
    srcSet: GREEK_FILE_PX.map((px) => `${f(px)} ${px}w`).join(', '),
    sizes: `${size}px`,
  }
}

/** What a `Thread.icon` value draws, or undefined when it is not a gallery name with art. */
export function threadGreekArt(icon: string | undefined): string | undefined {
  const name = greekThreadIcon(icon)
  return name !== undefined && hasGreekArt(name) ? name : undefined
}

// ---- The tile colour: a device setting, like light/dark and text size (never sent anywhere) ---------------------------
export const TILE_KEY = 'talos-icon-tile'
export const DEFAULT_TILE: GreekTile = 'terracotta'
/** The tiles' colours as the PNGs draw them (sampled from the art), for glyphs drawn on a tile in CSS (TileGlyph). */
export const TILE_FILL: Record<GreekTile, string> = { terracotta: '#b95731', cream: '#efe3c7' }
/** The black-figure ink on either tile. */
export const TILE_INK = '#1b1512'
const subs = new Set<() => void>()

export function getIconTile(): GreekTile {
  try {
    const v = localStorage.getItem(TILE_KEY)
    if ((GREEK_TILES as readonly string[]).includes(v ?? '')) return v as GreekTile
  } catch {}
  return DEFAULT_TILE
}

export function setIconTile(tile: GreekTile) {
  try {
    if (tile === DEFAULT_TILE) localStorage.removeItem(TILE_KEY)
    else localStorage.setItem(TILE_KEY, tile)
  } catch {}
  for (const s of subs) s()
}

if (typeof window !== 'undefined') {
  // another tab on this device changed it
  window.addEventListener('storage', (e) => {
    if (e.key === TILE_KEY || e.key === null) for (const s of subs) s()
  })
}

export function useIconTile(): GreekTile {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    getIconTile,
    () => DEFAULT_TILE,
  )
}
