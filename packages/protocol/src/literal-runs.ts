// Chinese, Japanese and emoji in a search. The full-text index splits text at spaces and punctuation, so a run of Chinese or
// Japanese is one word to it (only its start can be found) and an emoji is nothing at all. A term with either is looked for
// as written, as a piece of the original text. The Mac's search and the app's offline fallback both read a term here.
import type { QueryTerm } from './fts-query.ts'

const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc\uff70\uff9e\uff9f]/u
const EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}]/u
/** What follows an emoji inside one drawn character: the emoji style mark, a skin tone, a flag's tags, a joined emoji. */
const TAIL = '(?:[\\ufe0f\\p{Emoji_Modifier}\\u{e0020}-\\u{e007f}]|\\u200d\\p{Extended_Pictographic})*'
/** An emoji as drawn, or a run of letters and digits. */
const RUN = new RegExp(
  `\\p{Regional_Indicator}{1,2}|[\\p{Extended_Pictographic}\\p{Emoji_Modifier}]${TAIL}|[\\p{L}\\p{N}\\p{M}]+`,
  'gu',
)

/** Does the full-text index hold anything of this text? */
export const hasWord = (s: string): boolean => /[\p{L}\p{N}]/u.test(s)
export const hasEmoji = (s: string): boolean => EMOJI.test(s)

/**
 * The pieces of a term that must each appear as written, or null for a term the full-text index handles by itself.
 * A phrase, and an excluded term, stay in one piece: cutting them up would match (or exclude) more than was typed.
 * The emoji style mark at the end is dropped, because the same emoji is stored with and without it.
 */
export function literalRuns(t: QueryTerm): string[] | null {
  if (!UNSPACED.test(t.text) && !EMOJI.test(t.text)) return null
  const found = [...t.text.matchAll(RUN)]
  const first = found[0]
  const last = found[found.length - 1]
  if (!first || !last) return null
  const runs = t.quoted || t.neg ? [t.text.slice(first.index, last.index + last[0].length)] : found.map((m) => m[0])
  return [...new Set(runs.map((r) => r.replace(/\ufe0f$/u, '')).filter(Boolean))]
}

/** Finds a run for highlighting. An emoji is marked whole, so a mark never cuts a skin tone or a joined emoji in two. */
export function runPattern(run: string): RegExp {
  const text = run.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
  const before = EMOJI.test([...run][0] ?? '')
    ? '(?:\\p{Extended_Pictographic}[\\ufe0f\\p{Emoji_Modifier}]*\\u200d)*'
    : ''
  return new RegExp(`${before}${text}${EMOJI.test([...run].at(-1) ?? '') ? TAIL : ''}`, 'giu')
}
