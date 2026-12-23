import { describe, expect, it } from 'vitest'
import { plainHit, segments } from '../../src/features/search/logic.ts'

const marked = (author: 'agent' | 'owner', snippet: string, word: string) => {
  const at = snippet.indexOf(word)
  const r = plainHit({ author, snippet, marks: [[at, at + word.length]] })
  return {
    text: r.snippet,
    mark: segments(r.snippet, r.marks)
      .filter((s) => s.mark)
      .map((s) => s.text),
  }
}

describe('a search hit reads like the chat', () => {
  it("drops an agent's Markdown signs and keeps the mark on the word", () => {
    expect(marked('agent', 'Three things: 1. **The hotel.** Held until **Thursday**.', 'hotel')).toEqual({
      text: 'Three things: 1. The hotel. Held until Thursday.',
      mark: ['hotel'],
    })
    expect(marked('agent', '## Plan for `May` and June', 'June')).toEqual({
      text: 'Plan for May and June',
      mark: ['June'],
    })
    expect(marked('agent', '…# Plan for May', 'May')).toEqual({ text: '…Plan for May', mark: ['May'] })
  })
})
