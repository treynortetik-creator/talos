import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import { findOccurrences } from '../find/matches.ts'

export type PageHits = { page: number; first: number; count: number }

async function pageText(page: PDFPageProxy, signal: AbortSignal) {
  const reader = page.streamTextContent().getReader()
  const cancel = () => void reader.cancel(new Error('Search closed')).catch(() => {})
  signal.addEventListener('abort', cancel)
  try {
    let text = ''
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      if (done) break
      for (const item of value.items) if ('str' in item) text += item.str + (item.hasEOL ? ' ' : '')
    }
    return text
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

// Only counts survive the page. The visible page supplies its own text for marking.
export async function findPdf(
  pdf: PDFDocumentProxy,
  query: string,
  signal: AbortSignal,
  report: (hits: PageHits) => void,
) {
  let total = 0
  let hasText = false
  let failed = false
  for (let page = 1; page <= pdf.numPages && !signal.aborted; page++) {
    try {
      const current = await pdf.getPage(page)
      if (signal.aborted) return
      const text = await pageText(current, signal)
      if (signal.aborted) return
      if (/\S/.test(text)) hasText = true
      const count = findOccurrences(text, query).length
      if (count) report({ page, first: total, count })
      total += count
    } catch {
      failed = true
    }
  }
  if (failed) return 'Some pages could not be searched.'
  if (!hasText) return 'This PDF has no text to search.'
  return total ? '' : 'No matches'
}

/** A word may cross several spans, or share one with other matches. Keep the positioned spans intact. */
export function markPdf(container: HTMLElement, query: string) {
  const runs: { node: Element; text: string; start: number }[] = []
  let text = ''
  for (const node of container.querySelectorAll('span, br')) {
    if (node.tagName === 'BR') text += ' '
    else {
      const part = node.textContent ?? ''
      runs.push({ node, text: part, start: text.length })
      text += part
    }
  }
  const hits = findOccurrences(text, query)
  const marks: HTMLElement[][] = []
  let index = 0
  for (const run of runs) {
    const end = run.start + run.text.length
    if (!hits[index]) break
    if (hits[index][0] >= end) continue
    let offset = 0
    run.node.replaceChildren()
    while (hits[index] && hits[index][0] < end) {
      const [start, stop] = hits[index]
      const mark = document.createElement('mark')
      const from = Math.max(0, start - run.start)
      const to = stop - run.start
      mark.textContent = run.text.slice(from, to)
      run.node.append(run.text.slice(offset, from), mark)
      marks[index] ??= []
      marks[index].push(mark)
      offset = to
      if (stop > end) break
      index++
    }
    run.node.append(run.text.slice(offset))
  }
  let current: HTMLElement[] = []
  return {
    select(active: number) {
      for (const mark of current) mark.removeAttribute('aria-current')
      current = marks[active] ?? []
      for (const mark of current) mark.setAttribute('aria-current', 'true')
      current[0]?.scrollIntoView?.({ block: 'center', inline: 'center' })
    },
    clear() {
      for (const run of runs) if (run.node.childElementCount) run.node.textContent = run.text
    },
  }
}
