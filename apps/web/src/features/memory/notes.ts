// The notes as Memory shows them: each with its group (named by the Mac), a name a person knows it by, and what it is linked to.
// The list, the open note and the graph all read this one model, so they never disagree.
import { MEMORY_NOTE_GROUPS, type MemoryNoteGroup } from '@talos-app/protocol'
import { dayForm } from '../../lib/format.ts'
import type { MemoryGraph } from '../../lib/v2Client.ts'

export type Note = {
  /** Its place in `Notes.all`, which is what the links count by. */
  i: number
  root: string
  path: string
  name: string
  group: MemoryNoteGroup
  /** ms since 1970 */
  changed: number
  links: number[]
}
export type Notes = {
  all: Note[]
  edges: Array<[number, number]>
  groups: Array<{ group: MemoryNoteGroup; notes: Note[] }>
  total: number
}

const DAY = /(?:^|\/)(\d{4})-(\d{2})-(\d{2})\.[^./]+$/

/** "December 25", and "December 25, 2025" in another year: a day's note is known by its day, whatever its first line says. */
export function noteName(title: string, path: string, group: MemoryNoteGroup, nowMs = Date.now()): string {
  const m = group === 'days' ? DAY.exec(path) : null
  if (!m) return title
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  const year = d.getFullYear() !== new Date(nowMs).getFullYear()
  return d.toLocaleDateString([], { month: 'long', day: 'numeric', ...(year ? { year: 'numeric' } : {}) })
}

/** Named by its day, wherever it lies. */
export const isDay = (path: string): boolean => DAY.test(path)

/** A note's name from its place alone, for a sent message until its title is known (noteTitle.ts): "projects/lake-trip.md" is "Lake trip", a day's note is its day. */
export function nameOfPath(path: string): string {
  const base = (path.split('/').pop() as string).replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ')
  return noteName(base.charAt(0).toUpperCase() + base.slice(1), path, 'days')
}

/** The newest first; days by the day they are about. */
const newest = (a: Note, b: Note) =>
  a.group === 'days' && b.group === 'days'
    ? (DAY.exec(b.path)?.[0] ?? '').localeCompare(DAY.exec(a.path)?.[0] ?? '') || b.changed - a.changed
    : b.changed - a.changed || a.name.localeCompare(b.name)

/** Null from an older Mac, which does not name the groups. */
export function notesOf(g: MemoryGraph): Notes | null {
  const { groups, changed } = g
  if (!groups || !changed) return null
  const all = g.nodes.map((n, i): Note => {
    const group = MEMORY_NOTE_GROUPS[groups[i] ?? -1] ?? 'other'
    const name = noteName(n.title, n.path, group)
    return {
      i,
      root: g.roots[n.root]?.id ?? '',
      path: n.path,
      name,
      group,
      changed: (changed[i] ?? 0) * 1000,
      links: [],
    }
  })
  for (const [a, b] of g.edges) {
    all[a]?.links.push(b)
    all[b]?.links.push(a)
  }
  const rank = (n: number) => MEMORY_NOTE_GROUPS.indexOf((all[n] as Note).group)
  for (const n of all) n.links.sort((a, b) => rank(a) - rank(b) || newest(all[a] as Note, all[b] as Note))
  return {
    all,
    edges: g.edges,
    groups: MEMORY_NOTE_GROUPS.map((group) => ({
      group,
      notes: all.filter((n) => n.group === group).sort(newest),
    })).filter((x) => x.notes.length > 0),
    total: g.total,
  }
}

/** "Changed yesterday", "Changed on Monday", "Changed on December 3". */
export function changedLine(ms: number, nowMs = Date.now()): string {
  const form = dayForm(ms, nowMs)
  if (form === 'today' || form === 'yesterday') return `Changed ${form}`
  const d = new Date(ms)
  if (form === 'weekday') return `Changed on ${d.toLocaleDateString([], { weekday: 'long' })}`
  const year = form === 'year' ? ({ year: 'numeric' } as const) : {}
  return `Changed on ${d.toLocaleDateString([], { month: 'long', day: 'numeric', ...year })}`
}

const stemOf = (path: string) => path.toLowerCase().replace(/\.[^./]+$/, '')

/** The name of the note a `[[link]]` means; for one that is not there, its words without the dashes. */
export function linkNames(notes: Notes): (target: string) => string {
  const byLast = new Map<string, Note[]>()
  for (const n of notes.all) {
    const last = stemOf(n.path).split('/').pop() as string
    byLast.set(last, [...(byLast.get(last) ?? []), n])
  }
  return (target) => {
    const want = stemOf(target.replace(/#.*$/, '').trim())
    const last = want.split('/').pop() as string
    const same = byLast.get(last) ?? []
    return (same.find((n) => `/${stemOf(n.path)}`.endsWith(`/${want}`)) ?? same[0])?.name ?? last.replace(/[-_]+/g, ' ')
  }
}

// the note's own marks: its first block, also cut off at either end; a link cut off at either end; whole links; headings and the like
const OWN =
  /^---\s[\s\S]*?\s---\s+|^---\s+|^…[^\n]*\n(?:[\w-]+:[^\n]*\n|[ \t]*-[^\n]*\n)*---\s+|(?<=^…)[^[\]\n|]*(?:\||\]\])|\[\[([^\]|\n]*)(?:\|([^\]\n]*))?(?:\]\]|\]?…?$)|\[([^\]\n]*)\]\([^)\s]*\)|(?:^|(?<=\s))#{1,6}\s+|\]\]|\*\*|`/g

/** A found line as a person reads it: links by their note's name, without the note's own marks and without its title in front. */
export function plainSnippet(
  text: string,
  marks: ReadonlyArray<readonly [number, number]>,
  title = '',
  nameOf: (target: string) => string = (t) => t,
) {
  let out = ''
  // where each character of `text` begins and ends up; one inside a replaced link stands for all of its words
  const begin: number[] = []
  const end: number[] = []
  const put = (upTo: number, words: string) => {
    while (begin.length < upTo) {
      begin.push(out.length)
      end.push(out.length + words.length)
    }
    out += words
  }
  const keep = (upTo: number) => {
    while (begin.length < upTo) put(begin.length + 1, text[begin.length] as string)
  }
  for (const m of text.matchAll(OWN)) {
    keep(m.index)
    const [all, target, alias, words] = m
    const cut = target !== undefined && !all.endsWith(']]')
    const name = alias ?? words ?? (target === undefined || cut ? '' : nameOf(target))
    put(m.index + all.length, cut ? `${name.replace(/[\]…]+$/, '')}…` : name)
  }
  keep(text.length)
  const lead = /^\s*/.exec(out)?.[0].length ?? 0
  const rest = out.slice(lead)
  const from = title && rest.startsWith(title) && !/^\S/.test(rest.slice(title.length)) ? lead + title.length : lead
  const skip = from + (/^\s*/.exec(out.slice(from))?.[0].length ?? 0)
  const moved = marks.map(
    ([a, b]) => [Math.max(0, (begin[a] ?? 0) - skip), (end[b - 1] ?? 0) - skip] as [number, number],
  )
  return { snippet: out.slice(skip), marks: moved.filter(([a, b]) => b > a) }
}
