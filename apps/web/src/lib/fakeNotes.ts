// Made-up notes for the fake client: `?fake_memory=full` fills Memory with sixty of them (screenshots, trying the graph),
// `?fake_memory=empty` is an agent's first day. Without the switch the fake Mac keeps its three small notes (fakeV2.ts).
import type { MemoryLinkT } from '@talos-app/protocol'

export const FAKE_GROUPS = ['people', 'projects', 'decisions', 'days']
const NAMES: string[][] = [
  [
    'Mila, my sister',
    'Ben from the choir',
    'Dr. Okada, dentist',
    'Rosa next door',
    'Uncle Theo',
    'Pia, the plumber',
    'Coach Lena',
    'Sam at the bank',
    'Omar, bike shop',
    'Aunt Vera',
    'Choir board',
    'Jun, piano teacher',
  ],
  [
    'Family cookbook',
    'Lake trip',
    'Choir website',
    'Garden shed',
    'Kitchen repaint',
    'Piano lessons',
    'Theo turns 70',
    'Photo albums',
    'New bike',
    'Spring concert',
    'Vegetable beds',
    'Tax papers',
    'Attic cleanup',
    'Holiday cards',
  ],
  [
    'Cabin, not the hotel',
    'No calls after 6 pm',
    'Print the cookbook',
    'Sage green walls',
    'Choir pays for hosting',
    'Shed behind the pear tree',
    'Lessons on Thursdays',
    'One trip a year by train',
    'Repair the old bike',
    'Cards by post',
    'Budget for the shed',
    'Phones off at dinner',
    'Water early',
    'Keep the red chair',
  ],
]
const LINKS: Array<[string, string[]]> = [
  [
    'Family cookbook',
    [
      'Mila, my sister',
      'Aunt Vera',
      'Uncle Theo',
      'Print the cookbook',
      'Photo albums',
      'Theo turns 70',
      'Holiday cards',
      'December 25',
      'December 21',
      'December 14',
    ],
  ],
  [
    'Lake trip',
    [
      'Mila, my sister',
      'Cabin, not the hotel',
      'One trip a year by train',
      'New bike',
      'Uncle Theo',
      'December 24',
      'December 22',
      'December 18',
      'December 9',
    ],
  ],
  [
    'Choir website',
    [
      'Ben from the choir',
      'Choir board',
      'Choir pays for hosting',
      'Spring concert',
      'December 23',
      'December 17',
      'December 11',
    ],
  ],
  [
    'Garden shed',
    [
      'Rosa next door',
      'Shed behind the pear tree',
      'Budget for the shed',
      'Vegetable beds',
      'December 20',
      'December 13',
    ],
  ],
  ['Kitchen repaint', ['Sage green walls', 'Pia, the plumber', 'Keep the red chair', 'December 19', 'December 8']],
  ['Piano lessons', ['Jun, piano teacher', 'Lessons on Thursdays', 'Spring concert', 'December 16', 'December 10']],
  ['Theo turns 70', ['Uncle Theo', 'Aunt Vera', 'Mila, my sister', 'December 12']],
  ['New bike', ['Omar, bike shop', 'Repair the old bike', 'December 15']],
  ['Vegetable beds', ['Water early', 'Rosa next door', 'December 7']],
  ['Tax papers', ['Sam at the bank', 'Budget for the shed', 'December 6']],
  ['Holiday cards', ['Cards by post', 'Aunt Vera']],
  ['Attic cleanup', ['Photo albums', 'Keep the red chair']],
  ['No calls after 6 pm', ['Phones off at dinner', 'Ben from the choir']],
  ['Coach Lena', ['New bike', 'December 10']],
  ['Dr. Okada, dentist', ['December 16']],
  ['December 24', ['Holiday cards', 'Mila, my sister']],
  ['December 25', ['Phones off at dinner']],
]

const slug = (name: string) => {
  const day = /^December (\d+)$/.exec(name)
  if (day) return `2026-12-${(day[1] as string).padStart(2, '0')}`
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}
const LAKE_TRIP = `One week in July with [[mila-my-sister|Mila]]. We take the train and rent bikes there.

We chose the [[cabin-not-the-hotel|cabin, not the hotel]]. It has a kitchen and a boat.

Still open: who feeds the cat.
`

export function fakeNotes(): Record<string, string> | null {
  const mode = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('fake_memory')
  if (mode === 'empty') return {}
  if (mode !== 'full') return null
  const out: Record<string, string> = {}
  const days = Array.from({ length: 20 }, (_, i) => `December ${25 - i}`)
  for (const [g, names] of [...NAMES, days].entries())
    for (const name of names) {
      const links = LINKS.find(([from]) => from === name)?.[1] ?? []
      const more = links.map((x) => `[[${slug(x)}]]`).join(', ')
      // the trip's other links are in its first lines, as a real note keeps them
      const body = name === 'Lake trip' ? LAKE_TRIP : `Notes about this. ${more ? `See ${more}.` : ''}\n`
      const front = name === 'Lake trip' ? `---\nrelated: ${more}\n---\n` : ''
      out[`${FAKE_GROUPS[g]}/${slug(name)}.md`] = `${front}# ${name}\n\n${body}`
    }
  return out
}

/** When a made-up note changed: in the order of the names above, from yesterday on. */
export function fakeChanged(path: string): string {
  const [dir, file] = path.split('/')
  const names = NAMES[FAKE_GROUPS.indexOf(dir ?? '')]
  const at = names?.findIndex((n) => `${slug(n)}.md` === file) ?? -1
  if (at < 0) return '2026-10-28T15:00:00.000Z'
  // the picture's order: the trip first among the projects
  const rank = dir === 'projects' && at < 4 ? [1, 0, 3, 2][at] : at
  return new Date(Date.now() - 86_400_000 - (rank ?? 0) * 60_000).toISOString()
}

export function fakeLinks(body: string, paths: string[]): MemoryLinkT[] {
  return [...new Map([...body.matchAll(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g)].map((m) => [m[0], m])).values()].map(
    (m) => ({
      text: m[2] ?? (m[1] as string),
      root_id: 'notes',
      path: paths.find((p) => p.endsWith(`${m[1]}.md`)) ?? null,
    }),
  )
}
