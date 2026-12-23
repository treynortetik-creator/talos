// SQLite FTS5 query building for search (docs/V2-FEATURES.md V3.1) and the memory browser (V5.2). Pure: the bridge passes
// the result to `MATCH ?` as a bound parameter, and raw owner input never reaches MATCH. Every term becomes an FTS5 string
// literal ("..." with `"` doubled), so operators, column filters, NEAR(), `*` and `^` typed by the owner are plain text.
import { z } from 'zod'
import { hasEmoji, hasWord } from './literal-runs.ts'

/** `[start, end)` UTF-16 offsets into a snippet (search hits and memory hits share it). Never HTML. */
export const Marks = z.array(z.tuple([z.number().int(), z.number().int()])).max(20)

export const MAX_QUERY_TERMS = 12
export const MAX_QUERY_CHARS = 200

/**
 * Lone UTF-16 surrogates become U+FFFD. bun:sqlite encodes `\uD800"` as ONE 4-byte UTF-8 sequence, which swallows the closing
 * quote of an FTS5 literal and lets what follows run as FTS5 syntax; Node's SQLite does not, so a Node-only test misses it.
 */
export function wellFormed(s: string): string {
  return s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd')
}

export type FtsQuery = {
  /** The MATCH expression, or null when nothing searchable is left (the caller answers with no hits). */
  match: string | null
  /** The positive words and phrases, for highlighting in the app's offline fallback. */
  terms: string[]
}

// Whitespace and the Unicode separators a paste can carry.
const SPACE_CLASS = '\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff'
const SPACE = new RegExp(`[${SPACE_CLASS}]`)
const SPACE_ALL = new RegExp(`[${SPACE_CLASS}]+`, 'g')
const LEAD_SPACE = new RegExp(`^[${SPACE_CLASS}]+`)
const WORD = new RegExp(`^[^${SPACE_CLASS}]+`)
// biome-ignore lint/suspicious/noControlCharactersInRegex: dropping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/g

const literal = (t: string) => `"${t.replace(/"/g, '""')}"`

/**
 * Builds the FTS5 expression for what the owner typed.
 * - Split on whitespace; `"a phrase"` stays one term (an unclosed quote runs to the end).
 * - At most 12 terms, 200 characters in all.
 * - `-word` becomes `NOT "word"`, but never as the only kind of term (a NOT-only query is an FTS5 syntax error), so a
 *   query that is all negatives is dropped.
 * - The last bare (unquoted, non-negated) term of 2+ characters gets a prefix `*`.
 * - `"a phra"*` is a phrase whose last word may be unfinished: only its last word is a prefix, the words stay in order.
 */
export function buildFtsQuery(input: string): FtsQuery {
  // an emoji alone is nothing to the index: it must not take the prefix from a word, or stand as the only term
  const terms = parseQueryTerms(input).filter((t) => t.quoted || hasWord(t.text))
  const pos = terms.filter((t) => !t.neg)
  return { match: joinMatch(terms, termLiterals(terms)), terms: pos.map((t) => t.text) }
}

/** Each term as an FTS5 literal, in order; the last bare word (one the index holds) gets the prefix `*`. */
export function termLiterals(terms: QueryTerm[]): string[] {
  const lastBare = terms.findLastIndex((t) => !t.neg && !t.quoted && hasWord(t.text))
  return terms.map((t, k) =>
    (k === lastBare || (t.prefix && hasWord(t.text))) && [...t.text].length >= 2
      ? `${literal(t.text)}*`
      : literal(t.text),
  )
}

/** The MATCH expression, or null without a positive term. FTS5: `a NOT b` is valid, `NOT b a` is not, so positives go first. */
export function joinMatch(terms: QueryTerm[], literals: string[]): string | null {
  const positives = literals.filter((_, k) => !terms[k]?.neg)
  const negatives = literals.filter((_, k) => terms[k]?.neg).map((l) => `NOT ${l}`)
  return positives.length ? [...positives, ...negatives].join(' ') : null
}

export type QueryTerm = {
  text: string
  quoted: boolean
  neg: boolean
  /** A phrase typed as `"..."*`: its last word may go on. */
  prefix?: true
}

/** The words, `"phrases"` and `-excluded` terms of a query, as buildFtsQuery and the offline fallback both read them. */
export function parseQueryTerms(input: string): QueryTerm[] {
  // well-formed first, then cut by code points (never inside a surrogate pair)
  const text = Array.from(wellFormed(String(input ?? '')).replace(CONTROL, ' '))
    .slice(0, MAX_QUERY_CHARS)
    .join('')
  const terms: QueryTerm[] = []
  let i = 0
  while (i < text.length && terms.length < MAX_QUERY_TERMS) {
    const rest = text.slice(i)
    const lead = rest.match(LEAD_SPACE)
    if (lead) {
      i += lead[0].length
      continue
    }
    let neg = false
    let at = i
    if (text[at] === '-' && at + 1 < text.length && !SPACE.test(text[at + 1] as string)) {
      neg = true
      at++
    }
    if (text[at] === '"') {
      const close = text.indexOf('"', at + 1)
      const end = close < 0 ? text.length : close
      const body = text.slice(at + 1, end).trim()
      const star =
        close >= 0 && text[close + 1] === '*' && (close + 2 >= text.length || SPACE.test(text[close + 2] ?? ''))
      const term: QueryTerm = { text: body.replace(SPACE_ALL, ' '), quoted: true, neg }
      if (body) terms.push(star && !neg ? { ...term, prefix: true } : term)
      i = close < 0 ? text.length : close + (star ? 2 : 1)
      continue
    }
    const m = text.slice(at).match(WORD)
    const word = m ? m[0] : ''
    i = at + Math.max(word.length, 1)
    // a word is only its letters, digits, emoji and inner punctuation; stray quotes inside it are kept as literal characters
    if (hasWord(word) || hasEmoji(word)) terms.push({ text: word, quoted: false, neg })
  }
  return terms
}

/** Case- and accent-folded substring test, for the app's offline fallback over cached messages (V3.2). */
export function foldForSearch(s: string): string {
  return s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
}
