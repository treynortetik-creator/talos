// What a file change writes, as text for the face of the card instead of the raw call: the first lines, how much more there is, and the
// end. Only for Claude Code's own file tools and only when every field is known and has its usual type; anything else gives null and
// only the sentence stands there. Everything hidden is shown as the same marks as everywhere on the card. Pure.
import {
  type CardT,
  ordinaryFile,
  permissionHiddenReasons,
  permissionRequestOf,
  permissionVisibleText,
} from '@talos-app/protocol'
import { callInput } from '@talos-app/protocol/plain-call'
import { shownCode } from './phonePermission.ts'

type Input = Record<string, unknown>

/** A text cut for the face: whole lines, then what is left out and how it ends (both null when all of it is there). */
export type CutText = { head: string; more: string | null; end: string | null }
export type ChangePart = { label: string; text: CutText }
export type FileChange = {
  parts: ChangePart[]
  /** "and 3 more changes", and how the last of them ends. */
  others: { more: string; label: string; end: string } | null
}

const HEAD_LINES = 3
const HEAD_CHARS = 160
const END_LINES = 2
const END_CHARS = 120

const count = (n: number, one: string): string => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`

/** One line with its blanks made visible where they could hide something: long runs, and any at its end. */
const blanksShown = (line: string): string =>
  shownCode(line)
    .replace(/ +$/, (s) => `\u27e8${count(s.length, 'space')}\u27e9`)
    .replace(/(^ {0,16})| {4,}/g, (s, indent: string | undefined) =>
      indent === undefined ? `\u27e8${count(s.length, 'space')}\u27e9` : s,
    )

type Row = { text: string; lines: number }
/** The text line by line; a run of empty lines is one row that says how many. `breakShown`: the line break it ends with is a mark. */
function rowsOf(text: string, breakShown = false): Row[] {
  const rows: Row[] = []
  if (text === '') return rows
  let empty = 0
  const flush = () => {
    if (empty > 0) rows.push({ text: `\u27e8${count(empty, 'empty line')}\u27e9`, lines: empty })
    empty = 0
  }
  const lines = text.split('\n')
  // the break that ends the last line starts no line of its own
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  for (const line of lines) {
    if (line === '') {
      empty++
      continue
    }
    flush()
    rows.push({ text: blanksShown(line), lines: 1 })
  }
  const last = rows.at(-1)
  if (breakShown && last && empty === 0) last.text += '\u27e8line break\u27e9'
  flush()
  return rows
}

/** The last whole lines of `rows`, or the end of the last one when it is long. */
function endOf(rows: Row[]): string {
  const out: string[] = []
  let chars = 0
  for (const row of rows.slice(-END_LINES).reverse()) {
    const line = [...row.text]
    if (out.length > 0 && chars + line.length > END_CHARS) break
    out.unshift(line.length > END_CHARS ? `\u2026${line.slice(-END_CHARS).join('')}` : row.text)
    chars += line.length
  }
  return out.join('\n')
}

export function cutText(text: string, breakShown = false): CutText {
  const rows = rowsOf(text, breakShown)
  const head: string[] = []
  let chars = 0
  for (const [i, row] of rows.entries()) {
    const line = [...row.text]
    if (i === 0 && line.length > HEAD_CHARS) {
      // one very long line: its start, and the rest counted
      const left = line.length - HEAD_CHARS
      const others = rows.slice(1).reduce((n, r) => n + r.lines, 0)
      return {
        head: `${line.slice(0, HEAD_CHARS).join('')}\u2026`,
        more: `and ${count(left, 'more character')}${others > 0 ? `, then ${count(others, 'more line')}` : ''}`,
        end: endOf(others > 0 ? rows.slice(1) : [{ text: line.slice(HEAD_CHARS).join(''), lines: 1 }]),
      }
    }
    if (i >= HEAD_LINES || chars + line.length > HEAD_CHARS) {
      const rest = rows.slice(i)
      const more = count(
        rest.reduce((n, r) => n + r.lines, 0),
        'more line',
      )
      return { head: head.join('\n'), more: `and ${more}`, end: endOf(rest) }
    }
    head.push(row.text)
    chars += line.length
  }
  return { head: head.join('\n'), more: null, end: null }
}

const hasOnly = (i: Input, keys: readonly string[]): boolean => Object.keys(i).every((k) => keys.includes(k))
const EVERYWHERE = ', everywhere in the file'

type Edit = { from: string; to: string; all: boolean }
function editOf(v: unknown, extra: readonly string[] = []): Edit | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const i = v as Input
  if (!hasOnly(i, ['old_string', 'new_string', 'replace_all', ...extra])) return null
  if (typeof i.old_string !== 'string' || typeof i.new_string !== 'string') return null
  if (i.replace_all !== undefined && typeof i.replace_all !== 'boolean') return null
  return { from: i.old_string, to: i.new_string, all: i.replace_all === true }
}

/** A break at the end that only one side has: it can turn a comment into a command, and without a mark both sides look the same. */
const breaks = (e: Edit, side: 'from' | 'to'): boolean =>
  e.from !== '' && e.to !== '' && e[side].endsWith('\n') && !(e.from.endsWith('\n') && e.to.endsWith('\n'))

function partsOf(edit: Edit): ChangePart[] {
  const { from, to, all } = edit
  const where = all ? EVERYWHERE : ''
  if (from === '') return [{ label: `New text${where}`, text: cutText(to) }]
  if (to === '') return [{ label: `Removes${where}`, text: cutText(from) }]
  return [
    { label: `Replaces${where}`, text: cutText(from, breaks(edit, 'from')) },
    { label: 'With', text: cutText(to, breaks(edit, 'to')) },
  ]
}

function editsOf(edits: Edit[]): Pick<FileChange, 'parts' | 'others'> | null {
  const [first, last] = [edits[0], edits.at(-1)]
  if (!first || !last) return null
  if (edits.length === 1) return { parts: partsOf(first), others: null }
  const where = last.all ? `${EVERYWHERE},` : ''
  return {
    parts: partsOf(first),
    others: {
      more: `and ${count(edits.length - 1, 'more change')}`,
      label: `The last one${where} ${last.to === '' ? 'removes text that ends with' : 'ends with'}`,
      end: endOf(last.to === '' ? rowsOf(last.from) : rowsOf(last.to, breaks(last, 'to'))),
    },
  }
}

/** Texts people write. What goes into a program or a settings file is only in Details. */
const WRITTEN = /\.(?:txt|text|md|markdown|rtf|csv|tsv)$/i

/** The change a file tool makes to a text people write, or null: then only the sentence stands on the face. */
export function fileChange(card: CardT): FileChange | null {
  const r = permissionRequestOf(card)
  if (!r || permissionHiddenReasons(r).length > 0 || card.body !== permissionVisibleText(r.input_preview)) return null
  const i = callInput(r.input_preview)
  const path = i?.file_path
  if (!i || typeof path !== 'string' || !WRITTEN.test(path) || !ordinaryFile(path)) return null
  switch (r.tool_name) {
    case 'Write':
      if (!hasOnly(i, ['file_path', 'content']) || typeof i.content !== 'string') return null
      return { parts: [{ label: 'New text', text: cutText(i.content) }], others: null }
    case 'Edit': {
      const edit = editOf(i, ['file_path'])
      const change = edit && editsOf([edit])
      return change
    }
    case 'MultiEdit': {
      if (!hasOnly(i, ['file_path', 'edits']) || !Array.isArray(i.edits)) return null
      const edits = i.edits.map((e) => editOf(e))
      const change = edits.includes(null) ? null : editsOf(edits as Edit[])
      return change
    }
    default:
      return null
  }
}
