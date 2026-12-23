// What stands before a list item. PowerPoint names a whole style (`arabicPeriod`). Word spells the text out for each level
// (`%1.%2`), and lets several lists share one definition, each with its own changes to it.
import { at, attr, isOn, kids, whole } from './xml.ts'

const ROMAN = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
] as const

/** `n` in digits, letters or roman numerals. Digits also stand in where the others run out. */
function numeral(n: number, as: 'digits' | 'letters' | 'roman', upper: boolean): string {
  let s = ''
  // a to z, then aa, bb: 780 is thirty z's, where Word stops too
  if (as === 'letters' && n >= 1 && n <= 780) s = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.ceil(n / 26))
  if (as === 'roman' && n >= 1 && n < 4000) {
    let left = n
    for (const [v, r] of ROMAN) for (; left >= v; left -= v) s += r
  }
  return s === '' ? String(n) : upper ? s.toUpperCase() : s
}

/** What PowerPoint puts before an item: `type` is a `buAutoNum` type, such as `alphaUcParenR`. */
export function slideMarker(n: number, type: string): string {
  const as = type.startsWith('alpha') ? 'letters' : type.startsWith('roman') ? 'roman' : 'digits'
  const s = numeral(n, as, /^(alpha|roman)Uc/.test(type))
  if (type.endsWith('ParenBoth')) return `(${s})`
  if (type.endsWith('ParenR')) return `${s})`
  return type.endsWith('Plain') ? s : `${s}.`
}

/** One number of a Word list: `format` is a `numFmt`, such as `upperRoman`. A kind not known here shows as digits. */
function wordNumber(n: number, format: string): string {
  if (format === 'bullet' || format === 'none') return ''
  if (format === 'decimalZero') return String(n).padStart(2, '0')
  if (format === 'ordinal') {
    const teen = n % 100 >= 11 && n % 100 <= 13
    return `${n}${(!teen && ['th', 'st', 'nd', 'rd'][n % 10]) || 'th'}`
  }
  const as = /letter/i.test(format) ? 'letters' : /roman/i.test(format) ? 'roman' : 'digits'
  return numeral(n, as, format.startsWith('upper'))
}

/** Word's own levels go from 0 to 8. */
const DEEPEST = 8
/** Word allows far less; this keeps a made-up file from repeating a long text before every line. */
const TEXT_MAX = 100

type Level = {
  format: string
  start: number
  /** What is shown, with `%1` to `%9` standing for the numbers of those levels. */
  text: string
  /** Every number of it in digits, whatever the levels' own formats ("legal" numbering). */
  digits: boolean
  /** It starts again after an item of a level above this one: its own level unless the file says otherwise, 0 for never. */
  restart: number
  /** The paragraph style that stands for this level. */
  style: string | null
}
type List = { definition: string; levels: Level[]; starts: number[] }

function levelOf(l: Element, i: number): Level {
  const text = at(l, 'lvlText')
  return {
    format: attr(at(l, 'numFmt'), 'val') ?? 'decimal',
    start: whole(attr(at(l, 'start'), 'val'), 0, 32_767, 1),
    text: (text ? (attr(text, 'val') ?? '') : `%${i + 1}.`).slice(0, TEXT_MAX),
    digits: isOn(at(l, 'isLgl')),
    restart: whole(attr(at(l, 'lvlRestart'), 'val'), 0, i, i),
    style: attr(at(l, 'pStyle'), 'val'),
  }
}

/** The lists of a Word document, and how far each has counted. */
export class WordLists {
  private lists = new Map<string, List>()
  /** The last number given at each level. Lists that share a definition count on from each other, so this is per definition. */
  private counts = new Map<string, number[]>()
  private restarted = new Set<string>()

  /** `numbering` is the numbering part; `styleList` names the list a numbering style stands for. */
  constructor(numbering: Element | null = null, styleList: (style: string) => string | null = () => null) {
    const definitions = new Map<string, Element>()
    for (const a of kids(numbering, 'abstractNum')) definitions.set(attr(a, 'abstractNumId') ?? '', a)
    const nums = new Map<string, Element>()
    for (const n of kids(numbering, 'num')) nums.set(attr(n, 'numId') ?? '', n)
    const read = new Map<string, Level[]>()
    const levelsOf = (definition: string): Level[] => {
      const known = read.get(definition)
      if (known) return known
      const levels: Level[] = []
      for (const l of kids(definitions.get(definition), 'lvl')) {
        const i = whole(attr(l, 'ilvl'), 0, DEEPEST, -1)
        if (i >= 0) levels[i] = levelOf(l, i)
      }
      read.set(definition, levels)
      return levels
    }
    const definitionOf = (num: Element | undefined) => attr(at(num, 'abstractNumId'), 'val') ?? ''
    for (const [id, num] of nums) {
      let definition = definitionOf(num)
      // a definition may only point at a numbering style, whose own list has the levels
      const link = attr(at(definitions.get(definition), 'numStyleLink'), 'val')
      if (link !== null) definition = definitionOf(nums.get(styleList(link) ?? ''))
      const list: List = { definition, levels: [...levelsOf(definition)], starts: [] }
      for (const o of kids(num, 'lvlOverride')) {
        const i = whole(attr(o, 'ilvl'), 0, DEEPEST, -1)
        if (i < 0) continue
        const own = at(o, 'lvl')
        if (own) list.levels[i] = levelOf(own, i)
        const start = whole(attr(at(o, 'startOverride'), 'val'), 0, 32_767, -1)
        if (start >= 0) list.starts[i] = start
      }
      this.lists.set(id, list)
    }
  }

  /** The level that a paragraph's style stands for in a list; `styles` is the style and those it is based on, nearest first. */
  levelFor(id: string, styles: string[]): number {
    for (const s of styles) {
      const i = this.lists.get(id)?.levels.findIndex((l) => l?.style === s) ?? -1
      if (i >= 0) return i
    }
    return 0
  }

  /** Counts one more item and says what stands before it. Empty when there is no such list. */
  next(id: string, level: number): string {
    const list = this.lists.get(id)
    const own = list?.levels[level]
    if (!list || !own) return ''
    const counts = this.counts.get(list.definition) ?? []
    this.counts.set(list.definition, counts)
    // a level that was skipped counts as begun, so what follows it is its second item
    for (let i = 0; i < level; i++) counts[i] ??= list.starts[i] ?? list.levels[i]?.start ?? 1
    // a list with a start of its own begins there once, and counts on after that
    const first = `${id} ${level}`
    const start = this.restarted.has(first) ? undefined : list.starts[level]
    this.restarted.add(first)
    counts[level] = start ?? (counts[level] === undefined ? own.start : counts[level] + 1)
    for (let i = level + 1; i <= DEEPEST; i++) if (level < (list.levels[i]?.restart ?? i)) delete counts[i]
    if (own.format === 'bullet') return '\u2022'
    return own.text.replace(/%([1-9])/g, (_, d: string) => {
      const i = Number(d) - 1
      const n = i > level ? undefined : counts[i]
      if (n === undefined) return ''
      const format = list.levels[i]?.format ?? 'decimal'
      return wordNumber(n, own.digits && format !== 'decimalZero' ? 'decimal' : format)
    })
  }
}
