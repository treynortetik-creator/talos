// A command line Talos writes for Claude Code to run through a shell (a headersHelper), and the reading of one back. The Mac's twin:
// apps/desktop/Sources/TalosDesktopCore/ShellLine.swift; both are checked against apps/desktop/Tests/Fixtures/nyx-entry-words.json.
//
// The grammar, the same on both sides: a line is words joined by one plain space; a word is either unquoted (not empty, no plain space)
// or exactly one single-quoted span covering the whole word (it may hold plain spaces, and be empty). No word holds a refused character.

/** The shell's own marks. */
const MARKS = new Set([...';&|<>$`\\"\'*?(){}[]!#~'])

/** Code point ranges refused in a word, listed so the Mac's twin carries the same list: the controls, DEL, the C1 controls and no-break space (U+0000-U+001F, U+007F-U+00A0), U+1680, U+2000-U+200F, U+2028-U+202F, U+205F-U+206F, U+3000, U+FEFF. */
const REFUSED: readonly (readonly [number, number])[] = [
  [0x00, 0x1f],
  [0x7f, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200f],
  [0x2028, 0x202f],
  [0x205f, 0x206f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
]

/** The first character of `word` a shell would read or a line could not carry (a plain space does not count: `quoteWord` quotes it), or undefined. Letters outside ASCII, such as é, are fine. */
export function shellReadChar(word: string): string | undefined {
  for (const ch of word) {
    const cp = ch.codePointAt(0) as number
    if (MARKS.has(ch) || REFUSED.some(([lo, hi]) => cp >= lo && cp <= hi)) return ch
  }
  return undefined
}

/** `word` as one shell word: as it is, or in single quotes when it has a plain space (or is empty); undefined when it holds a refused character. */
export function quoteWord(word: string): string | undefined {
  if (shellReadChar(word) !== undefined) return undefined
  return word === '' || word.includes(' ') ? `'${word}'` : word
}

/** The words of a line written with `quoteWord`, or null when the line is anything else (a quote in the middle of a word, an unclosed quote, a double quote, a backslash, a second space, other whitespace). */
export function splitLine(line: string): string[] | null {
  const cs = [...line]
  const out: string[] = []
  let i = 0
  for (;;) {
    let w = ''
    if (cs[i] === "'") {
      i++
      while (i < cs.length && cs[i] !== "'") {
        if (shellReadChar(cs[i] as string) !== undefined) return null
        w += cs[i++]
      }
      if (i >= cs.length) return null
      i++
    } else {
      while (i < cs.length && cs[i] !== ' ') {
        if (shellReadChar(cs[i] as string) !== undefined) return null
        w += cs[i++]
      }
      if (w === '') return null
    }
    out.push(w)
    if (i === cs.length) return out
    if (cs[i] !== ' ') return null
    i++
  }
}
