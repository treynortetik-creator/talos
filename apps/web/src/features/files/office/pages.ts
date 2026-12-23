// Word documents and PowerPoint slides as plain blocks: headings, paragraphs, lists, tables and pictures, in reading order. The
// two formats name their text the same way (`p`, `r`, `t`, `tbl`), so one walk reads both.
import { slideMarker, WordLists } from './numbering.ts'
import { symbolText } from './symbols.ts'
import { at, attr, isOn, isSet, kids, partOfType, type Rels, readXml, whole } from './xml.ts'
import type { Zip } from './zip.ts'

/** `sup` and `sub`: raised and lowered; `strike`: struck out. Without them "10" and a raised "6" would read as 106. */
export type Run = {
  text: string
  bold: boolean
  italic: boolean
  underline: boolean
  sup: boolean
  sub: boolean
  strike: boolean
}
export type Cell = { blocks: Block[]; span: number }
export type Block =
  | { type: 'text'; runs: Run[]; heading: number; marker: string; indent: number }
  | { type: 'table'; rows: Cell[][] }
  /** `part` is null for a picture that is not in the file. */
  | { type: 'picture'; part: string | null; alt: string }
  /** Something the preview cannot draw, named so its place is not taken for empty. */
  | { type: 'missing'; what: 'chart' | 'diagram' | 'object'; alt: string }
/** `hidden`: the original hides a shape here, and it is left out. */
export type Page = { blocks: Block[]; cut: boolean; hidden: boolean }

/** The most blocks shown of one document or slide: past this a phone struggles to draw them. */
const BLOCKS_MAX = 5000

/** The most runs of text: each is drawn on its own, and one paragraph can hold all of them. */
const RUNS_MAX = 20_000

/** One picture's description can stand beside every picture of a run, so each copy is cut to this. */
const ALT_MAX = 300

const PLAIN = { bold: false, italic: false, underline: false, sup: false, sub: false, strike: false }

/** What a paragraph or a style says about its list; the rest comes from the style, or the one that is based on. */
type InList = { id: string | null; level: number | null }
type Style = InList & { heading: number; basedOn: string | null }

const inList = (pPr: Element | null): InList => {
  const num = at(pPr, 'numPr')
  const level = whole(attr(at(num, 'ilvl'), 'val'), 0, 8, -1)
  return { id: attr(at(num, 'numId'), 'val'), level: level < 0 ? null : level }
}

const BULLETS = new Set(['buNone', 'buChar', 'buBlip', 'buAutoNum'])
const bulletOf = (pPr: Element | null): Element | undefined => [...kids(pPr)].find((c) => BULLETS.has(c.localName))

/** Text Word and PowerPoint keep in the file but do not show: tracked deletions, field codes, the older copy of a drawing. */
const UNSEEN = new Set(['pPr', 'rPr', 'del', 'moveFrom', 'instrText', 'delText', 'rt'])

/** What a frame holds when it is not a table or a picture, by the address that names its kind. */
const missing = (data: Element | null): 'chart' | 'diagram' | null =>
  (/\/(chart|diagram)(ex)?$/.exec(attr(data, 'uri') ?? '')?.[1] as 'chart' | 'diagram' | undefined) ?? null

/** What follows a paragraph: a block, or a text box still to read. */
type After = Block | Element

class Walk {
  left = BLOCKS_MAX
  runsLeft = RUNS_MAX
  cut = false
  hidden = false
  /** The numbered list open at each level of a slide's text box: its kind and start, and the last number given. */
  private open: { kind: string; n: number }[] = []
  constructor(
    private rels: Rels,
    private styles: Map<string, Style> = new Map(),
    private lists = new WordLists(),
  ) {}

  private add(out: Block[], b: Block): void {
    if (this.left > 0) out.push('alt' in b ? { ...b, alt: b.alt.slice(0, ALT_MAX) } : b)
    else this.cut = true
    this.left--
  }

  /** Reads every block under `el` into `out`. */
  blocks(el: Element | null, out: Block[] = [], plain = false): Block[] {
    for (const c of kids(el)) {
      if (this.cut) break
      if (c.localName === 'p') this.paragraph(c, out, plain)
      else if (c.localName === 'tbl') this.table(c, out)
      else if (c.localName === 'AlternateContent') this.blocks(at(c, 'Choice') ?? at(c, 'Fallback'), out, plain)
      else if (!UNSEEN.has(c.localName)) this.blocks(c, out, plain) // a content control, a tracked insertion
    }
    return out
  }

  private table(el: Element, out: Block[]): void {
    const rows: Cell[][] = []
    this.add(out, { type: 'table', rows })
    for (const tr of kids(el, 'tr')) {
      if (this.cut) break
      const row: Cell[] = []
      for (const tc of kids(tr, 'tc')) {
        if (attr(tc, 'hMerge') === '1') continue // PowerPoint keeps the covered cells of a wide one
        this.open = []
        const span = Number(attr(at(tc, 'tcPr', 'gridSpan'), 'val') ?? attr(tc, 'gridSpan') ?? 1)
        row.push({ blocks: this.blocks(tc, [], true), span: Math.min(Math.max(span || 1, 1), 100) })
        if (--this.left < 0) this.cut = true
      }
      rows.push(row)
      if (--this.left < 0) this.cut = true
    }
  }

  /** `box` is what a slide's text box gives its paragraphs: a title's heading, bullets from the layout, its own list style. */
  paragraph(
    p: Element,
    out: Block[],
    plain = false,
    box: { heading?: number; bullets?: boolean; styles?: Element | null } = {},
  ): void {
    const runs: Run[] = []
    const after: After[] = []
    this.inline(p, PLAIN, runs, after)
    const pPr = at(p, 'pPr')
    const style = this.styleOf(attr(at(pPr, 'pStyle'), 'val'))
    // a paragraph may turn off or re-level the list its style names
    const own = inList(pPr)
    const list = own.id ?? style.id
    const level =
      list === null
        ? whole(attr(pPr, 'lvl'), 0, 8, 0)
        : (own.level ?? style.level ?? this.lists.levelFor(list, style.chain))
    const bullet = bulletOf(pPr) ?? bulletOf(at(box.styles, `lvl${level + 1}pPr`))
    const kind = bullet?.localName ?? (box.bullets ? 'buChar' : 'buNone')
    // a paragraph without a number ends the lists at its level and deeper, also when it is empty; a shallower list goes on
    if (kind !== 'buAutoNum') this.open.length = Math.min(this.open.length, level)
    const mark = at(pPr, 'rPr')
    const gone = isOn(at(mark, 'vanish')) || at(mark, 'del') !== null || at(mark, 'moveFrom') !== null
    const text = runs.some((r) => r.text.trim() !== '')
    // Word numbers an empty line too, and shows the number; PowerPoint does not
    let marker = list !== null && (text || !gone) ? this.lists.next(list, level) : ''
    if (text || marker) {
      if (bullet && kind === 'buAutoNum') marker = this.numbered(level, bullet)
      else if (kind !== 'buNone') marker = '\u2022'
      this.add(out, {
        type: 'text',
        runs,
        heading: box.heading ?? (plain ? 0 : style.heading),
        marker,
        indent: marker ? level : 0,
      })
    }
    // a text box is read after the line it hangs on, so its numbers come after that line's
    for (const b of after)
      if (b instanceof Element) this.blocks(b, out)
      else this.add(out, b)
  }

  private styleOf(first: string | null): InList & { heading: number; chain: string[] } {
    const all = { heading: 0, id: null as string | null, level: null as number | null, chain: [] as string[] }
    for (let name = first; name !== null && all.chain.length < 10; ) {
      const s = this.styles.get(name)
      if (!s) break
      all.chain.push(name)
      all.heading ||= s.heading
      all.id ??= s.id
      all.level ??= s.level
      name = s.basedOn
    }
    return all
  }

  /** The next number of a slide's list. Another kind of number, or another start, is another list. */
  private numbered(level: number, auto: Element): string {
    const type = attr(auto, 'type') ?? 'arabicPeriod'
    const start = whole(attr(auto, 'startAt'), 1, 32_767, 1)
    const kind = `${type} ${start}`
    const was = this.open[level]
    const n = was?.kind === kind ? was.n + 1 : start
    this.open.length = Math.min(this.open.length, level + 1) // a deeper list starts again
    this.open[level] = { kind, n }
    return slideMarker(n, type)
  }

  /** Adds text to a paragraph, joined to the text before it when both look the same: Word splits a sentence at every edit. */
  private say(runs: Run[], r: Run): void {
    const last = runs.at(-1)
    if (r.text === '') return
    const same =
      last &&
      last.bold === r.bold &&
      last.italic === r.italic &&
      last.underline === r.underline &&
      last.sup === r.sup &&
      last.sub === r.sub &&
      last.strike === r.strike
    if (same) last.text += r.text
    else if (--this.runsLeft < 0) this.cut = true
    else runs.push(r)
  }

  private inline(el: Element, look: Omit<Run, 'text'>, runs: Run[], after: After[], alt = ''): void {
    let described = alt
    for (const c of kids(el)) {
      if (this.cut) break
      const say = (text: string) => this.say(runs, { text, ...look })
      switch (c.localName) {
        case 't':
          say(c.textContent ?? '')
          break
        case 'tab':
          say('\t')
          break
        case 'br':
        case 'cr':
          say('\n')
          break
        case 'sym':
          say(symbolText(attr(c, 'font'), attr(c, 'char')))
          break
        case 'noBreakHyphen':
          say('-')
          break
        case 'r': {
          const rPr = at(c, 'rPr')
          if (isOn(at(rPr, 'vanish'))) break
          const has = (word: string, slide: string) => isOn(at(rPr, word)) || isSet(attr(rPr, slide))
          // Word names these as elements, a slide as attributes: `baseline` is how far above or below the line
          const raised = attr(at(rPr, 'vertAlign'), 'val')
          const baseline = Number.parseFloat(attr(rPr, 'baseline') ?? '0')
          const struck = attr(rPr, 'strike')
          const own = {
            bold: has('b', 'b'),
            italic: has('i', 'i'),
            underline: has('u', 'u'),
            sup: raised === 'superscript' || baseline > 0,
            sub: raised === 'subscript' || baseline < 0,
            strike: isOn(at(rPr, 'strike')) || isOn(at(rPr, 'dstrike')) || (struck !== null && struck !== 'noStrike'),
          }
          this.inline(c, own, runs, after, described)
          break
        }
        case 'docPr':
          described = attr(c, 'descr') ?? ''
          break
        case 'blip':
        case 'imagedata': {
          const id = attr(c, 'embed', true) ?? attr(c, 'id', true)
          after.push({ type: 'picture', part: this.rels.get(id ?? '')?.target ?? null, alt: described })
          break
        }
        case 'txbxContent':
          after.push(c)
          break
        case 'graphicData': {
          const what = missing(c)
          if (what) after.push({ type: 'missing', what, alt: described })
          else this.inline(c, look, runs, after, described)
          break
        }
        case 'AlternateContent': {
          const one = at(c, 'Choice') ?? at(c, 'Fallback')
          if (one) this.inline(one, look, runs, after, described)
          break
        }
        default:
          if (!UNSEEN.has(c.localName)) this.inline(c, look, runs, after, described)
      }
    }
  }

  private picture(pic: Element, alt: string, out: Block[]): void {
    const id = attr(at(pic, 'blipFill', 'blip'), 'embed', true)
    const own = attr(at(pic, 'nvPicPr', 'cNvPr'), 'descr') ?? ''
    this.add(out, { type: 'picture', part: this.rels.get(id ?? '')?.target ?? null, alt: own || alt })
  }

  /** The shapes of a slide, in the order they are stacked, each as text, a table or a picture. */
  shapes(tree: Element | null, titles: Block[], out: Block[]): void {
    for (const s of kids(tree)) {
      if (this.cut) break
      const name = s.localName
      const about = [...kids(s)].find((c) => /^nv\w*Pr$/.test(c.localName)) // `nvSpPr`, `nvPicPr`, and so on
      if (isSet(attr(at(about, 'cNvPr'), 'hidden'))) this.hidden = true
      else if (name === 'grpSp') this.shapes(s, titles, out)
      else if (name === 'AlternateContent') this.shapes(at(s, 'Choice') ?? at(s, 'Fallback'), titles, out)
      else if (name === 'sp') {
        const ph = at(s, 'nvSpPr', 'nvPr', 'ph')
        const kind = attr(ph, 'type')
        if (kind === 'sldNum' || kind === 'dt' || kind === 'ftr') continue
        const title = kind === 'title' || kind === 'ctrTitle'
        // a slide's main text has bullets from its layout unless a paragraph turns them off
        const bullets = ph !== null && (kind === null || kind === 'obj')
        this.open = []
        const styles = at(s, 'txBody', 'lstStyle')
        for (const p of kids(at(s, 'txBody'), 'p'))
          this.paragraph(p, title ? titles : out, false, { heading: title ? 1 : 0, bullets, styles })
      } else if (name === 'graphicFrame') {
        const data = at(s, 'graphic', 'graphicData')
        const tbl = at(data, 'tbl')
        // a file inside the slide carries a picture of itself, which is what PowerPoint shows
        const pic = data?.getElementsByTagNameNS('*', 'pic')[0]
        const alt = attr(at(about, 'cNvPr'), 'descr') ?? ''
        if (tbl) this.table(tbl, out)
        else if (pic) this.picture(pic, alt, out)
        else this.add(out, { type: 'missing', what: missing(data) ?? 'object', alt })
      } else if (name === 'pic') this.picture(s, '', out)
    }
  }
}

export async function readWord(zip: Zip, root: Element, rels: Rels): Promise<Page> {
  const part = async (type: string) => {
    const name = partOfType(rels, type)
    return name && zip.has(name) ? await readXml(zip, name) : null
  }
  const styles = new Map<string, Style>()
  for (const s of kids(await part('styles'), 'style')) {
    const name = attr(at(s, 'name'), 'val') ?? ''
    styles.set(attr(s, 'styleId') ?? '', {
      heading: Number(/^heading ([1-6])$/i.exec(name)?.[1] ?? (/^title$/i.test(name) ? 1 : 0)),
      ...inList(at(s, 'pPr')),
      basedOn: attr(at(s, 'basedOn'), 'val'),
    })
  }
  const lists = new WordLists(await part('numbering'), (style) => styles.get(style)?.id ?? null)
  const walk = new Walk(rels, styles, lists)
  const blocks = walk.blocks(at(root, 'body'))
  return { blocks, cut: walk.cut, hidden: walk.hidden }
}

export function readSlide(root: Element, rels: Rels): Page {
  const walk = new Walk(rels)
  const titles: Block[] = []
  const rest: Block[] = []
  walk.shapes(at(root, 'cSld', 'spTree'), titles, rest)
  return { blocks: [...titles, ...rest], cut: walk.cut, hidden: walk.hidden }
}
