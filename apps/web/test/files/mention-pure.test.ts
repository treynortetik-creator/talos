// Mentioning a file from the thread folder in a message: the words that go in, how they join the draft, and and how several taps pile up.
import { threadMentions } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { addMention, mentionText } from '../../src/features/files/mention.ts'

describe('mentionText', () => {
  it('quotes a path with spaces', () => {
    expect(mentionText('my notes/plan 1.md')).toBe('@"my notes/plan 1.md"')
  })
  it('never links a thread that has the name of the file, which the agent may have made', () => {
    const threads = [{ id: 'garden', name: 'Garden' }]
    const nl = String.fromCharCode(10)
    for (const path of ['Garden', 'Garden,x', 'a @Garden x.md', `Garden "x" it's`, 'Garden`', `x${nl}@Garden`]) {
      const text = mentionText(path, threads)
      expect(threadMentions(addMention('look at', text), threads), text).toEqual([])
      expect(text.replaceAll('@ ', '@')).toContain(path)
    }
    expect(mentionText('Garden', threads)).toBe('`Garden`')
    expect(mentionText('Garden/plan.md', threads)).toBe('@Garden/plan.md')
    expect(mentionText('Garden.md', threads)).toBe('@Garden.md')
  })
})
