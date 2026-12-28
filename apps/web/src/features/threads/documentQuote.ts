import { makeQuote } from '../composer/terminalQuote.ts'
import { SKIP } from '../find/matches.ts'

const elementOf = (node: Node) => (node instanceof Element ? node : node.parentElement)
const lineOf = (node: Node) => elementOf(node)?.closest<HTMLElement>('[data-ask-line]')?.dataset.askLine
const lineLabel = (first: number, last: number) => (first === last ? `line ${first}` : `lines ${first}–${last}`)

/** Read only the selected part of one document. The starting position comes from the range, even for repeated words. */
export function documentQuote(doc: HTMLElement, range: Range) {
  const name = doc.dataset.askDocument
  if (!name || !doc.contains(range.commonAncestorContainer)) return null
  const format = doc.dataset.askFormat
  if (format === 'numbered') {
    const line = lineOf(range.commonAncestorContainer)
    if (line) return makeQuote(name, range.toString(), `line ${line}`)
    // Keep only text cells, including partial ones. A drag can end past the last cell.
    const cells = Array.from(range.cloneContents().querySelectorAll<HTMLElement>('[data-ask-line]'))
    const first = cells[0]?.dataset.askLine
    const last = cells.at(-1)?.dataset.askLine
    if (!first || !last) return null
    return makeQuote(name, cells.map((el) => el.textContent).join('\n'), lineLabel(Number(first), Number(last)))
  }

  const before = range.cloneRange()
  before.selectNodeContents(doc)
  before.setEnd(range.startContainer, range.startOffset)
  if (format === 'rendered' || doc.dataset.askPage) {
    const part = range.cloneContents()
    for (const el of part.querySelectorAll(SKIP)) el.remove()
    for (const el of part.querySelectorAll('br, p, h1, h2, h3, h4, h5, h6, li, pre, tr, td, th')) el.after('\n')
    // A rendered paragraph need not have the same line number as its source.
    const paragraph = elementOf(range.startContainer)?.closest('p')
    const place = doc.dataset.askPage
      ? `page ${doc.dataset.askPage}`
      : paragraph && doc.contains(paragraph)
        ? `paragraph ${Array.from(doc.querySelectorAll('p')).indexOf(paragraph) + 1}`
        : `character ${before.toString().length + 1} in the preview`
    return makeQuote(name, part.textContent ?? '', place)
  }

  // Each part of a large Markdown source ends just before the newline between parts.
  const source = (r: Range) =>
    format === 'source' && r.startContainer !== r.endContainer
      ? Array.from(r.cloneContents().querySelectorAll('pre'), (el) => el.textContent).join('\n')
      : r.toString()
  const first = source(before).split('\n').length
  const text = source(range)
  return makeQuote(name, text, lineLabel(first, first + text.replace(/\n$/, '').split('\n').length - 1))
}
