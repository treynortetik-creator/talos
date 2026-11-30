// The Selects Claude Code draws on a thread session's pane that a card can answer with ONE key: a tool permission (a Bash
// command, a file create or edit: numbered rows, `Esc to cancel…`), the agent's own question (`☐ Color`, numbered rows,
// `Enter to select · ↑/↓ to navigate · Esc to cancel`) and the usage-limit menu. The TypeScript port of the Mac's
// PaneSelect.swift, which documents where each rule came from; both are checked against the same screens and the same verdicts
// (apps/desktop/Tests/Fixtures/pane-select-vectors.json). Pure functions over rows.
//
// The reader is exact: a screen it cannot read whole is null (no card, no key). It anchors from the bottom (the footer, the
// numbered rows right above it, the question above those), so the text of a command or a file, which an agent writes, is never
// taken for the Select. `bound` is what an answer is tied to: kind, tool, subject and every numbered row; not the cursor, the
// countdown, the footer or a description row. The key guard compares a fresh read's `bound` with the offer's before the key.
//
// What Linux leaves to the Mac, each because it takes more than one key: a question's free-text row (no `Other…` here),
// switching model at the usage limit, and several questions in tabs (not read at all).
import { USAGE_LIMIT_OPTIONS } from '@talos-app/protocol'
import { ruleAtColumn0 } from './box-frame.ts'
import { maskQueueCounter } from './dialog-reader.ts'
import { clean, isFrameRule, liveDialog, STRINGS } from './screen.ts'
import { readUsageMenu, type UsageLimitMenu, usageLimitSubject } from './usage-limit.ts'

export type PaneKind = 'tool_permission' | 'agent_question' | 'usage_limit'
export type PaneRow = { number: number; label: string }

export type PaneScreen = {
  kind: PaneKind
  /** The tool's header as drawn (`Bash command`, with `· from the … agent` when a sub-agent asks); null otherwise. */
  tool: string | null
  /** The command or the file (without the tool). */
  command: string
  /** What a card shows: the tool then the command or file; the question; the usage limit in Talos's words. At most 500. */
  subject: string
  rows: PaneRow[]
  /** The row of the `❯` cursor in `rows`. */
  cursor: number
  /** A question's free-text row (`3. Type something.`), when it has one. */
  freeText: number | null
  /** Tool permission: the rows that allow this once (`Yes`) and deny (`No`). */
  allow: number | null
  deny: number | null
  bound: string
}

export const ALLOW_LABEL = 'Allow once'
export const DENY_LABEL = 'Deny'
const FREE_TEXT_LABEL = 'Type something.'
/** The row under the divider that ends the question and starts a chat instead: never an answer. */
const CHAT_LABEL = 'Chat about this'
const MAX_SUBJECT = 500
const MAX_LABEL = 120
const MAX_ROWS = 6
/** Between the rows of a command that takes several (a real line break would be marked as a hidden character on a card). */
const ROW_BREAK = ' ⏎ '
const TOOL_HEADERS = ['Bash command', 'Create file', 'Edit file']
/** What Claude Code draws in place of a value it will not show: the owner approves what he can see, so this is no card. */
const WITHHELD = '(value cannot be shown in full'
const TOOL_FOOTERS = [
  'Esc to cancel',
  'Esc to cancel · Tab to amend',
  'Esc to cancel · Tab to amend · ctrl+x ctrl+k twice to stop background agents',
]
const QUESTION_FOOTERS = [
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
  'Enter to select · ↑/↓ to navigate · ctrl+g to edit in VS Code · Esc to cancel',
]

// Swift's CharacterSet.whitespaces, .whitespacesAndNewlines and .controlCharacters, so a trim here trims what the Mac's does.
const TRIM = /^[\p{Zs}\t]+|[\p{Zs}\t]+$/gu
const BLANK = /^[\p{Zs}\t\n\v\f\r\u0085\u2028\u2029]*$/u
const CONTROL = /[\p{Cc}\p{Cf}]/u
const trim = (s: string) => s.replace(TRIM, '')
const isBlank = (row: string) => BLANK.test(row)
const len = (s: string) => [...s].length
/** Claude Code draws a prompt's header one space in; a command's or a diff's rows sit deeper. */
const atOneSpace = (row: string) => /^ [^ ]/u.test(row)
const isDashedBox = (row: string) => /^╌+$/u.test(trim(row))

/** The Select on the pane, or null. */
export function readPaneSelect(all: readonly string[]): PaneScreen | null {
  const tail = maskQueueCounter(all.map((r) => r.replaceAll('\r', '')))
  while (tail.length > 0 && (clean(tail.at(-1) as string) === '' || isBlank(tail.at(-1) as string))) tail.pop()
  if (tail.length === 0) return null
  const footer = clean(tail.at(-1) as string)
  const menu = readUsageMenu(tail)
  if (menu) return usageScreen(menu)
  // the known dialogs are never these
  if (liveDialog(tail).kind !== 'none') return null
  if (TOOL_FOOTERS.includes(footer)) return readTool(tail)
  if (QUESTION_FOOTERS.includes(footer)) return readQuestion(tail)
  return null
}

/** The buttons a card of the usage-limit menu has here: Escape alone, and only when the menu's footer says Esc cancels it. */
const usageButtons = (): string[] => [USAGE_LIMIT_OPTIONS[0]]

function usageScreen(m: UsageLimitMenu): PaneScreen | null {
  if (!m.escCancels) return null
  const rows = m.rows.flatMap((r) => {
    const dot = r.indexOf('.')
    const head = r.slice(0, dot)
    return dot > 0 && /^\d+$/.test(head) ? [{ number: Number(head), label: trim(r.slice(dot + 1)) }] : []
  })
  if (rows.length !== m.rows.length || m.cursor < 0 || m.cursor >= rows.length) return null
  const subject = usageLimitSubject(m.info)
  const bound = ['usage_limit', m.info.model ?? '', m.info.resets ?? '', ...m.rows].join('\u001f')
  return {
    kind: 'usage_limit',
    tool: null,
    command: subject,
    subject,
    rows,
    cursor: m.cursor,
    freeText: null,
    allow: null,
    deny: null,
    bound,
  }
}

type Numbered = { n: number; label: string; cursor: boolean; col: number }
type Found = Numbered & { index: number }

/** `❯ 2. label` or `  2. label`: the number, the label, whether the cursor is on it, and the column the label starts at. */
function numbered(row: string): Numbered | null {
  const m = /^( *)(?:(❯)( +))?([0-9]+)\. (.*)$/su.exec(row)
  if (!m || (m[4] as string).length > 2) return null
  const label = trim(m[5] as string)
  if (label === '') return null
  const col = (m[1] as string).length + (m[2] ? 1 + (m[3] as string).length : 0) + (m[4] as string).length + 2
  return { n: Number(m[4]), label, cursor: m[2] === STRINGS.pointer, col }
}

const exactText = (s: string): string | null =>
  len(s) >= 1 && len(s) <= MAX_SUBJECT && !CONTROL.test(s) && !/[…⋯\ufffd]/u.test(s) ? s : null

const leadingSpaces = (r: string) => r.length - r.replace(/^ +/, '').length

/**
 * The numbered rows right above `end` (exclusive), top to bottom. Rows between them that are not numbered (a description under
 * an option, indented as deep as its label or deeper) are skipped when `descriptions` is true.
 */
function optionRows(t: string[], end: number, descriptions: boolean): Found[] | null {
  const out: Found[] = []
  let pending: number[] = [] // description rows seen and not yet claimed by the numbered row above them
  for (let i = end - 1; i >= 0; i--) {
    const row = t[i] as string
    const r = numbered(row)
    if (r) {
      if (!pending.every((k) => leadingSpaces(t[k] as string) >= r.col)) return null
      pending = []
      out.push({ ...r, index: i })
    } else if (descriptions && !isBlank(row) && !isFrameRule(row)) pending.push(i)
    else break
  }
  // rows left over above the top option are the question's own text, not descriptions
  return out.length > 0 ? out.reverse() : null
}

function finish(
  kind: 'tool_permission' | 'agent_question',
  tool: string | null,
  command: string,
  found: Found[],
): PaneScreen | null {
  if (found.length < 2 || found.length > MAX_ROWS) return null
  if (!found.every((f, i) => f.n === i + 1)) return null
  if (new Set(found.map((f) => f.label)).size !== found.length) return null
  if (!found.every((f) => len(f.label) <= MAX_LABEL && !CONTROL.test(f.label))) return null
  if (found.filter((f) => f.cursor).length !== 1) return null
  const rows = found.map((f) => ({ number: f.n, label: f.label }))
  const free = rows.findIndex((r) => r.label === FREE_TEXT_LABEL)
  let allow: number | null = null
  let deny: number | null = null
  if (kind === 'tool_permission') {
    allow = rows.findIndex((r) => r.label === 'Yes')
    deny = rows.findIndex((r) => r.label === 'No')
    if (allow < 0 || deny < 0) return null
  }
  const subject = tool === null ? command : `${tool} · ${command}`
  if (len(subject) > MAX_SUBJECT) return null
  const bound = [kind, tool ?? '', command, ...rows.map((r) => `${r.number}. ${r.label}`)].join('\u001f')
  return {
    kind,
    tool,
    command,
    subject,
    rows,
    cursor: found.findIndex((f) => f.cursor),
    freeText: free < 0 ? null : free,
    allow,
    deny,
    bound,
  }
}

const rowAboveFooter = (t: string[]) => {
  let end = t.length - 1
  while (end > 0 && isBlank(t[end - 1] as string)) end--
  return end
}

const onePointer = (rows: string[]) => rows.filter((r) => clean(r).startsWith(STRINGS.pointer)).length === 1

/**
 * Anchored from the QUESTION row upward, never from a rule or a header found by looking for one: a command or a file is text an
 * agent writes, and can hold its own rule, header and `╌` rows. So above the question there must be exactly one prompt: ONE
 * frame rule, the header right under it, exactly two `╌` rows after the header, and no row of the box's body that is a header.
 * The rule starts at column 0 and the header is one space in, as Claude Code draws them: with the real ones scrolled off, rows
 * of a command that look like them sit deeper. A value Claude Code withholds is no prompt either.
 */
function readTool(t: string[]): PaneScreen | null {
  const found = optionRows(t, rowAboveFooter(t), false)
  const first = found?.[0]?.index ?? 0
  if (!found || first < 2) return null
  const qAt = first - 1
  const question = clean(t[qAt] as string)
  if (!question.startsWith('Do you want') || !question.endsWith('?') || exactText(question) === null) return null
  const rules = t.slice(0, qAt).flatMap((r, i) => (isFrameRule(r) ? [i] : []))
  const top = rules[0]
  if (rules.length !== 1 || top === undefined || top + 1 >= qAt) return null
  if (!ruleAtColumn0(t[top]) || !atOneSpace(t[top + 1] as string)) return null
  const headerAt = top + 1
  // anywhere from the header to the question, as one text: it can sit on a file's path row, after other words, or wrap
  const prompt = t.slice(headerAt, qAt + 1).join(' ')
  if (prompt.replace(/\s+/g, ' ').includes(WITHHELD)) return null
  const header = clean(t[headerAt] as string)
  if (!TOOL_HEADERS.some((h) => header === h || header.startsWith(`${h} · from the `))) return null
  if (exactText(header) === null || !onePointer(t.slice(top))) return null
  const dashes: number[] = []
  for (let i = headerAt + 1; i < qAt; i++) if (isDashedBox(t[i] as string)) dashes.push(i)
  if (dashes.length !== 2) return null
  const [open, close] = dashes as [number, number]
  const body = t.slice(open + 1, close)
  // no row of the body is itself a header (a forged prompt inside the command or the diff)
  if (body.some((r) => TOOL_HEADERS.some((h) => clean(r) === h || clean(r).startsWith(`${h} `)))) return null
  let command: string
  if (header.startsWith('Bash command')) {
    const lines = body.map(trim)
    if (lines.length === 0 || !lines.every((l) => exactText(l) !== null)) return null
    command = lines.join(ROW_BREAK)
  } else {
    // a file: the path is the one row between the header and the diff
    const path = t.slice(headerAt + 1, open).filter((r) => !isBlank(r))
    const p = path.length === 1 ? exactText(trim(path[0] as string)) : null
    if (p === null) return null
    command = p
  }
  return finish('tool_permission', header, command, found)
}

/** Several questions in tabs (`← ☐ Color  ☐ Size  ✔ Submit →`). */
const isMultiQuestion = (t: string[]) =>
  t.slice(-30).some((r) => {
    const c = clean(r)
    return (c.startsWith('←') && c.includes('☐')) || (c.includes('☐') && c.includes('Submit'))
  })

/**
 * From the footer up through the numbered rows (and the one divider before the last row), then the question, then the ONE frame
 * rule above the whole thing with `☐ <label>` right under it. A rule or a `☐` row inside the question's text is no question.
 */
function readQuestion(t: string[]): PaneScreen | null {
  if (isMultiQuestion(t)) return null
  const end = rowAboveFooter(t)
  const rules = t.slice(0, end).flatMap((r, i) => (isFrameRule(r) ? [i] : []))
  const top = rules[0]
  if (rules.length < 1 || rules.length > 2 || top === undefined || top + 1 >= end) return null
  if (!clean(t[top + 1] as string).startsWith('☐ ')) return null
  let found = optionRows(t, end, true)
  if (!found) return null
  const mid = rules[1]
  if (mid !== undefined) {
    // the divider stands right before the last row, which is the only row under it
    if (found.length !== 1 || (mid !== end - 2 && mid !== end - 3) || mid >= (found[0] as Found).index) return null
    const upper = optionRows(t, mid, true)
    if (!upper) return null
    found = [...upper, ...found]
  }
  const first = (found[0] as Found).index
  if (first <= top + 1 || !onePointer(t.slice(top))) return null
  const lines = t
    .slice(top + 2, first)
    .filter((r) => !isBlank(r))
    .map(trim)
  if (lines.length === 0 || lines.length > 4 || lines.some((l) => clean(l).startsWith('☐'))) return null
  const subject = exactText(lines.join(' '))
  return subject === null ? null : finish('agent_question', null, subject, found)
}

/** A question's rows that one number key answers: every row but the free-text one and a last `Chat about this`. */
function answerRows(s: PaneScreen): number[] {
  const count = s.rows.at(-1)?.label === CHAT_LABEL ? s.rows.length - 1 : s.rows.length
  return Array.from({ length: count }, (_, i) => i).filter((i) => i !== s.freeText)
}

/**
 * The buttons of the screen's card. A tool permission offers `Allow once` and `Deny` and nothing else (a row that grants more
 * than this once is a standing grant and stays at the computer); a question its rows as read; the usage limit `Stop and wait`.
 */
export function offeredOptions(s: PaneScreen): string[] {
  if (s.kind === 'tool_permission') return [ALLOW_LABEL, DENY_LABEL]
  if (s.kind === 'usage_limit') return usageButtons()
  return answerRows(s).map((i) => (s.rows[i] as PaneRow).label)
}

/** The pane row a card's option stands for; null when it is none (the usage limit's button is Escape, never a row's number). */
export function rowForOption(s: PaneScreen, option: number): number | null {
  if (s.kind === 'tool_permission') return option === 0 ? s.allow : option === 1 ? s.deny : null
  if (s.kind === 'agent_question') return answerRows(s)[option] ?? null
  return null
}

/**
 * Whether a number key on this screen chooses a row. On a question it does only while the cursor is outside its text field: in
 * the field the digit is typed into it. A question with no free-text row it can find may be one with words typed into that row,
 * so it takes no key here either.
 */
export const takesDigits = (s: PaneScreen): boolean =>
  s.kind === 'tool_permission' || (s.kind === 'agent_question' && s.freeText !== null && s.cursor !== s.freeText)

/** The numbers drawn on the rows this screen's card has a button for: the only digits a card of it may press. */
export const buttonNumbers = (s: PaneScreen): number[] =>
  offeredOptions(s).flatMap((_, i) => {
    const row = rowForOption(s, i)
    return row === null ? [] : [(s.rows[row] as PaneRow).number]
  })
