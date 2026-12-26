// Which group of the Memory screen a note is in (People, Projects, Decisions, Days, Other). Named here on the Mac, once, so the
// phone and the computer always agree. The note's own `type:` decides first, then its folder, then a file named after a day.
import { type MemoryNoteGroup, splitNote } from '@talos-app/protocol'

const WORDS: Record<string, MemoryNoteGroup> = {
  person: 'people',
  people: 'people',
  project: 'projects',
  projects: 'projects',
  decision: 'decisions',
  decisions: 'decisions',
  day: 'days',
  days: 'days',
  daily: 'days',
}
const wordGroup = (w: string | undefined) => (w && Object.hasOwn(WORDS, w) ? WORDS[w] : undefined)
const DAY_FILE = /^\d{4}-\d{2}-\d{2}$/

export function groupOf(path: string, text: string): MemoryNoteGroup {
  const type = /^type:[ \t]*["']?([a-z]+)/im.exec(splitNote(text).front)?.[1]?.toLowerCase()
  const byType = wordGroup(type)
  if (byType) return byType
  const parts = path.toLowerCase().split('/')
  const name = (parts.pop() as string).replace(/\.[^.]+$/, '')
  // the nearest folder that names a group
  for (const dir of parts.reverse()) {
    const g = wordGroup(dir)
    if (g) return g
  }
  return DAY_FILE.test(name) ? 'days' : 'other'
}

/**
 * False for the files an agent folder is run with, which are nobody's memories: the guide, the generated lists, the examples it
 * ships with (the same ones kit/scripts/wiki-index.py passes over), and the agent's own working lists at the top of memory/.
 */
export function isOwnNote(path: string): boolean {
  const parts = path.toLowerCase().split('/')
  const name = (parts.pop() as string).replace(/\.[^.]+$/, '')
  if (name.startsWith('_') || name === 'readme' || name === 'index' || parts.includes('examples')) return false
  return parts.length > 0 || !/^(state|handoff|tasks|rules-ledger|decisions-ledger)$/.test(name)
}
