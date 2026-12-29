// Ported from t3code apps/web/src/markdown-clipboard.ts, commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Changes: reformatted for Biome (single quotes, no semicolons); only the table part, cut to what lib/markdown.ts can draw in a
// cell (text, bold, italic, strike, code, links, formulas; no lists, spans, nested tables or raw HTML). Ours, not T3's:
// alignment is read from the md-align-* class, a formula's source from data-tex, a file link's address from
// data-md-file, and a pipe inside a formula is escaped, because our parser splits the row before it sees the formula.
import { writtenTex } from './markdown.ts'

const HTML_TABLE_STYLE = 'border-collapse:collapse'
// Inline and theme-independent: mail clients and editors drop stylesheets, and a copy from the dark theme must still read on a
// white page. Header cells set their own text color so the light band stays readable in a dark paste target.
const HTML_CELL_STYLE = 'border:1px solid #d0d7de;padding:6px 12px;vertical-align:top'
const HTML_HEADER_CELL_STYLE = `${HTML_CELL_STYLE};background-color:#f6f8fa;color:#1f2328;font-weight:600`

const rowsOf = (table: HTMLTableElement) => Array.from(table.rows, (row) => Array.from(row.cells))

function alignOf(cell: Element | undefined): 'left' | 'center' | 'right' | null {
  for (const align of ['left', 'center', 'right'] as const)
    if (cell?.classList.contains(`md-align-${align}`)) return align
  return null
}

/** A formula as it was written, dollars included, or null for anything else. */
function formulaSource(element: Element): string | null {
  // before the formula engine has loaded, the formula is drawn as its source
  if (element.classList.contains('md-math-src')) return element.textContent
  return writtenTex(element)
}

/** A cell's text on one line, with each formula as its source. */
function cellText(node: Node): string {
  let out = ''
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) out += (child.textContent ?? '').replace(/[ \t\n\r\f]+/g, ' ')
    if (child.nodeType !== Node.ELEMENT_NODE) continue
    const element = child as Element
    // Inline code is verbatim: repeated spaces can be the value being copied.
    const verbatim = formulaSource(element) ?? (element.tagName === 'CODE' ? element.textContent : null)
    if (verbatim !== null) out += verbatim.replace(/[\r\n]+/g, ' ')
    else out += element.tagName === 'IMG' ? (element.getAttribute('alt') ?? '') : cellText(element)
  }
  return out
}

// ---- Markdown ------------------------------------------------------------------------------------------------------
// Prose that would read as inline Markdown once pasted back. A <br> stays as it is: agents write it for a line break in a cell.
const INLINE_MARKDOWN =
  /\\(?=[!-/:-@[-`{-~\n]|$)|[`[]|<(?!br\s*\/?>)(?=[A-Za-z/!?])|&(?=#?[A-Za-z0-9]+;)|\*+|_+|~{2,}|\$(?=[^\s$](?:[^$]*[^\s$])?\$(?!\d|[A-Za-z]))/g

const escapeTablePipes = (text: string) => text.replaceAll('|', '\\|')

/** Escapes rendered prose so it parses back to the same text, leaving runs that cannot open or close. */
function escapeProse(text: string): string {
  return text.replace(INLINE_MARKDOWN, (match: string, offset: number) => {
    const before = text[offset - 1]
    const after = text[offset + match.length]
    // A text node's edge may touch another node's markers, so it counts as neither.
    const between = (pattern: RegExp) =>
      before !== undefined && after !== undefined && pattern.test(before) && pattern.test(after)
    if (/[*_~]/.test(match) && between(/\s/)) return match
    if (match.startsWith('_') && between(/[\p{L}\p{N}]/u)) return match
    return match.replace(/[\s\S]/g, '\\$&')
  })
}

/** Prose as it goes into a cell. In a link's text a `]` would end the link; in code or a formula there it does not, and a backslash would show. */
function proseIn(parent: Element | null, text: string): string {
  const prose = escapeTablePipes(escapeProse(text))
  return parent?.closest('a') ? prose.replaceAll(']', '\\]') : prose
}

function wrapInlineMarker(content: string, marker: string): string {
  const [, before = '', core = '', after = ''] = /^(\s*)([\s\S]*?)(\s*)$/.exec(content) ?? []
  return core ? `${before}${marker}${core}${marker}${after}` : content
}

function wrapInlineCode(code: string): string {
  const longestRun = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longestRun + 1)
  // CommonMark strips one edge space from content that has both and isn't all spaces.
  const spaceEdges = code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)
  const pad = spaceEdges || code.startsWith('`') || code.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${code}${pad}${fence}`
}

/**
 * A file link's address. It is drawn without an href, as the plain path and line (lib/fileRef.ts), so the characters that mean
 * something in an address or in Markdown are percent-encoded here and letters in any language stay readable.
 */
function fileAddress(anchor: Element): string | null {
  const path = anchor.getAttribute('data-md-file')
  if (!path) return null
  const line = anchor.getAttribute('data-md-line')
  const address = path.replace(/[^\p{L}\p{M}\p{N}/._~@+=,:-]/gu, encodeURIComponent)
  // "x:y.md" would be read as a web scheme
  return `${/^[^/]*:/.test(address) ? './' : ''}${address}${line ? `:${line}` : ''}`
}

function serializeAnchor(anchor: Element): string {
  const label = serializeChildren(anchor)
  const web = anchor.getAttribute('href')
  const href = web ?? fileAddress(anchor)
  if (!href) return label
  // A bare web address goes out as shown: it is a link again wherever it is pasted. A bare file path would not be.
  const shown = anchor.textContent ?? ''
  if (shown === web || `mailto:${shown}` === web) return escapeTablePipes(shown)
  const destination = escapeTablePipes(href.replace(/[\\()]/g, '\\$&').replaceAll('&', '&amp;'))
  return `[${label}](${destination})`
}

function serializeElement(element: Element): string {
  const formula = formulaSource(element)
  if (formula !== null) return escapeTablePipes(formula)
  switch (element.tagName) {
    case 'CODE':
      return escapeTablePipes(wrapInlineCode(element.textContent ?? ''))
    case 'STRONG':
      return wrapInlineMarker(serializeChildren(element), '**')
    case 'EM':
      return wrapInlineMarker(serializeChildren(element), '*')
    case 'S':
    case 'DEL':
      return wrapInlineMarker(serializeChildren(element), '~~')
    case 'A':
      return serializeAnchor(element)
    case 'IMG':
      return proseIn(element.parentElement, element.getAttribute('alt') ?? '')
    default:
      return serializeChildren(element)
  }
}

function serializeChildren(node: Node): string {
  let out = ''
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) out += proseIn(child.parentElement, child.textContent ?? '')
    if (child.nodeType !== Node.ELEMENT_NODE) continue
    const next = serializeElement(child as Element)
    // Text ending in `!` would turn a following link into an image.
    if (next.startsWith('[') && out.endsWith('!')) out = `${out.slice(0, -1)}\\!`
    out += next
  }
  return out
}

const SEPARATORS = { left: ':---', center: ':---:', right: '---:' }

export function serializeTableElementToMarkdown(table: HTMLTableElement): string {
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`
  const [header = [], ...body] = rowsOf(table)
  const cells = (row: Element[]) => line(row.map((cell) => serializeChildren(cell).replace(/\n+/g, ' ').trim()))
  const separators = header.map((cell) => {
    const align = alignOf(cell)
    return align ? SEPARATORS[align] : '---'
  })
  return [cells(header), line(separators), ...body.map(cells)].join('\n')
}

// ---- HTML ----------------------------------------------------------------------------------------------------------
function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function htmlTableCell(cell: Element): string {
  const tag = cell.tagName === 'TH' ? 'th' : 'td'
  // Header cells default to the left like the chat; paste targets would center them.
  const align = alignOf(cell) ?? (tag === 'th' ? 'left' : null)
  const style = `${tag === 'th' ? HTML_HEADER_CELL_STYLE : HTML_CELL_STYLE}${align ? `;text-align:${align}` : ''}`
  const content = escapeHtml(cellText(cell)).replace(/ {2,}/g, (run) => '&nbsp;'.repeat(run.length))
  return `<${tag} style="${style}">${content}</${tag}>`
}

/**
 * Inline-styled `<table>` markup without app chrome, so rich paste targets get a table.
 * Cell content is text: inline formatting and link targets are not copied.
 */
export function serializeTableElementToHtml(table: HTMLTableElement): string {
  const [header = [], ...body] = rowsOf(table)
  const row = (cells: Element[]) => `<tr>${cells.map(htmlTableCell).join('')}</tr>`
  const rest = body.length ? `<tbody>${body.map(row).join('')}</tbody>` : ''
  return `<table style="${HTML_TABLE_STYLE}"><thead>${row(header)}</thead>${rest}</table>`
}

// ---- the clipboard -------------------------------------------------------------------------------------------------

/** A rectangular selection. Keep spacing in files and treat formula-like text as text in a spreadsheet. */
export function cellClipboard(rows: HTMLTableCellElement[][]) {
  const values = rows.map((row) =>
    row.map((cell) => {
      const text = cell.classList.contains('whitespace-pre') ? cell.textContent : cellText(cell)
      if (/^\s*[+-][\p{Nd}.,\s%\p{Sc}]*$/u.test(text)) return text
      return /^\s*[=+@-]/.test(text) ? `'${text}` : text
    }),
  )
  const quote = (v: string) => (/[\t\r\n"]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)
  const plain = values.map((r) => r.map(quote).join('\t')).join('\n')
  const row = (r: string[]) => `<tr>${r.map((v) => `<td>${escapeHtml(v)}</td>`).join('')}</tr>`
  return { plain, html: `<table style="white-space:pre-wrap">${values.map(row).join('')}</table>` }
}

/** Call it straight from the tap: Safari refuses a clipboard write that starts later. False when the copy was refused. */
export async function copyTable(table: HTMLTableElement, rows?: HTMLTableCellElement[][]): Promise<boolean> {
  try {
    const selected = rows && cellClipboard(rows)
    const html = `<meta charset="utf-8">${selected?.html ?? serializeTableElementToHtml(table)}`
    const plain = selected?.plain ?? serializeTableElementToMarkdown(table)
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' }),
        ...(selected && ClipboardItem.supports?.('text/tab-separated-values')
          ? { 'text/tab-separated-values': new Blob([plain], { type: 'text/tab-separated-values' }) }
          : {}),
      }),
    ])
    return true
  } catch {
    return false
  }
}
