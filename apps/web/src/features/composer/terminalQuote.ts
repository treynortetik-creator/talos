// The idea (a terminal selection becomes removable context in the composer) is t3code's; this code is written here and copies none of theirs.
// Ours: (1) the excerpt is labelled "<session> · <n> lines" (a remote xterm view has no stable line numbers); colour codes and
// control characters are stripped; (2) the cap is 16,000 characters, so a full excerpt still fits in a 32,000-character message;
// (3) the excerpts are appended to the message text in a fenced block on Send (the fence is longer than any run of backticks in
// the text, so the text cannot close it); (4) a quote is kept in memory only, per thread.
//
// "Quote in chat": the owner's selection in a terminal becomes a pending quote in a thread's draft. Nothing here sends anything.
import { MAX_MESSAGE_CHARS } from '../../lib/socketClient.ts'

/** Most characters of a selection that are kept; the rest is cut, with a visible mark. */
export const TERMINAL_QUOTE_MAX_CHARS = 16_000

/** What ends a quote that was cut at the cap. */
export const CUT_MARK = '\n…(cut)'

export type TerminalQuote = {
  id: string
  document?: true
  label: string
  text: string
  /** Part of the selection was cut at the cap (the text ends with a mark that says how much). */
  truncated: boolean
}

/** Escape sequences a terminal's own text can carry: CSI (colours, cursor moves), OSC (a title) and two-byte escapes. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control bytes is the point
const CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control bytes is the point
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control bytes is the point
const TWO_BYTE = /\u001b[@-Z\\-_]/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control bytes is the point
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/** Colour codes and other escapes go, and so does every control character but newline and tab; CRLF reads as LF; blank lines around the text go. */
export function normalizeQuoteText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(CSI, '')
    .replace(OSC, '')
    .replace(TWO_BYTE, '')
    .replace(CONTROLS, '')
    .replace(/^\n+|\n+$/g, '')
}

/** A label is one line and has no backticks (a thread name is the owner's, and goes outside the fence). */
const cleanName = (name: string): string =>
  name
    .replace(CONTROLS, '')
    .replace(/[\r\n\u2028\u2029`]+/g, ' ')
    .trim()

export function makeQuote(sessionName: string, selection: string, location?: string): TerminalQuote | null {
  const whole = normalizeQuoteText(selection)
  if (whole.trim().length === 0) return null
  const lines = whole.split('\n').length
  const name = cleanName(sessionName) || (location ? 'Document' : 'Terminal')
  const label = `${name} · ${location ?? `${lines} ${lines === 1 ? 'line' : 'lines'}`}`
  const truncated = whole.length > TERMINAL_QUOTE_MAX_CHARS
  const text = truncated ? `${whole.slice(0, TERMINAL_QUOTE_MAX_CHARS)}${CUT_MARK}` : whole
  return {
    id: `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    label,
    text,
    truncated,
    ...(location ? { document: true } : {}),
  }
}

/** Two quotes of the same words under the same label are one (T3's dedupe key, minus the line range). */
export const quoteKey = (q: Pick<TerminalQuote, 'label' | 'text' | 'document'>): string =>
  `${q.document ? 'doc' : 'terminal'}\u0000${q.label}\u0000${q.text}`

/** Longer than any run of backticks in `text`, and at least three: the text cannot end the block early. */
export function quoteFence(text: string): string {
  let longest = 0
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  return '`'.repeat(Math.max(3, longest + 1))
}

/** The thread whose draft takes a quote from `target` (a thread id, or 'main'); Main has no draft of its own, so its quote goes to the thread last open. */
export function quoteHome(target: string, lastBox: string | null): string | null {
  return target === 'main' ? lastBox : target
}

export function quoteBlock(q: TerminalQuote): string {
  const fence = quoteFence(q.text)
  return `${q.document ? 'Document' : 'Terminal output'}, ${q.label}:\n${fence}\n${q.text}\n${fence}`
}

export type Composed = { ok: true; text: string } | { ok: false; message: string }

/** The message that goes out: the typed words, then each quote. Refused (nothing built) when it is over the message limit. */
export function composeWithQuotes(typed: string, quotes: readonly TerminalQuote[]): Composed {
  const text = [typed.trim(), ...quotes.map(quoteBlock)].filter((p) => p.length > 0).join('\n\n')
  if (text.length > MAX_MESSAGE_CHARS) {
    return {
      ok: false,
      message: `This message is too long with the quotes (${text.length} of ${MAX_MESSAGE_CHARS} characters). Remove a quote or shorten your words.`,
    }
  }
  return { ok: true, text }
}
