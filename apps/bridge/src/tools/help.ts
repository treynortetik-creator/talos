// `talos_help`: the agent looks up how the app works in the Help page's own words. The text has one home, the web app's
// content.ts, imported as it is (the bridge runs from a checkout of the whole repo), so there is no copy to keep in
// step. Read only: it takes a few words and returns the parts of Help that match them.

import { HELP_SECTIONS, type Section, stripMarkers, whereText } from '../../../web/src/features/help/content.ts'
import { ALWAYS_LOAD, ok, str } from './common.ts'
import { type ToolRecord, WORKER_NO_THREAD } from './define.ts'

/** What one answer may hold, in characters; parts that do not fit are counted and left out. */
export const HELP_ANSWER_CHARS = 6000

export type HelpPart = { section: string; head: string; body: string }

const numbered = (items: string[]) => items.map((s, i) => `${i + 1}. ${stripMarkers(s)}`).join('\n')

/** One section cut into the pieces an answer is made of: a paragraph, a list of steps, or one row. */
function partsOf({ title, blocks }: Section): HelpPart[] {
  const part = (head: string, body: string): HelpPart => ({ section: title, head, body })
  return blocks.flatMap((b) => {
    switch (b.kind) {
      case 'p':
        return [part('', stripMarkers(b.text))]
      case 'steps':
        return [part('', numbered(b.items))]
      case 'where':
        return b.rows.map((r) => {
          const note = r.note ? `\n${stripMarkers(r.note)}` : ''
          return part(r.q, `Where: ${r.where.map(whereText).join('; ')}${note}`)
        })
      case 'fix':
        return b.rows.map((r) => part(r.q, numbered(r.steps)))
      case 'keys':
        return b.groups.flatMap((g) =>
          g.rows.map((r) => part(r.what, `${g.title}: ${r.keys}. ${stripMarkers(r.when)}`)),
        )
      case 'limits':
        return b.rows.map((r) => part(r.q, stripMarkers(r.a)))
      default:
        return []
    }
  })
}

export const helpParts = (): HelpPart[] => HELP_SECTIONS.flatMap(partsOf)

/** Words that say nothing about what is asked. */
const ASKING = 'a an and are be can do does for from how i in is it me my not of on or set talos the this to was'
const SKIP = new Set(`${ASKING} what when where why with you your`.split(' '))

const wordsOf = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}⌘]+/u)
    .filter(Boolean)

/** How many of the asked words a part holds (from the start of a word), and a score that favors its question and section. */
function rank(p: HelpPart, asked: string[]) {
  const spaced = (s: string) => ` ${wordsOf(s).join(' ')}`
  const head = spaced(p.head)
  const section = spaced(p.section)
  const body = spaced(p.body)
  let found = 0
  let score = 0
  for (const w of asked) {
    const needle = ` ${w}`
    const inHead = head.includes(needle) ? 3 : 0
    const points = inHead + (section.includes(needle) ? 1 : 0) + (body.includes(needle) ? 1 : 0)
    if (points > 0) found++
    score += points
  }
  return { p, found, score }
}

/** The answer to a few words or a whole question: the best matching parts, or the list of sections. */
export function helpText(query: string): string {
  const sections = `Help sections:\n${HELP_SECTIONS.map((s) => `- ${s.title}`).join('\n')}`
  // a plural is asked for by its singular, which the start of a word then matches either way
  const asked = [...new Set(wordsOf(query).filter((w) => !SKIP.has(w)))].map((w) =>
    w.length > 3 ? w.replace(/s$/, '') : w,
  )
  if (asked.length === 0) return `${sections}\nAsk again with a few words, or a section's name.`
  const ranked = helpParts()
    .map((p) => rank(p, asked))
    .filter((r) => r.found > 0)
    .sort((a, b) => b.found - a.found || b.score - a.score)
  const best = ranked[0]?.found
  if (!best) return `Nothing in Help matches. Try other words.\n${sections}`
  // parts that hold no more than half as many of the words as the best one are noise
  const hits = ranked.filter((r) => r.found * 2 > best)
  const out: string[] = []
  let size = 0
  for (const { p } of hits) {
    const text = `[${p.section}]${p.head ? ` ${p.head}` : ''}\n${p.body}`
    if (out.length > 0 && size + text.length > HELP_ANSWER_CHARS) break
    out.push(text.slice(0, HELP_ANSWER_CHARS))
    size += text.length
  }
  const left = hits.length - out.length
  if (left > 0) out.push(`(${left} more matching parts are not shown. Ask with more exact words to see them.)`)
  return out.join('\n\n')
}

export const talosHelp: ToolRecord = {
  name: 'talos_help',
  group: 'help',
  headless: true,
  ...WORKER_NO_THREAD,
  instructions: null,
  told: [],
  description:
    'How the Talos app works, from its own Help page: what a button does, where a setting is, what to try when something fails. Look here before you answer a question about Talos.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'A few words or the question. Empty lists the sections.' },
    },
    additionalProperties: false,
  },
  // loaded up front, so the sentence above is in front of the agent without a tool search
  _meta: ALWAYS_LOAD,
  async handler(_ctx, args) {
    return ok(helpText(str(args.query) ?? ''))
  },
}
