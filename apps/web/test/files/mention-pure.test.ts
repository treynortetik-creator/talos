// Mentioning a file from the thread folder in a message: the words that go in, how they join the draft, and and how several taps pile up.
import { describe, expect, it } from 'vitest'
import { addMention, mentionText } from '../../src/features/files/mention.ts'

describe('mentionText', () => {
  it('writes the thread-relative path after an @', () => {
    expect(mentionText('notes/plan.md')).toBe('@notes/plan.md')
  })
  it('quotes a path with spaces', () => {
    expect(mentionText('my notes/plan 1.md')).toBe('@"my notes/plan 1.md"')
  })
  it('never writes a quote it cannot close: a path with a quote in it goes in plain', () => {
    expect(mentionText('a"b.md')).toBe('@a"b.md')
    expect(mentionText('a"b/c d.md')).toBe(`@'a"b/c d.md'`)
    expect(mentionText(`a"b/it's d.md`)).toBe(`@a"b/it's d.md`)
  })
})

describe('addMention', () => {
  it('fills an empty draft and leaves the caret after a space', () => {
    expect(addMention('', '@a.md')).toBe('@a.md ')
  })
  it('keeps the words already there and adds one space between', () => {
    expect(addMention('look at', '@a.md')).toBe('look at @a.md ')
  })
  it('does not double the space when the draft ends with one', () => {
    expect(addMention('look at ', '@a.md')).toBe('look at @a.md ')
  })
  it('starts on a fresh line after a line break', () => {
    const nl = String.fromCharCode(10)
    expect(addMention(`look at${nl}`, '@a.md')).toBe(`look at${nl}@a.md `)
  })
})
