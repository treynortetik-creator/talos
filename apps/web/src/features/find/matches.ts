// Ported from t3code apps/web/src/components/chat/threadFindHighlights.ts, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// With packages/shared threadSearch.ts and threadFindBlockTags.ts.
//
// Where the typed words stand in the rows on screen, and painting them. Matches are ranges over the drawn text, painted with the
// CSS Highlight API, so no message is re-rendered and no markup is added to one.
import {
  foldForSearch,
  hasEmoji,
  hasWord,
  MAX_QUERY_CHARS,
  MAX_QUERY_TERMS,
  type SearchHitT,
} from '@talos-app/protocol'

/** One occurrence: the `n`-th in the timeline row `row`. */
export type FindMatch = { row: string; n: number; range: Range }

const ALL = 'talos-find'
const ACTIVE = 'talos-find-active'

/** Text in one of these never runs on into the text beside it. A line break is not one: it is white space. */
export const BLOCK_TAGS = new Set(
  (
    'address article aside blockquote dd details div dl dt figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li main nav ' +
    'ol p pre section summary table tbody td th thead tr ul'
  ).split(' '),
)
/** Not the words of a message: controls, times, receipts, a quoted line that only repeats another message. */
export const SKIP = '[data-find-skip], button, input, textarea, select, time, svg, style, .sr-only, [role="toolbar"]'

/** Case and accents fold away, a curly quote is a straight one, white space is a space (`fold` makes a run of it one). */
const foldChar = (ch: string): string => {
  if (/\s/.test(ch)) return ' '
  if (/[\u2018\u2019]/.test(ch)) return "'"
  if (/[\u201c\u201d]/.test(ch)) return '"'
  return foldForSearch(ch).replace(/\u03c2/g, '\u03c3')
}

type Folded = { text: string; starts: number[] | null; ends: number[] | null }
function fold(text: string): Folded {
  // plain ASCII with single spaces keeps every place, and is nearly all text: no map needed
  if (!/[^ -~\s]|\s\s/.test(text)) return { text: text.toLowerCase().replace(/\s/g, ' '), starts: null, ends: null }
  let out = ''
  const starts: number[] = []
  const ends: number[] = []
  let at = 0
  for (const ch of text) {
    const f = foldChar(ch)
    const end = at + ch.length
    at = end
    if (f === '' && ends.length) ends[ends.length - 1] = end // a combining mark belongs to the letter before it
    if (f === ' ' && out.endsWith(' ')) continue // an indented line, spaces that line up code: a run is one space
    for (let i = 0; i < f.length; i++) {
      starts.push(end - ch.length)
      ends.push(end)
    }
    out += f
  }
  return { text: out, starts, ends }
}

/** Every place `query` stands in `text`, as [start, end) in `text`. They never overlap. */
export function findOccurrences(text: string, query: string): Array<[number, number]> {
  const wanted = fold(query).text.trim()
  if (!wanted || !text) return []
  const folded = fold(text)
  const out: Array<[number, number]> = []
  for (let at = folded.text.indexOf(wanted); at >= 0; at = folded.text.indexOf(wanted, at + wanted.length)) {
    const last = at + wanted.length - 1
    out.push([folded.starts?.[at] ?? at, folded.ends?.[last] ?? last + 1])
  }
  return out
}

/**
 * The typed words as the Mac's search takes them: one phrase, because the chat looks for them side by side and in order. The
 * last word may be unfinished, unless a sign ends it. The Mac takes 12 words and 200 characters, so of a longer text it gets the
 * start. '' when there is nothing its index could hold (signs alone).
 */
export function macQuery(query: string): string {
  const all = query.replace(/"/g, ' ').trim().split(/\s+/)
  const whole = all.join(' ')
  if (!hasWord(whole) && !hasEmoji(whole)) return ''
  const sent = all
    .slice(0, MAX_QUERY_TERMS)
    .join(' ')
    .slice(0, MAX_QUERY_CHARS - 3)
    .replace(/[\ud800-\udbff]$/, '') // never half of an emoji
  return `"${sent}"${sent !== whole || /[\p{L}\p{N}\p{M}]$/u.test(whole) ? '*' : ''}`
}

/** Signs that can make the drawn text differ from the text as written: Markdown, links, entities, escapes. */
const MARKUP = /[*_~`[\]<>&\\|#$]/
/**
 * The Mac's index skips punctuation ("apricot, jam" answers `apricot jam`, every word with a c answers `c++`), so its hit may
 * not hold the words as typed. True only when the hit proves it: its snippet is the whole message, in plain text.
 */
export function ruledOut(hit: SearchHitT, query: string): boolean {
  const { snippet } = hit
  if (hit.match_in !== 'text' || hit.via === 'share') return false // more is drawn there than the snippet's own column
  if (snippet.startsWith('\u2026') || snippet.endsWith('\u2026') || MARKUP.test(snippet)) return false
  return findOccurrences(snippet, query).length === 0
}

/** Every match in the rows of `container`, top to bottom. */
export function collectMatches(container: HTMLElement, query: string): FindMatch[] {
  const out: FindMatch[] = []
  if (!query.trim()) return out
  for (const row of container.querySelectorAll<HTMLElement>('[data-find-row]')) {
    const key = row.dataset.findRow as string
    let n = 0
    let text = ''
    let nodes: { node: Node; start: number; end: number }[] = []
    const flush = () => {
      for (const [from, to] of findOccurrences(text, query)) {
        const first = nodes.find((x) => x.end > from)
        const last = nodes.find((x) => x.end >= to)
        if (!first || !last) continue
        const range = document.createRange()
        range.setStart(first.node, from - first.start)
        range.setEnd(last.node, to - last.start)
        out.push({ row: key, n: n++, range })
      }
      text = ''
      nodes = []
    }
    const visit = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = node.nodeValue ?? ''
        nodes.push({ node, start: text.length, end: text.length + value.length })
        text += value
        return
      }
      if (!(node instanceof Element)) return
      if (node.localName === 'br') {
        text += ' '
        return
      }
      const block = BLOCK_TAGS.has(node.localName)
      if (block || node.matches(SKIP)) flush()
      if (node.matches(SKIP)) return
      for (const child of node.childNodes) visit(child)
      if (block) flush()
    }
    visit(row)
    flush()
  }
  return out
}

/** Paints the matches. An engine without the Highlight API (before iOS 17.2) still scrolls to each one and counts them. */
export function paintMatches(matches: readonly FindMatch[], active: FindMatch | undefined): void {
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined') return
  if (matches.length === 0) {
    clearPaint()
    return
  }
  clearPaint()
  const rest = new Highlight()
  for (const m of matches) if (m !== active) rest.add(m.range)
  CSS.highlights.set(ALL, rest)
  CSS.highlights.set(ACTIVE, active ? new Highlight(active.range) : new Highlight())
}

export function clearPaint(): void {
  if (typeof CSS === 'undefined' || !CSS.highlights) return
  for (const name of [ALL, ACTIVE]) {
    // emptied first: Safari 17 and 18 (and so the Mac window) redraw the text for that, and not for `delete` or a new `set`
    CSS.highlights.get(name)?.clear()
    CSS.highlights.delete(name)
  }
}

const rectOf = (range: Range): DOMRect | undefined => range.getBoundingClientRect?.()

/** The match a new search stops on: the first at or below `from` (or the top of the view), else the nearest above. */
export function nearestMatch(
  matches: readonly FindMatch[],
  from: Range | undefined,
  view: HTMLElement,
): FindMatch | undefined {
  const top = view.getBoundingClientRect().top
  const below = from?.startContainer.isConnected
    ? matches.find((m) => m.range.compareBoundaryPoints(Range.START_TO_START, from) >= 0)
    : matches.find((m) => (rectOf(m.range)?.top ?? 0) >= top)
  return below ?? matches.at(-1)
}

/** Room kept above and below a match: the bar lies over the top of the chat in a wide window. */
const MARGIN_PX = 120

/** Brings a match into view inside `view`: opens a folded note, scrolls a wide code block or table, then the chat itself. True when the chat moved. */
export function revealMatch({ range }: FindMatch, view: HTMLElement): boolean {
  const parent = range.startContainer.parentElement
  for (let d = parent?.closest('details'); d; d = d.parentElement?.closest('details')) d.open = true
  for (let box = parent?.closest<HTMLElement>('pre, table'); box; box = box.parentElement?.closest('pre, table')) {
    const at = rectOf(range)
    const edge = box.getBoundingClientRect()
    if (at && at.left < edge.left) box.scrollLeft += at.left - edge.left - 16
    else if (at && at.right > edge.right) box.scrollLeft += at.right - edge.right + 16
  }
  const drawn = rectOf(range)
  const at = drawn?.height ? drawn : parent?.getBoundingClientRect()
  if (!at) return false
  const box = view.getBoundingClientRect()
  const margin = Math.min(MARGIN_PX, Math.max(0, (box.height - at.height) / 2))
  const top = box.top + margin
  const bottom = box.bottom - margin
  const by = at.top < top ? at.top - top : at.bottom > bottom ? at.bottom - bottom : 0
  if (Math.abs(by) < 1) return false
  view.scrollTop += by
  return true
}
