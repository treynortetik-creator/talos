// Whether a passage of text holds what was typed, on the ported T3 ranker (paletteSearch.ts). Used by the search in Help.
import { foldSearchQuery, foldWords, scoreSearchTerms } from './paletteSearch.ts'

/** Whether every typed word is somewhere in the text (words in double quotes: together, as typed). `typos` forgives one slip a word. */
export function textMatches(text: string, query: string, typos = false): boolean {
  const folded = foldSearchQuery(query)
  if (folded.startsWith('"')) return scoreSearchTerms(folded, [text]) !== null
  const hay = foldWords(text)
  return (folded || foldWords(query))
    .split(' ')
    .every((word) => hay.includes(word) || (typos && scoreSearchTerms(word, [text], { typos }) !== null))
}
