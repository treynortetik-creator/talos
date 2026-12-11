// A clip plays only where its art is shipped. `mascotArt` lists the stems under public/brand/mascot (a test keeps it equal to
// the files); a pose or a seasonal look whose stem is not listed plays the ordinary pose instead, never another pose's clip.
export const mascotArt: ReadonlySet<string> = new Set([
  'idle',
  'working',
  'talking',
  'beaming',
  'worried',
  'lie_down',
  'get_up',
  'sleep_breathe',
  'christmas_idle',
  'christmas_present',
  'christmas_lie_down',
  'christmas_get_up',
  'christmas_sleep_breathe',
  'christmas_idle_nod',
  'christmas_idle_stretch',
])
export type Pose =
  | 'idle'
  | 'working'
  | 'talking'
  | 'beaming'
  | 'worried'
  | 'lie_down'
  | 'get_up'
  | 'sleep_breathe'
  | 'idle_glance'
  | 'idle_nod'
  | 'idle_stretch'
// The gaze sheet that draws a clip's own head, by clip name (public/brand/mascot/talos-<sheet>.webp). The head follows the
// cursor only over a clip listed here, so the Christmas idle keeps its hat; any other clip keeps its own head.
export const gazeSheets: ReadonlyMap<string, string> = new Map([
  ['idle', 'head-angles'],
  ['christmas_idle', 'christmas-head-angles'],
])
// Poses with no art of their own (so far) play the ordinary idle.
const ordinary: Partial<Record<Pose, Pose>> = { idle_glance: 'idle', idle_nod: 'idle', idle_stretch: 'idle' }
export const idleVariety = ['idle_glance', 'idle_nod', 'idle_stretch'] as const
export const statePose = {
  pleased: 'idle',
  listening: 'idle',
  working: 'working',
  speaking: 'talking',
  worried: 'worried',
  beaming: 'beaming',
  sleeping: 'sleep_breathe',
} as const
export type MascotState = keyof typeof statePose

// Add one row per season. Bounds are inclusive local month/day (MMDD).
interface Season {
  name: string
  start: number
  end: number
  accessory?: string
  variants: Partial<Record<Pose, string>>
}
const seasons: Season[] = [
  {
    name: 'christmas',
    start: 1201,
    end: 1226,
    variants: {
      idle: 'christmas_idle',
      lie_down: 'christmas_lie_down',
      get_up: 'christmas_get_up',
      sleep_breathe: 'christmas_sleep_breathe',
      idle_glance: 'christmas_present',
      idle_nod: 'christmas_idle_nod',
      idle_stretch: 'christmas_idle_stretch',
    },
  },
  // Talos and his first portrait arrived on October 28.
  { name: 'birthday', start: 1028, end: 1028, accessory: 'laurel', variants: {} },
  { name: 'halloween', accessory: 'pumpkin', start: 1001, end: 1031, variants: { idle: 'halloween_idle' } },
  { name: 'st_patricks', start: 314, end: 317, variants: { idle: 'st_patricks_idle' } },
  { name: 'new_year', accessory: 'toga', start: 1231, end: 102, variants: { idle: 'new_year_idle' } },
]
const seasonOf = (date: Date) => {
  const day = 100 * (date.getMonth() + 1) + date.getDate()
  return seasons.find(({ start, end }) => (start <= end ? day >= start && day <= end : day >= start || day <= end))
}
/** True once at least one season has real art for some pose. */
export const hasSeasonalArt = (art: ReadonlySet<string> = mascotArt) =>
  seasons.some(
    (s) =>
      (s.accessory && art.has('idle')) || Object.values(s.variants).some((stem) => stem !== undefined && art.has(stem)),
  )
export function pickClip(pose: Pose, date: Date, seasonal: boolean, art: ReadonlySet<string> = mascotArt) {
  const season = seasonal ? seasonOf(date) : undefined
  const variant = season?.variants[pose]
  if (season && variant !== undefined && art.has(variant)) return { name: variant, asset: variant, season: season.name }
  const name = art.has(pose) ? pose : (ordinary[pose] ?? 'idle')
  const accessory = name === 'idle' ? season?.accessory : undefined
  return { name, asset: name, season: accessory ? season?.name : undefined, accessory }
}
