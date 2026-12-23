// The note for a message that did not get through and whose thread was deleted meanwhile (src/gone-thread-note.ts).
import { describe, expect, it } from 'vitest'
import { goneThreadNotes, MsgId, newUlid, refusedMessageNoteId } from '../src/index.ts'

describe('goneThreadNotes', () => {
  it('says what happened, what to do, and the words exactly as written', () => {
    expect(goneThreadNotes('It was refused.', { text: '  two\n lines ' })).toEqual([
      'It was refused.\nThe thread you wrote it in is no longer there. To send it, copy it into another thread:\n\n  two\n lines ',
    ])
  })
  it('names the files and keeps the shared page', () => {
    const [note] = goneThreadNotes('x', {
      text: '',
      attachments: [{ name: 'plan.pdf' }, { name: '' }],
      refs: [{ kind: 'memory', path: 'trips/rome.md' }, { path: 7 }],
      share_content: { url: 'https://example.com/a', title: 'A page', text: 'its words' },
    })
    expect(note).toContain('Shared with it:\nA page\nhttps://example.com/a\nits words')
    expect(note).toContain('Memory notes sent with it: trips/rome.md\n')
    expect(note).toContain('Attached, to be added again: plan.pdf, a file')
  })
  it('with nothing readable it still says what happened', () => {
    expect(goneThreadNotes('It was refused.', { text: 5, attachments: 'no', share_content: null })).toEqual([
      'It was refused.\nThe thread you wrote it in is no longer there.',
    ])
  })
  it('a long message runs on in further rows, no character lost or cut in half', () => {
    for (const pad of [0, 1]) {
      const text = 'b'.repeat(pad) + '\u{1F600}'.repeat(16_000 - pad)
      const notes = goneThreadNotes('x', { text })
      expect(notes).toHaveLength(2)
      expect(notes.join('')).toContain(text)
      for (const n of notes) {
        expect(n.length).toBeLessThanOrEqual(32_000)
        expect(n).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
      }
    }
  })
})

it('each row of one note has its own valid id, and the first is the plain one', () => {
  const id = newUlid()
  const ids = [0, 1, 2].map((part) => refusedMessageNoteId(id, part))
  expect(ids[0]).toBe(`m_${id}`)
  expect(new Set(ids).size).toBe(3)
  for (const x of ids) expect(MsgId.safeParse(x).success).toBe(true)
})
