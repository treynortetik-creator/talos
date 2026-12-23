// The words of a formatted message, for the places that show it on one line. Read from the parser that draws the message, so
// what goes is exactly the markup: a heading's #, emphasis marks, link targets, code ticks, table bars.
import { parseMarkdown } from './markdown.ts'

/** A preview shows 90 characters at most; parsing a very long reply for it would be wasted work. */
const READ_CHARS = 4000

/**
 * One entry per line of words. A table's rows (cells joined by a middle dot) are left out when the message has other words:
 * on one line they say nothing. Empty when the text is only marks.
 */
export function markdownLines(text: string): string[] {
  const words: string[] = []
  const rows: string[] = []
  let row: string[] | null = null
  for (const t of parseMarkdown(text.slice(0, READ_CHARS))) {
    if (t.type === 'tr_open') row = []
    else if (t.type === 'tr_close') {
      if (row) rows.push(row.filter(Boolean).join(' \u00b7 '))
      row = null
    } else {
      const content = t.children
        ? t.children.map((c) => (c.type === 'softbreak' || c.type === 'hardbreak' ? '\n' : c.content)).join('')
        : t.content
      if (row) {
        if (t.type === 'inline') row.push(content.replace(/\s+/g, ' ').trim())
      } else words.push(...content.split('\n'))
    }
  }
  const said = (lines: string[]) => lines.map((l) => l.trim()).filter(Boolean)
  const own = said(words)
  return own.length > 0 ? own : said(rows)
}

/** A message's text as one line: without markup when it is markdown, every character kept when it is plain. */
export function oneLine(text: string, format: 'markdown' | 'plain' | undefined): string {
  const words = format === 'markdown' ? markdownLines(text).join(' ') : ''
  return (words || text).replace(/\s+/g, ' ').trim()
}
