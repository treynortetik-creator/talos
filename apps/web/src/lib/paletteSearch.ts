// Ported from t3code packages/shared/src/paletteSearch.ts, commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// How the palette matches what is typed: case and accents folded, one typo forgiven when nothing matches at a word start,
// and matches sorted into classes so the list stays steady while typing. Message search, links and highlights are left out.

const ALPHANUMERIC = /[\p{L}\p{N}]/u
// A vowel sign or accent; variation selectors follow emoji ("⚠️"), not letters.
const LETTER_MARK = /(?=\P{Variation_Selector})[\p{Mn}\p{Mc}]/u
const NOT_ASCII = /\P{ASCII}/u
const NOT_ASCII_ALL = /\P{ASCII}/gu
// Thai, Lao, Myanmar and Khmer have no spaces, so a letter after a mark stays their only word start.
const SPACELESS = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF]/
const LOWERCASE = /\p{Ll}/u
const UPPERCASE = /\p{Lu}/u
const DIGIT = /\p{N}/u
const LETTER = /\p{L}/u
const COMBINING_MARKS = /\p{M}/gu
// A decomposed accent ("e\u0301") stays in folded text; a query is folded composed, without it.
const COMBINING_ACCENT = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\ufe20-\ufe2f]/
const COMBINING_ACCENT_ALL = new RegExp(COMBINING_ACCENT.source, 'g')
// Emoji and other symbols can be searched for, so they start words too.
const SYMBOL = /\p{So}/u
const JOIN_CONTROL = /[\u200C\u200D]/
const APOSTROPHE = /['’]/

interface SearchField {
  /** Case- and accent-folded text, one UTF-16 unit per source unit. */
  readonly text: string
  /** 1 where a word starts in `text`. */
  readonly wordStarts: Uint8Array
  readonly accented: boolean
}

export interface SearchRange {
  readonly start: number
  readonly end: number
}

// Thread titles, branches, and project names repeat across keystrokes; folding
// them once keeps a keystroke to plain string scans. Each keystroke reads every
// field, so the limit must hold all of them or the cache clears every time; a
// field is a few bytes per character.
const fieldCache = new Map<string, SearchField>()
const FIELD_CACHE_LIMIT = 100_000

// Letters with a stroke or no dot do not decompose, so NFKD leaves them; each has one plain look-alike.
const STROKE_LETTERS: Readonly<Record<string, string>> = {
  ł: 'l',
  ø: 'o',
  đ: 'd',
  ð: 'd',
  ħ: 'h',
  ı: 'i',
}

function foldCharacter(character: string): string {
  // A typed straight apostrophe finds a curly one: iOS keyboards type "’".
  return character
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replace('ς', 'σ')
    .replace(/[‘’]/, "'")
    .replace(/[łøđðħı]/, (letter) => STROKE_LETTERS[letter]!)
}

/**
 * `text` with case and accents folded one UTF-16 unit at a time, so offsets
 * and word starts still read from `text` and highlights need no mapping. A
 * letter that folds to more or less than one unit ("ß", "ﬁ") stays as it is.
 */
function foldInPlace(text: string): string {
  return text
    .replace(NOT_ASCII_ALL, (character) => {
      const folded = foldCharacter(character)
      return character.length === 1 && folded.length === 1 ? folded : character
    })
    .toLowerCase()
}

// Chinese and Japanese text has no spaces, so each ideograph or kana starts a word.
function isCjk(character: string): boolean {
  const code = character.codePointAt(0)!
  return (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff)
  )
}

// "किताब" does not end a word in "किताबें" or "शक्" in "शक्\u200Dति": a vowel sign, or a
// joiner before a letter, continues the word. Decomposed accents are read as their letter.
function marksContinueWord(text: string, end: number): boolean {
  const character = text[end]!
  return (
    (LETTER_MARK.test(character) && !COMBINING_ACCENT.test(character)) ||
    (JOIN_CONTROL.test(character) && ALPHANUMERIC.test(text[end + 1] ?? ''))
  )
}

// "ताब" is not a word in "किताब": the vowel sign continues the letter before it.
function continuesWord(previous: string, character: string): boolean {
  return (
    ALPHANUMERIC.test(previous) ||
    (LETTER_MARK.test(previous) && ALPHANUMERIC.test(character) && !SPACELESS.test(character))
  )
}

/**
 * Whether `character` starts a word after `previous` and `beforePrevious`
 * ("" at the start): after a non-letter, at a camelCase or digit boundary, or
 * at any Chinese or Japanese character. The one rule for titles and messages.
 */
function isWordStart(beforePrevious: string, previous: string, character: string, next: string): boolean {
  // "Julius’s": a possessive or contraction does not start a word.
  const afterApostrophe = APOSTROPHE.test(previous) && ALPHANUMERIC.test(beforePrevious)
  return (
    (ALPHANUMERIC.test(character) || SYMBOL.test(character)) &&
    !afterApostrophe &&
    (previous === '' ||
      !continuesWord(previous, character) ||
      (LOWERCASE.test(previous) && UPPERCASE.test(character)) ||
      // The last capital of an acronym starts the next word: "JSONSchema".
      (UPPERCASE.test(previous) && UPPERCASE.test(character) && LOWERCASE.test(next)) ||
      DIGIT.test(previous) !== DIGIT.test(character) ||
      isCjk(character))
  )
}

// The first position at or after `from` that is not a combining accent, so an
// acronym ends before "E\u0301diteur" as it does before "Éditeur".
function skipAccents(characters: ArrayLike<string>, from: number): number {
  let position = from
  while (position < characters.length && COMBINING_ACCENT.test(characters[position]!)) position++
  return position
}

function foldSearchField(source: string): SearchField {
  const wordStarts = new Uint8Array(source.length)
  // ASCII without contractions splits into acronyms, camelCase words and digit runs.
  if (!source.includes("'") && !NOT_ASCII.test(source)) {
    const words = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g
    for (let match = words.exec(source); match; match = words.exec(source)) {
      wordStarts[match.index] = 1
    }
    return { text: source.toLowerCase(), wordStarts, accented: false }
  }
  const characters = Array.from(source)
  // A decomposed accent takes its letter's place, so "Cafe\u0301Tools" splits as "CaféTools" does.
  let beforePrevious = ''
  let previous = ''
  let index = 0
  let nextPosition = 0
  for (const [position, character] of characters.entries()) {
    // One cursor per accent run: rescanning it from every mark is quadratic.
    if (nextPosition <= position) nextPosition = skipAccents(characters, position + 1)
    const next = characters[nextPosition] ?? ''
    if (isWordStart(beforePrevious, previous, character, next)) {
      wordStarts[index] = 1
    }
    if (!COMBINING_ACCENT.test(character) || previous === '') {
      beforePrevious = previous
      previous = character
    }
    index += character.length
  }
  return { text: foldInPlace(source), wordStarts, accented: COMBINING_ACCENT.test(source) }
}

function prepareSearchField(source: string): SearchField {
  const cached = fieldCache.get(source)
  if (cached) return cached
  // Oldest first out. A read does not re-insert: that would cost more than the
  // fold it saves, and the limit holds far more fields than a keystroke reads.
  if (fieldCache.size >= FIELD_CACHE_LIMIT) {
    fieldCache.delete(fieldCache.keys().next().value!)
  }
  const field = foldSearchField(source)
  fieldCache.set(source, field)
  return field
}

const QUOTE_OR_SPACE = /["'`“”‘’\s]/
const DOUBLE_QUOTE = /["“”]/
const WHITESPACE = /\s/

// Without the quotes and spaces around a query, so its words never start or end with a
// quote: 'fix sidebar'. A loop: a pattern for mixed runs backtracks on a long run of quotes.
function unwrapQuery(query: string): string {
  let start = 0
  let end = query.length
  while (start < end && QUOTE_OR_SPACE.test(query[start]!)) start++
  while (end > start && QUOTE_OR_SPACE.test(query[end - 1]!)) end--
  return query.slice(start, end)
}

/** Double quotes around the whole query ask for its words together, as typed: "fix sidebar". */
function isExactQuery(query: string): boolean {
  const trimmed = query.trim()
  return trimmed.length > 2 && DOUBLE_QUOTE.test(trimmed[0]!) && DOUBLE_QUOTE.test(trimmed.at(-1)!)
}

/** `text` folded like a query's words, with its quotes kept and whitespace collapsed. */
export function foldWords(text: string): string {
  return foldInPlace(text.normalize('NFC'))
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .join(' ')
}

export function foldQueryWords(query: string): string {
  return foldWords(unwrapQuery(query))
}

/**
 * Folded, whitespace-collapsed query; empty when there is nothing to match.
 * An exact query keeps straight double quotes around its words, so scoring sees it.
 */
export function foldSearchQuery(query: string): string {
  const words = foldQueryWords(query)
  return words.length > 0 && isExactQuery(query) ? `"${words}"` : words
}

/** The words of a folded exact query, or null when the query is not exact. */
function exactPhrase(normalizedQuery: string): string | null {
  return normalizedQuery.length > 2 && normalizedQuery[0] === '"' && normalizedQuery.endsWith('"')
    ? normalizedQuery.slice(1, -1)
    : null
}

function wordEnd(field: SearchField, index: number): number {
  let end = field.accented ? skipAccents(field.text, index + 1) : index + 1
  while (end < field.text.length && !field.wordStarts[end] && ALPHANUMERIC.test(field.text[end]!)) {
    end = field.accented ? skipAccents(field.text, end + 1) : end + 1
  }
  return end
}

// One substitution, insertion, deletion, or swap of neighbours; with
// `swapOnly`, only a swap.
function withinOneEdit(left: string, right: string, swapOnly: boolean): boolean {
  if (Math.abs(left.length - right.length) > (swapOnly ? 0 : 1)) return false
  let index = 0
  while (index < left.length && index < right.length && left[index] === right[index]) index++
  const restLeft = left.slice(index)
  const restRight = right.slice(index)
  const swapped =
    restLeft.length > 1 &&
    restLeft[0] === restRight[1] &&
    restLeft[1] === restRight[0] &&
    restLeft.slice(2) === restRight.slice(2)
  if (swapOnly) return swapped
  return (
    swapped ||
    restLeft === restRight ||
    restLeft.slice(1) === restRight.slice(1) ||
    restLeft.slice(1) === restRight ||
    restLeft === restRight.slice(1)
  )
}

const WHOLE_WORD = 1
// The bonus for a field equal to the whole query lifts a whole word to this.
export const WHOLE_NAME = 1.5
const MID_WORD = 0.3
const TYPO = 0.45
// Whole words typed together are exact, so they rank with typos and above
// mid-word hits, though below a match at a word start.
const JOINED_WORDS = 0.6

interface TokenMatch extends SearchRange {
  readonly score: number
  /** Separate ranges, for words typed together. */
  readonly letters?: ReadonlyArray<SearchRange>
}

/**
 * Mid-word hits need four or more characters and `midWord`, so "del" does not find "model".
 * Typos preserve the first letter except for swaps; short tokens allow fewer edits to limit noise.
 * Numbers never match with a typo because different pull request numbers must stay distinct.
 */
function matchToken(
  field: SearchField,
  token: string,
  typos: boolean,
  isPrimary: boolean,
  midWord: boolean,
): TokenMatch | null {
  if (token.length === 0) return null
  let best: TokenMatch | null = null
  const ownBoundary = !ALPHANUMERIC.test(token[0]!) && !SYMBOL.test(token[0]!)
  for (
    let index = field.text.indexOf(field.accented ? token[0]! : token);
    index !== -1;
    index = field.text.indexOf(field.accented ? token[0]! : token, index + 1)
  ) {
    const end = field.accented ? wordEndAt(field.text, token, index) : index + token.length
    if (end === -1) continue
    // A token that opens with punctuation (".ts") brings its own boundary, as in messages.
    if (field.wordStarts[index] || ownBoundary) {
      // Whole when the match ends where a word ends: "t3c" is a prefix of
      // "t3code", ".ts" whole in "index.ts" but a prefix in "parser.tsx".
      const whole =
        end >= field.text.length ||
        (!marksContinueWord(field.text, end) && (field.wordStarts[end] === 1 || !ALPHANUMERIC.test(field.text[end]!)))
      let runEnd = index + token.length
      for (
        let at = end;
        at < field.text.length && (ALPHANUMERIC.test(field.text[at]!) || marksContinueWord(field.text, at));
        runEnd++
      )
        at = field.accented ? skipAccents(field.text, at + 1) : at + 1
      const score = whole ? WHOLE_WORD : 0.7 + (0.2 * token.length) / (runEnd - index)
      if (best === null || score > best.score) {
        best = { score, start: index, end }
      }
      if (score === WHOLE_WORD) return best
    } else if (midWord && token.length >= 4 && best === null) {
      best = { score: MID_WORD, start: index, end }
    }
  }
  // Joined words are exact, so they count without the typo pass: a strong
  // match elsewhere must not hide "VS Code" for "vscode".
  if ((best === null || best.score <= MID_WORD) && isPrimary) {
    const joined = matchJoinedWords(field, token)
    if (joined) return joined
  }
  if ((best !== null && best.score > MID_WORD) || !typos || token.length < 3) return best
  // Numbers skip typos to keep pull requests distinct. Words with digits ("t3code") do not.
  if (LETTER.test(token)) {
    const next = (at: number) => (field.accented ? skipAccents(field.text, at + 1) : at + 1)
    for (let index = 0; index < field.text.length; index++) {
      if (!field.wordStarts[index]) continue
      // People rarely mistype the first letter, so a typo keeps it, unless it
      // swaps the first two of a longer word ("ing" is not "nig…").
      const first = field.text[index]
      const firstLetterKept =
        first === token[0] || (token.length > 3 && first === token[1] && field.text[next(index)] === token[0])
      if (!firstLetterKept) continue
      // The whole run, across camelCase joins: "githbu" is "GitHub". `ends`
      // maps each letter to its source end, after any decomposed accent.
      let word = first!
      const ends = [next(index)]
      for (let at = ends[0]!; at < field.text.length && ALPHANUMERIC.test(field.text[at]!); ) {
        word += field.text[at]
        at = next(at)
        ends.push(at)
      }
      // Short tokens forgive a swapped pair or one missing letter ("srv" for
      // "serv…"); any other edit of a three- or four-letter word matches too
      // much ("cron" would find every "con…").
      const short = token.length <= 4
      // The same length first, so "githbu" highlights all of "GitHub".
      const lengths = short ? [token.length, token.length + 1] : [token.length, token.length - 1, token.length + 1]
      for (const length of lengths) {
        if (length > word.length) continue
        const prefix = word.slice(0, length)
        if (withinOneEdit(token, prefix, short && length === token.length)) {
          return { score: TYPO, start: index, end: ends[length - 1]! }
        }
      }
    }
  }
  return best
}

/**
 * Short words followed by a short prefix are noise inside a title ("inth" in "in thread").
 * Allow them at its start ("t3co"), before three letters ("gomod"), or a whole word ("vscode").
 */
function matchJoinedWords(field: SearchField, token: string): TokenMatch | null {
  const prefixEnd = (at: number, end: number, text: string) => {
    if (!field.accented) {
      return text.length <= end - at && field.text.startsWith(text, at) ? at + text.length : -1
    }
    const matchEnd = wordEndAt(field.text, text, at)
    return matchEnd !== -1 && matchEnd <= end ? matchEnd : -1
  }
  const plainWord = (start: number, end: number) => {
    const slice = field.text.slice(start, end)
    return field.accented ? slice.replace(COMBINING_ACCENT_ALL, '') : slice
  }
  for (let start = field.text.indexOf(token[0]!); start !== -1; start = field.text.indexOf(token[0]!, start + 1)) {
    if (!field.wordStarts[start]) continue
    const runs: SearchRange[] = []
    let at = start
    let rest = token
    while (rest.length > 0 && at < field.text.length) {
      const end = wordEnd(field, at)
      const matchEnd = prefixEnd(at, end, rest)
      const word = matchEnd === -1 ? plainWord(at, end) : ''
      if (matchEnd !== -1) {
        runs.push({ start: at, end: matchEnd })
        rest = ''
      } else if (rest.startsWith(word)) {
        runs.push({ start: at, end })
        rest = rest.slice(word.length)
        at = end
        // "dont" ends in the letters after the apostrophe of "Don't"; a longer query
        // ("vscodesettings" for "VS Code's settings") goes on at the next word.
        const endsAfterApostrophe =
          field.text[at] === "'" && at + 1 < field.text.length && prefixEnd(at + 1, wordEnd(field, at + 1), rest) !== -1
        if (endsAfterApostrophe) at++
        else while (at < field.text.length && !field.wordStarts[at]) at++
      } else {
        break
      }
    }
    const last = runs.at(-1)
    if (rest.length > 0 || last === undefined || runs.length < 2) continue
    if (
      last.end === wordEnd(field, last.start) ||
      plainWord(last.start, last.end).length >= 3 ||
      start === field.wordStarts.indexOf(1) ||
      runs.slice(0, -1).every((run) => plainWord(run.start, run.end).length >= 3)
    ) {
      return { score: JOINED_WORDS, start, end: last.end, letters: runs }
    }
  }
  return null
}

export interface WeightedSearchField {
  readonly value: string
  /** `value` folded; set on first use, so fields kept across keystrokes fold once. */
  prepared?: SearchField
  readonly weight: number
  /** Only a whole-word match counts, as for a short query against keywords. */
  readonly wholeWords?: boolean
  /**
   * Only a match at a word start counts, without typos: hidden keywords that
   * matched loosely would list results the user cannot see why for.
   */
  readonly keyword?: boolean
  /**
   * Where the thread lives (project, environment): it helps a match, but a
   * word start there does not make the match strong, so it never turns off
   * joined words or typos for the titles.
   */
  readonly context?: boolean
  /**
   * A token of four or more letters may match inside a word here. Only thread
   * titles allow it: inside a command name or a branch it reads as junk
   * ("arch" in "Search").
   */
  readonly midWord?: boolean
}

interface SearchFieldsMatch {
  /** Roughly 0.3 (inside a word) to 1.5 (exact title). */
  readonly quality: number
  /**
   * Every non-filler token has three or more characters and matched a whole word at full
   * weight, before phrase bonuses. Optional filler words don't count either way.
   */
  readonly wholeWords: boolean
  /** Every token matched at a word start, without a typo. */
  readonly strong: boolean
  /** Source ranges matched in the first field, for highlighting. */
  readonly primaryRanges: ReadonlyArray<SearchRange>
}

function preparedField(weighted: WeightedSearchField): SearchField {
  weighted.prepared ??= prepareSearchField(weighted.value)
  return weighted.prepared
}

// The start of a picked query counts from three letters: "n" is too little to go on.
export const PICK_PREFIX_MIN_LENGTH = 3

const FILLER_WORDS = new Set(['a', 'an', 'and', 'for', 'in', 'of', 'on', 'the', 'to', 'with'])

// Sorted, with overlapping ranges joined.
function mergeRanges(ranges: ReadonlyArray<SearchRange>): SearchRange[] {
  const merged: SearchRange[] = []
  for (const range of [...ranges].sort((left, right) => left.start - right.start)) {
    const last = merged.at(-1)
    if (last && range.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) }
    } else {
      merged.push({ start: range.start, end: range.end })
    }
  }
  return merged
}

// A keystroke scores every thread for one query, so its tokens are split once.
let lastQuery: { readonly query: string; readonly tokens: string[]; readonly fillerOptional: boolean } | undefined

function queryTokens(normalizedQuery: string) {
  if (lastQuery?.query !== normalizedQuery) {
    const tokens = normalizedQuery.split(' ').filter((token) => token.length > 0)
    // A phrase-style query ("fix the sidebar") carries filler words a name may
    // leave out; they count where they match but are not required.
    lastQuery = {
      query: normalizedQuery,
      tokens,
      fillerOptional: tokens.some((token) => !FILLER_WORDS.has(token)),
    }
  }
  return lastQuery
}

// Where `word` ends when it is at `at` in folded `text`, or -1. A separate accent
// inside the word is skipped: "resume" is at "re\u0301sume\u0301". Only marks the word
// does not hold are skipped, and only after a letter, so a run of marks is read once.
function wordEndAt(text: string, word: string, at: number): number {
  let end = at
  let afterLetter = false
  for (let index = 0; index < word.length; index++) {
    while (afterLetter && end < text.length && word[index] !== text[end] && COMBINING_ACCENT.test(text[end]!)) {
      end++
    }
    if (word[index] !== text[end]) return -1
    if (!COMBINING_ACCENT.test(text[end]!)) afterLetter = ALPHANUMERIC.test(text[end]!)
    end++
  }
  return afterLetter ? skipAccents(text, end) : end
}

// Where `words` sit side by side in `field` as whole words, whatever whitespace is between them.
function findWholePhrase(field: SearchField, words: ReadonlyArray<string>): SearchRange | null {
  const { text } = field
  const first = words[0]!
  // A phrase that opens with punctuation ("#12 fix") brings its own boundary, as a token does.
  const ownBoundary = !ALPHANUMERIC.test(first[0]!) && !SYMBOL.test(first[0]!)
  for (let start = text.indexOf(first[0]!); start !== -1; start = text.indexOf(first[0]!, start + 1)) {
    if (!field.wordStarts[start] && !ownBoundary) continue
    let end = wordEndAt(text, first, start)
    for (let word = 1; word < words.length && end !== -1; word++) {
      let separator = end
      while (separator < text.length && COMBINING_ACCENT.test(text[separator]!)) separator++
      let next = separator
      while (next < text.length && WHITESPACE.test(text[next]!)) next++
      end = next > separator ? wordEndAt(text, words[word]!, next) : -1
    }
    if (end === -1) continue
    // A separate accent belongs to the last word: "cafe" does not end a word in "caféteria".
    while (end < text.length && COMBINING_ACCENT.test(text[end]!)) end++
    const endsWord =
      end >= text.length ||
      (!marksContinueWord(text, end) && (field.wordStarts[end] === 1 || !ALPHANUMERIC.test(text[end]!)))
    if (endsWord) return { start, end }
  }
  return null
}

/**
 * An exact query: one field must hold its words together as typed, as whole
 * words. Typos, joined words, mid-word hits and optional filler do not count.
 */
function matchExactPhrase(phrase: string, fields: ReadonlyArray<WeightedSearchField>): SearchFieldsMatch | null {
  // An empty word would match everywhere, and loop forever in `findWholePhrase`.
  const words = phrase.split(' ').filter((word) => word.length > 0)
  if (words.length === 0) return null
  let best = 0
  let primaryRange: SearchRange | undefined
  for (const [position, weighted] of fields.entries()) {
    if (weighted.value.length === 0) continue
    const range = findWholePhrase(preparedField(weighted), words)
    if (range === null) continue
    best = Math.max(best, weighted.weight)
    if (position === 0) primaryRange = range
  }
  if (best === 0) return null
  const wholeName = primaryRange?.start === 0 && primaryRange.end === preparedField(fields[0]!).text.length
  const bonus = wholeName ? WHOLE_NAME - WHOLE_WORD : primaryRange !== undefined && words.length > 1 ? 0.25 : 0
  return {
    quality: best + bonus,
    wholeWords: best >= WHOLE_WORD,
    strong: true,
    primaryRanges: primaryRange ? [primaryRange] : [],
  }
}

/**
 * Every query token must match some field. Quality is the mean of each token's
 * best weighted match, plus a bonus when the first field holds the whole query
 * as a phrase or equals it.
 */
export function matchSearchFields(
  normalizedQuery: string,
  fields: ReadonlyArray<WeightedSearchField>,
  options?: { readonly typos?: boolean },
): SearchFieldsMatch | null {
  if (normalizedQuery.length === 0) return null
  const phrase = exactPhrase(normalizedQuery)
  if (phrase !== null) return matchExactPhrase(phrase, fields)
  const primary = fields[0]?.value ? preparedField(fields[0]) : undefined
  // An empty token would match everywhere, and loop forever in `matchToken`.
  const { tokens, fillerOptional } = queryTokens(normalizedQuery)
  if (tokens.length === 0) return null
  const primaryRanges: SearchRange[] = []
  let total = 0
  let counted = 0
  let notWhole = false
  let strong = true
  for (const token of tokens) {
    let best = 0
    let bestPrimary: TokenMatch | null = null
    let atWordStart = false
    for (const weighted of fields) {
      if (weighted.value.length === 0) continue
      const { weight, wholeWords, keyword, context, midWord } = weighted
      const field = preparedField(weighted)
      if (best >= weight && field !== primary && atWordStart) continue
      const typos = (options?.typos ?? false) && !keyword
      // Joined words only count in the name.
      const match = matchToken(field, token, typos, field === primary, midWord ?? false)
      if (match === null || match.score < (wholeWords ? WHOLE_WORD : keyword ? 0.7 : 0)) continue
      if (field === primary) bestPrimary = match
      if (match.score >= 0.7 && !context) atWordStart = true
      if (match.score * weight > best) best = match.score * weight
    }
    if (best === 0) {
      if (fillerOptional && FILLER_WORDS.has(token)) continue
      return null
    }
    strong &&= atWordStart
    if (bestPrimary) primaryRanges.push(...(bestPrimary.letters ?? [bestPrimary]))
    total += best
    counted += 1
    // Optional filler never decides the whole-word tier; a query of only filler never earns it.
    if (FILLER_WORDS.has(token)) notWhole ||= !fillerOptional
    else notWhole ||= token.length < PICK_PREFIX_MIN_LENGTH || best < WHOLE_WORD
  }
  let quality = total / counted
  if (primary?.accented) {
    const exact = wordEndAt(primary.text, normalizedQuery, 0) === primary.text.length
    let start = !exact && tokens.length > 1 ? primary.text.indexOf(normalizedQuery[0]!) : -1
    while (start !== -1 && wordEndAt(primary.text, normalizedQuery, start) === -1)
      start = primary.text.indexOf(normalizedQuery[0]!, start + 1)
    quality += exact ? WHOLE_NAME - WHOLE_WORD : start !== -1 ? 0.25 : 0
  } else if (primary) {
    if (primary.text === normalizedQuery) quality += WHOLE_NAME - WHOLE_WORD
    else if (tokens.length > 1 && primary.text.includes(normalizedQuery)) quality += 0.25
  }
  return {
    quality,
    wholeWords: !notWhole,
    strong,
    primaryRanges: mergeRanges(primaryRanges),
  }
}

export function isWholeNameMatch(quality: number): boolean {
  return quality >= WHOLE_NAME
}

// Whole words and prefixes share a class so "Compact" does not lift settings over "Compaction".
function matchClass(quality: number): number {
  return isWholeNameMatch(quality) ? 3 : quality >= 0.7 ? 2 : quality >= 0.4 ? 1 : 0
}

export interface RankedSearchItem<T, M> {
  readonly item: T
  readonly match: M
}

/**
 * Rank groups by match class to keep typing stable and thread use from outweighing equal commands.
 * Try typos only without word-start matches: they add noise beside real matches and cost per key.
 */
export function rankSearchGroups<
  G,
  T,
  M extends {
    readonly score: number
    readonly quality: number
    readonly strong: boolean
    readonly pickedAt?: number
    readonly pickedExactly?: boolean
    readonly groupQuality?: number
    readonly wholeWords?: boolean
    readonly use?: number
  },
>(
  groups: ReadonlyArray<{ readonly group: G; readonly items: ReadonlyArray<T> }>,
  score: (item: T, options: { readonly typos: boolean }, group: G) => M | null,
): Array<{ readonly group: G; readonly ranked: ReadonlyArray<RankedSearchItem<T, M>> }> {
  const rank = (typos: boolean) =>
    groups.map(({ group, items }) => {
      const options = { typos }
      const ranked: Array<RankedSearchItem<T, M>> = []
      for (const item of items) {
        const match = score(item, options, group)
        if (match !== null) ranked.push({ item, match })
      }
      return { group, ranked }
    })
  let ranked = rank(false)
  if (!ranked.some((entry) => entry.ranked.some(({ match }) => match.strong))) {
    ranked = rank(true)
  }
  return ranked
    .flatMap(({ group, ranked: items }, order) => {
      if (items.length === 0) return []
      // Use cannot lift a project-only match above a title match or cross match classes.
      // Picks reorder word matches, keeping typos and mid-word hits below them.
      // A longer-query pick must not pass a whole-name match for the current query.
      const wordMatch = (match: M) => Math.min(matchClass(match.quality), 2)
      const exactPickAt = (match: M) => (match.pickedExactly ? (match.pickedAt ?? 0) : 0)
      // Use reorders whole words or prefixes among themselves, never a prefix above a whole word.
      const wholeWord = (match: M) => Number(match.wholeWords ?? match.quality >= WHOLE_WORD)
      const sorted = [...items].sort(
        (left, right) =>
          wordMatch(right.match) - wordMatch(left.match) ||
          exactPickAt(right.match) - exactPickAt(left.match) ||
          matchClass(right.match.quality) - matchClass(left.match.quality) ||
          (right.match.pickedAt ?? 0) - (left.match.pickedAt ?? 0) ||
          wholeWord(right.match) - wholeWord(left.match) ||
          right.match.score - left.match.score ||
          (right.match.use ?? 0) - (left.match.use ?? 0),
      )
      const best = Math.max(...items.map(({ match }) => matchClass(match.groupQuality ?? match.quality)))
      return [{ group, ranked: sorted, best, order }]
    })
    .sort((left, right) => right.best - left.best || left.order - right.order)
    .map(({ group, ranked: items }) => ({ group, ranked: items }))
}

export interface SearchTermsMatch {
  readonly score: number
  readonly quality: number
  /** The quality its group ranks by, when lower; see `scoreSearchTerms`. */
  readonly groupQuality?: number
  readonly strong: boolean
  readonly ranges: ReadonlyArray<SearchRange>
}

const KEYWORD_QUALITY = 0.65
// Below this, keyword prefixes match too much: "co" or "pro" would list most
// settings. A short query still matches a keyword it equals ("pr").
const KEYWORD_QUERY_MIN_LENGTH = 4

/**
 * Keywords count less so hidden terms cannot lift a group above a matching name.
 * Short queries need whole keywords to avoid listing most settings for common prefixes.
 * `shown` is on screen beside the name, so it matches from its first letter: the owner can see why (Talos's own).
 */
export function scoreSearchTerms(
  normalizedQuery: string,
  terms: ReadonlyArray<string>,
  options?: { readonly typos?: boolean; readonly shown?: string | undefined },
): SearchTermsMatch | null {
  const words = exactPhrase(normalizedQuery) ?? normalizedQuery
  // Filler words ("the ci") do not make a short query long.
  const meaningful = words
    .split(' ')
    .filter((token) => !FILLER_WORDS.has(token))
    .join(' ')
  const short = (meaningful || words).length < KEYWORD_QUERY_MIN_LENGTH
  const fields: WeightedSearchField[] = terms.map((value, index) =>
    index === 0
      ? { value, weight: 1 }
      : // An alias typed in full ("pr") is deliberate, above a mere name prefix.
        { value, weight: short ? 0.8 : 0.6, wholeWords: short, keyword: true },
  )
  if (options?.shown) fields.push({ value: options.shown, weight: 0.6, keyword: true })
  const match = matchSearchFields(normalizedQuery, fields, options)
  return (
    match && {
      score: match.quality,
      quality: match.quality,
      // Below the word-start class: a match only outside the name must not put
      // its group above a result whose name matches. Inside the group an exact
      // alias still beats a name prefix ("pr" lists "Open pull requests" first).
      ...(match.primaryRanges.length > 0 ? {} : { groupQuality: Math.min(match.quality, KEYWORD_QUALITY) }),
      strong: match.strong,
      ranges: match.primaryRanges,
    }
  )
}
