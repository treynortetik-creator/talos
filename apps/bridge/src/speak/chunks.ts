// How a long message is cut into pieces for read aloud, so the first words play within seconds instead of after the whole
// message is made. The first piece is short (it decides how soon sound starts); each later piece may be about twice the one
// before, up to a cap, so the next piece is usually made before the one playing ends. Cuts fall at sentence ends; a sentence
// longer than the budget is cut at a clause mark, else at a word. Pure: no clock, no files.
import { SPEAK_MAX_MARKS, type SpeakMark } from '@talos-app/protocol'

/** The first piece: at most this many characters (sentences are packed while they fit). It decides how soon sound starts. */
export const FIRST_CHUNK_MAX = 160
/** The second piece: about fifty seconds of speech, made in about a second while the first plays. The third takes the rest. */
export const SECOND_CHUNK_MAX = 1000

const len = (s: string) => Array.from(s).length

/** Sentences, each keeping its own end mark and the space after it: "One. Two?" -> ["One. ", "Two?"]. */
export function sentences(text: string): string[] {
  const out: string[] = []
  let start = 0
  let i = 0
  while (i < text.length) {
    const c = text[i] as string
    if (c === '\n') {
      while (text[i] === '\n') i++
    } else if ('.!?…'.includes(c)) {
      let j = i
      while (j < text.length && '.!?…'.includes(text[j] as string)) j++
      while (j < text.length && `"'”’)]`.includes(text[j] as string)) j++
      // an end mark only ends a sentence before a space or the end ("3.5" and "e.g.x" do not)
      if (j < text.length && !/\s/.test(text[j] as string)) {
        i = j
        continue
      }
      i = j
      while (i < text.length && /[ \t]/.test(text[i] as string)) i++
      while (text[i] === '\n') i++
    } else {
      i++
      continue
    }
    out.push(text.slice(start, i))
    start = i
  }
  if (start < text.length) out.push(text.slice(start))
  return out
}

/** Cuts the front off an over-long sentence: at most `max` characters, at a clause mark in the back half, else a word. */
function cutOnce(s: string, max: number): [string, string] {
  const head = Array.from(s).slice(0, max).join('')
  for (let i = head.length - 1; i >= Math.floor(head.length / 2); i--) {
    if (/[,;:—–]/.test(head[i] as string) && /\s/.test(s[i + 1] ?? ' ')) return [s.slice(0, i + 1), s.slice(i + 1)]
  }
  const sp = head.lastIndexOf(' ')
  const cut = sp > head.length / 4 ? sp + 1 : head.length
  return [s.slice(0, cut), s.slice(cut)]
}

/**
 * `text` cut at sentence ends into pieces whose size `budgetFor` gives (by the place of the piece, 0 for the first). Joined
 * they are the text again (minus surrounding blanks per piece). A text that fits the first budget is one piece.
 */
function pack(text: string, budgetFor: (index: number) => number): string[] {
  const t = text.trim()
  if (len(t) <= budgetFor(0)) return t ? [t] : []
  const chunks: string[] = []
  let cur = ''
  let budget = budgetFor(0)
  const flush = () => {
    const c = cur.trim()
    if (c) {
      chunks.push(c)
      budget = budgetFor(chunks.length)
    }
    cur = ''
  }
  for (const s of sentences(t)) {
    if (len(cur) + len(s) <= budget) {
      cur += s
      continue
    }
    if (cur.trim()) flush()
    if (len(s) <= budget) {
      cur = s
      continue
    }
    // each cut takes the budget of its own piece, so a long sentence grows like the rest
    let rest = s
    while (len(rest) > budget) {
      const [head, tail] = cutOnce(rest, budget)
      cur = head
      flush()
      rest = tail
    }
    cur = rest
  }
  flush()
  return chunks
}

/** The pieces a tap reads a message in: at most three, a short first one and then two that grow, so a message has at most two joins. */
export function speakChunks(text: string): string[] {
  return pack(text, (i) => [FIRST_CHUNK_MAX, SECOND_CHUNK_MAX, Number.POSITIVE_INFINITY][Math.min(i, 2)] as number)
}

/** Letters and marks without the blanks: cutting and joining pieces changes only blanks, so this places a line in its piece. */
const solid = (s: string) => len(s.replace(/\s/g, ''))

/** For each of `chunks` (the pieces of `text`), which line of the message is read when. `lines`: where each line of `text` came from. */
export function speakMarks(text: string, chunks: string[], lines: number[]): SpeakMark[][] {
  let end = 0
  const rows = text.split('\n').map((row, i) => {
    const start = end
    end += solid(row)
    return { start, end, line: lines[i] as number }
  })
  let to = 0
  return chunks.map((chunk) => {
    const from = to
    to += solid(chunk)
    return rows
      .filter((r) => r.end > from && r.start < to)
      .slice(0, SPEAK_MAX_MARKS)
      .map((r) => ({ line: r.line, at: Math.max(0, Math.round(((r.start - from) / (to - from)) * 1000) / 1000) }))
  })
}

/** The most characters of one batch a message is made ahead in: a tap that comes meanwhile waits for one batch, not for the message. */
export const AHEAD_BATCH_MAX = 160

/** The message in sentence batches for making it ahead; the batches are laid end to end as samples, so where they end is not heard. */
export function batches(text: string, max = AHEAD_BATCH_MAX): string[] {
  return pack(text, () => max)
}
