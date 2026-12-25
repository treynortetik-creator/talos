// The text-file card's data side: the preview cut (first lines, byte cap), the simple CSV reader and every string the card shows.
import { macWords } from '../../lib/hostWords.ts'

export const TEXT_PREVIEW_LINES = 200
/** A one-line 5 MB file is cut too. */
export const TEXT_PREVIEW_BYTES = 64 * 1024
/** Expand draws at most this much (a 50 MB file in one element would stall the page); Copy all and Download keep the whole file. */
export const TEXT_EXPAND_BYTES = 2 * 1024 * 1024
/** A NUL in this many leading characters means the file is not text. */
export const TEXT_SNIFF_BYTES = 8 * 1024

export const looksBinary = (bytes: Uint8Array): boolean => bytes.subarray(0, TEXT_SNIFF_BYTES).includes(0)
/** The inline preview asks for this many leading bytes only. */
export const TEXT_FETCH_BYTES = TEXT_PREVIEW_BYTES
/** A relay that sends the whole file anyway is cut off unread above this size: the card says Expand loads it. */
export const TEXT_LARGE_BYTES = 1024 * 1024

export const TEXT = {
  loading: (name: string) => `Loading ${name}…`,
  failed: (name: string) => macWords(`Couldn't read ${name}. Your Mac may be offline, or the file is gone.`),
  retry: 'Retry',
  expandLabel: 'Expand',
  expand: (name: string) => `Expand ${name} to full screen`,
  close: 'Close',
  copy: 'Copy all',
  copyLabel: (name: string) => `Copy all of ${name}`,
  copied: 'Copied',
  copyFailed: "Couldn't copy",
  download: 'Download',
  downloadLabel: (name: string) => `Download ${name}`,
  cutLines: (total: number | null) =>
    `Showing the first ${TEXT_PREVIEW_LINES} lines${total === null ? '' : ` of ${total}`}. Expand to see all.`,
  large: 'Large file. Press Expand to load it.',
  loadingAll: 'Loading the whole file…',
  cutExpand: `Showing the first ${TEXT_EXPAND_BYTES / 1024 / 1024} MB. Download for the whole file.`,
  cutBytes: `Showing the first ${TEXT_PREVIEW_BYTES / 1024} KB. Expand to see all.`,
  region: (name: string) => `${name}, text`,
} as const

/** `lines` is null when only the start of the file was read (the total is not known). */
export type Cut = { text: string; lines: number | null; cut: 'lines' | 'bytes' | null }

/** The first TEXT_PREVIEW_LINES lines of `text`, and at most TEXT_PREVIEW_BYTES characters of those; `lines` is the whole file's count. */
export function cutText(text: string, partial = false): Cut {
  let total = 1
  let end = text.length
  // CR, LF and CRLF each end one line
  for (let at = 0; at < text.length; at++) {
    const c = text.charCodeAt(at)
    if (c !== 10 && c !== 13) continue
    if (c === 13 && text.charCodeAt(at + 1) === 10) at++
    total++
    if (total === TEXT_PREVIEW_LINES + 1) end = c === 13 && text.charCodeAt(at) === 10 ? at - 1 : at
  }
  // a trailing line ending does not make an extra line
  if (text.endsWith('\n') || text.endsWith('\r')) total--
  let cut: Cut['cut'] = total > TEXT_PREVIEW_LINES ? 'lines' : null
  let out = cut ? text.slice(0, end) : text
  // the byte cap can cut more than the line cut did: then the note says bytes
  if (out.length > TEXT_PREVIEW_BYTES) {
    out = out.slice(0, TEXT_PREVIEW_BYTES)
    cut = 'bytes'
  }
  return { text: out, lines: partial ? null : total, cut: partial && cut === null ? 'bytes' : cut }
}

/**
 * Rows of a delimited text (double-quote quoting, `""` for a quote, CRLF ok). Null when it cannot be read plainly: a stray or unclosed
 * quote, or rows of different widths. `partial` means the text is only the start of a file: the last record, which may be cut
 * (even inside a quoted field), is left out rather than shown half read.
 */
export function parseDelimited(src: string, delim: ',' | '\t', partial = false): string[][] | null {
  const rows: string[][] = []
  const explicit: boolean[] = [] // a row holding a quoted field is a record even when empty
  let row: string[] = []
  let field = ''
  let quoted = false
  let fieldStart = true
  let rowQuoted = false
  const n = src.length
  for (let i = 0; i < n; i++) {
    const c = src[i] as string
    if (quoted) {
      if (c !== '"') field += c
      else if (src[i + 1] === '"') {
        field += '"'
        i++
      } else {
        quoted = false
        const next = src[i + 1]
        if (next !== undefined && next !== delim && next !== '\n' && next !== '\r') return null
      }
    } else if (c === '"') {
      if (!fieldStart) return null
      quoted = true
      rowQuoted = true
      fieldStart = false
    } else if (c === delim) {
      row.push(field)
      field = ''
      fieldStart = true
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      explicit.push(rowQuoted)
      row = []
      field = ''
      fieldStart = true
      rowQuoted = false
    } else {
      field += c
      fieldStart = false
    }
  }
  if (!partial) {
    if (quoted) return null
    if (field !== '' || row.length > 0 || rowQuoted) {
      row.push(field)
      rows.push(row)
      explicit.push(rowQuoted)
    }
  }
  // blank lines at the end are not rows
  while (
    rows.length > 1 &&
    rows[rows.length - 1]?.length === 1 &&
    rows[rows.length - 1]?.[0] === '' &&
    !explicit[rows.length - 1]
  )
    rows.pop()
  const width = rows[0]?.length
  if (!width || rows.some((r) => r.length !== width)) return null
  return rows
}

export const parseCsv = (src: string): string[][] | null => parseDelimited(src, ',')
