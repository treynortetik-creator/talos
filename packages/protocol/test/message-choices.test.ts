// Message.choices: the short answers an agent text message offers. Optional and read with a catch, so an older peer shows the
// plain text and a value this build cannot read never takes the message down.
import { describe, expect, it as test } from 'vitest'
import { newId } from '../src/ids.ts'
import { Message } from '../src/models.ts'

const base = {
  id: newId('m'),
  thread_id: 'trip',
  author: 'agent',
  kind: 'text',
  text: 'Shall I book it?',
  created_at: '2026-11-26T15:00:00.000Z',
}

describe('Message.choices', () => {
  test('too many, too long, empty, a repeat, an untidy or non-text value: absent, and the message still parses', () => {
    for (const choices of [
      ['a', 'b', 'c', 'd', 'e'],
      ['x'.repeat(81)],
      [],
      [''],
      ['Yes', 'Yes'],
      [' Yes'],
      ['two\nlines'],
      ['hid\u202eden'],
      [1],
      'Yes',
    ]) {
      const m = Message.parse({ ...base, choices })
      expect(m.choices).toBeUndefined()
      expect(m.text).toBe(base.text)
    }
    expect(Message.parse({ ...base, choices: ['x'.repeat(80)] }).choices).toEqual(['x'.repeat(80)])
  })
})
