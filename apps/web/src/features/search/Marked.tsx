// Text with its matches marked. Built from text nodes only, and hidden characters are shown, never obeyed.
import { Fragment } from 'react'
import { revealHiddenSlice } from '../cards/util.ts'
import { segments } from './logic.ts'

/** Where `word` stands in `text`, ignoring case. The word is compared as text, never read as a pattern. */
function findWord(text: string, word: string): Array<[number, number]> {
  const want = word.toLocaleLowerCase()
  const out: Array<[number, number]> = []
  if (!want) return out
  for (let at = 0; at + word.length <= text.length; at++) {
    if (text.slice(at, at + word.length).toLocaleLowerCase() !== want) continue
    out.push([at, at + word.length])
    at += word.length - 1
  }
  return out
}

export function Marked({
  text,
  ...by
}: { text: string } & ({ word: string } | { marks: ReadonlyArray<readonly [number, number]> })) {
  let end = 0
  return segments(text, 'marks' in by ? by.marks : findWord(text, by.word)).map((s, i) => {
    const from = end
    end += s.text.length
    const shown = revealHiddenSlice(text, from, end)
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and never reordered
      <Fragment key={i}>
        {s.mark ? <mark className="rounded-sm bg-accent/25 px-0.5 text-text">{shown}</mark> : shown}
      </Fragment>
    )
  })
}
