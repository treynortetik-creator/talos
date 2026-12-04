// The black-figure icon gallery a thread may wear (`Thread.icon`). The names are part of saved configs: only add. A value that
// is not a gallery name is not an error here, since `Thread.icon` also holds glyph keys and, in older configs, an emoji (the web app reads those).

/** The figures a thread can wear, in the order the picker shows them. */
export const GREEK_THREAD_ICONS = [
  'apollo',
  'artemis',
  'athena',
  'dionysus',
  'discus',
  'hephaestus',
  'hercules',
  'hermes',
  'hestia',
  'nike',
  'owl',
  'pegasus',
  'poseidon',
  'prometheus',
  'runner',
  'zeus',
  'helios',
  'nyx',
] as const
export type GreekThreadIcon = (typeof GREEK_THREAD_ICONS)[number]

/** The tile colours of the set. */
export const GREEK_TILES = ['terracotta', 'cream'] as const
export type GreekTile = (typeof GREEK_TILES)[number]

/** The gallery name in a `Thread.icon` value, or undefined for anything else (absent, a glyph key, an emoji, a future name). */
export function greekThreadIcon(value: unknown): GreekThreadIcon | undefined {
  return typeof value === 'string' && (GREEK_THREAD_ICONS as readonly string[]).includes(value)
    ? (value as GreekThreadIcon)
    : undefined
}
