// One Excel sheet as rows of the text a person would read: shared text looked up, dates and percentages written as such.
import type { Run } from './pages.ts'
import { at, attr, decodeXml, isOn, isSet, kids, parseXml, partOfType, type Rels, readXml } from './xml.ts'
import { OFFICE_TEXT, OfficeError, type Zip } from './zip.ts'

/** A cell's text; in pieces only when part of it is raised, lowered or struck out, which changes what it says. */
export type CellText = string | Run[]

export type Sheet = {
  /** Row by row from the top, each with Excel's own number. An empty row or cell stays; a hidden one is left out. */
  rows: { number: number; cells: CellText[] }[]
  /** The columns shown, by their place in Excel: 0 for A. */
  columns: number[]
  /** The original hides rows or columns that have something in them. */
  hidden: { rows: boolean; columns: boolean }
  /** There is more in the sheet than is shown. */
  cut: boolean
  /** A formula had no saved answer and is shown as written. */
  formulas: boolean
}

export const SHEET_ROWS = 500
export const SHEET_COLUMNS = 50
/** Cells can share one text, so what is drawn is capped in characters and pieces too: per cell, and for the whole sheet. */
const CELL_CHARS = 5000
const SHEET_CHARS = 500_000
const SHEET_PIECES = 20_000
/** Excel's own widest sheet. */
const COLUMNS_MAX = 16_384
/** Only the top of a very long sheet is unpacked: far more than the rows shown need. */
const SHEET_BYTES = 8 * 1024 * 1024

type Format = 'date' | 'time' | 'datetime' | 'elapsed' | 'percent' | null

function builtIn(id: number): Format {
  if (id === 9 || id === 10) return 'percent'
  if (id >= 14 && id <= 17) return 'date'
  if ((id >= 18 && id <= 21) || id === 45 || id === 47) return 'time'
  if (id === 22) return 'datetime'
  return id === 46 ? 'elapsed' : null
}

/** What a custom number format shows, from its first section with the quoted words, colours and escapes taken out. */
export function formatKind(code: string): Format {
  const first = code.replace(/"[^"]*"|\\.|[_*]./g, '').split(';')[0] ?? ''
  if (/\[[hms]+\]/i.test(first)) return 'elapsed'
  const c = first.replace(/\[[^\]]*\]/g, '')
  if (/general/i.test(c)) return null
  const day = /[yd]/i.test(c) || /mmm/i.test(c)
  const time = /[hs]/i.test(c)
  return day && time ? 'datetime' : day ? 'date' : time ? 'time' : c.includes('%') ? 'percent' : null
}

const two = (n: number) => String(n).padStart(2, '0')

export function showNumber(raw: string, format: Format, from1904: boolean): string {
  const n = Number(raw)
  if (raw.trim() === '' || !Number.isFinite(n)) return raw
  const plain = String(Number(n.toPrecision(15)))
  if (format === null) return plain
  if (format === 'percent') return `${Number((n * 100).toPrecision(12))}%`
  if (n < 0 || n > 2_958_466) return plain // past the year 9999, where Excel shows no date either
  const seconds = Math.round(n * 86_400)
  if (format === 'elapsed')
    return `${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`
  // Excel counts a 29 February 1900 that never was, so its days before March 1900 are one behind
  const day = from1904 ? n + 1462 : n < 60 ? n + 1 : n
  const d = new Date(Math.round((day - 25_569) * 86_400) * 1000)
  const clock = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}${d.getUTCSeconds() ? `:${two(d.getUTCSeconds())}` : ''}`
  const date = `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`
  return format === 'date' ? date : format === 'time' ? clock : `${date} ${clock}`
}

/** The column of "C12" as 2, or null when it is not a cell's name. */
function columnOf(ref: string | null): number | null {
  const m = /^([A-Z]{1,3})\d{1,7}$/.exec(ref ?? '')
  if (!m) return null
  let column = 0
  for (const ch of m[1] as string) column = column * 26 + ch.charCodeAt(0) - 64
  return column - 1
}

/** The text of a shared or inline string, without the reading aids Japanese files carry. */
function richText(el: Element | null): CellText {
  const runs: Run[] = []
  const say = (text: string, rPr: Element | null) => {
    if (text === '') return
    const raised = attr(at(rPr, 'vertAlign'), 'val')
    const sup = raised === 'superscript'
    const sub = raised === 'subscript'
    const strike = isOn(at(rPr, 'strike'))
    const last = runs.at(-1)
    if (last && last.sup === sup && last.sub === sub && last.strike === strike) last.text += text
    else runs.push({ text, bold: false, italic: false, underline: false, sup, sub, strike })
  }
  for (const c of kids(el))
    if (c.localName === 't') say(c.textContent ?? '', null)
    else if (c.localName === 'r') for (const t of kids(c, 't')) say(t.textContent ?? '', at(c, 'rPr'))
  return runs.some((r) => r.sup || r.sub || r.strike) ? runs : runs.map((r) => r.text).join('')
}

/** The first `n` characters, never half of a pair, and a mark that there was more. */
const clip = (s: string, n: number): string => `${s.slice(0, n).replace(/[\uD800-\uDBFF]$/, '')}\u2026`

/** Cuts each cell shown to what the sheet may still draw. A cell past the end keeps the mark, so it does not look empty. */
function budget(sheet: Sheet): (value: CellText) => CellText {
  let chars = SHEET_CHARS
  let pieces = SHEET_PIECES
  return (value) => {
    let room = Math.min(CELL_CHARS, chars)
    if (typeof value === 'string') {
      chars -= Math.min(value.length, room)
      if (value.length <= room) return value
      sheet.cut = true
      return clip(value, room)
    }
    const out: Run[] = []
    for (const r of value) {
      // text in pieces is not shown in part without its marks: it ends here
      if (pieces <= 0 || r.text.length > room) {
        sheet.cut = true
        const rest = pieces <= 0 ? '\u2026' : clip(r.text, room)
        pieces--
        chars -= Math.min(r.text.length, room)
        out.push({ ...r, text: rest })
        break
      }
      pieces--
      room -= r.text.length
      chars -= r.text.length
      out.push(r)
    }
    return out
  }
}

/** Hidden by name, or by having no size: how a row or column looks after it is dragged shut. */
const isHidden = (el: Element, size: 'ht' | 'width'): boolean =>
  isSet(attr(el, 'hidden')) || Number(attr(el, size) ?? 1) === 0

function readSheet(root: Element, cut: boolean, show: (c: Element, sheet: Sheet) => CellText): Sheet {
  const hiddenColumn = new Uint8Array(COLUMNS_MAX)
  for (const cols of kids(root, 'cols'))
    for (const c of kids(cols, 'col'))
      if (isHidden(c, 'width')) hiddenColumn.fill(1, Number(attr(c, 'min')) - 1, Number(attr(c, 'max')))
  /** Where each column that can be shown goes. */
  const place = new Map<number, number>()
  for (let i = 0; i < COLUMNS_MAX && place.size < SHEET_COLUMNS; i++) if (!hiddenColumn[i]) place.set(i, place.size)

  const rows: { row: number; el: Element }[] = []
  for (const el of kids(at(root, 'sheetData'), 'row'))
    rows.push({ row: (Number(attr(el, 'r')) || (rows.at(-1)?.row ?? -1) + 2) - 1, el })
  rows.sort((a, b) => a.row - b.row) // Excel writes them in order; another app may not

  const sheet: Sheet = { rows: [], columns: [], hidden: { rows: false, columns: false }, cut, formulas: false }
  const fit = budget(sheet)
  // a sheet can hide every row it does not list
  const restHidden = isSet(attr(at(root, 'sheetFormatPr'), 'zeroHeight'))
  let widest = 0
  /** Rows with nothing to show so far: they are kept only when something follows. */
  let blank: Sheet['rows'] = []
  const full = () => sheet.rows.length + blank.length >= SHEET_ROWS
  let next = 0
  for (const { row, el } of rows) {
    if (!restHidden) for (; next < row && !full(); next++) blank.push({ number: next + 1, cells: [] })
    next = Math.max(next, row + 1)
    const rowHidden = isHidden(el, 'ht')
    const cells: CellText[] = []
    let column = -1
    for (const c of kids(el, 'c')) {
      column = columnOf(attr(c, 'r')) ?? column + 1
      const to = place.get(column)
      const shown = !rowHidden && to !== undefined && !full()
      const formulas = sheet.formulas
      const value = show(c, sheet)
      if (!shown) sheet.formulas = formulas // the line about formulas is only for those on the screen
      if (value === '') continue
      if (rowHidden) sheet.hidden.rows = true
      if (hiddenColumn[column]) sheet.hidden.columns = true
      if (shown) {
        while (cells.length < to) cells.push('')
        cells[to] = fit(value)
      } else if (!rowHidden && !hiddenColumn[column]) sheet.cut = true
    }
    if (rowHidden) continue
    if (full()) {
      if (sheet.cut) break
      continue
    }
    blank.push({ number: row + 1, cells })
    if (cells.length === 0) continue
    sheet.rows.push(...blank)
    blank = []
    widest = Math.max(widest, cells.length)
  }
  sheet.columns = [...place.keys()].slice(0, widest)
  return sheet
}

export type Workbook = { names: string[]; hidden: number; sheet(i: number): Promise<Sheet> }

export async function readWorkbook(zip: Zip, root: Element, rels: Rels): Promise<Workbook> {
  const sheets: { name: string; part: string }[] = []
  let hidden = 0
  for (const s of kids(at(root, 'sheets'), 'sheet')) {
    const rel = rels.get(attr(s, 'id', true) ?? '')
    if (rel?.type !== 'worksheet') continue // a chart on its own sheet has no cells
    if ((attr(s, 'state') ?? 'visible') === 'visible') sheets.push({ name: attr(s, 'name') ?? '', part: rel.target })
    else hidden++ // left out, and counted so the app can say so, like a hidden slide
  }
  if (sheets.length + hidden === 0) throw new OfficeError(OFFICE_TEXT.damaged)
  const from1904 = ['1', 'true'].includes(attr(at(root, 'workbookPr'), 'date1904') ?? '')

  const shared: CellText[] = []
  const sharedPart = partOfType(rels, 'sharedStrings')
  if (sharedPart && zip.has(sharedPart))
    for (const si of kids(await readXml(zip, sharedPart), 'si')) shared.push(richText(si))

  const formats: Format[] = []
  const stylesPart = partOfType(rels, 'styles')
  if (stylesPart && zip.has(stylesPart)) {
    const styles = await readXml(zip, stylesPart)
    const custom = new Map<string, Format>()
    for (const f of kids(at(styles, 'numFmts'), 'numFmt'))
      custom.set(attr(f, 'numFmtId') ?? '', formatKind(attr(f, 'formatCode') ?? ''))
    for (const xf of kids(at(styles, 'cellXfs'), 'xf')) {
      const id = attr(xf, 'numFmtId') ?? '0'
      formats.push(custom.has(id) ? (custom.get(id) ?? null) : builtIn(Number(id)))
    }
  }

  const show = (c: Element, sheet: Sheet): CellText => {
    const type = attr(c, 't') ?? 'n'
    if (type === 'inlineStr') return richText(at(c, 'is'))
    const v = at(c, 'v')?.textContent ?? ''
    if (v === '') {
      const f = at(c, 'f')
      if (!f || type === 'str') return ''
      sheet.formulas = true
      return `=${f.textContent ?? ''}`
    }
    if (type === 's') return shared[Number(v)] ?? ''
    if (type === 'b') return v === '1' ? 'TRUE' : 'FALSE'
    if (type !== 'n') return v
    return showNumber(v, formats[Number(attr(c, 's') ?? 0)] ?? null, from1904)
  }

  return {
    names: sheets.map((s) => s.name),
    hidden,
    async sheet(i) {
      const { bytes, cut } = await zip.read((sheets[i] as { part: string }).part, SHEET_BYTES)
      let text = decodeXml(bytes)
      if (cut) {
        // end the part cleanly after its last whole row
        let end = text.lastIndexOf('row>')
        let prefix: RegExpExecArray | null = null
        for (; end > 0; end = text.lastIndexOf('row>', end - 1)) {
          prefix = /<\/((?:[\w.-]+:)?)$/.exec(text.slice(Math.max(0, end - 40), end))
          if (prefix) break
        }
        if (!prefix) throw new OfficeError(OFFICE_TEXT.tooBig)
        text = `${text.slice(0, end + 4)}</${prefix[1]}sheetData></${prefix[1]}worksheet>`
      }
      return readSheet(parseXml(text), cut, show)
    },
  }
}
