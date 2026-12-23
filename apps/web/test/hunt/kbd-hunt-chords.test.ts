import { describe, expect, it } from 'vitest'
import { chordMatches, DEFAULT_KEYMAP } from '../../src/lib/keymap.ts'

const kd = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init)
const chordOf = (id: string) => DEFAULT_KEYMAP.find((e) => e.id === id)!.chord!

describe('Shift + punctuation chords', () => {
  it('an unshifted chord does not fire on the shifted character of a US key', () => {
    const ev = kd({ code: 'Slash', key: '?', ctrlKey: true, shiftKey: true })
    expect(chordMatches(ev, { code: 'Slash' }, false)).toBe(false)
  })
})

describe('Ctrl and Cmd together', () => {
  it('Ctrl+Cmd+F (macOS Enter Full Screen) is not the Search-this-thread chord', () => {
    const ev = kd({ code: 'KeyF', key: 'f', metaKey: true, ctrlKey: true })
    expect(chordMatches(ev, chordOf('findInThread'), true)).toBe(false)
  })
})

describe('German keyboard', () => {
  it('Ctrl+/ typed as Ctrl+Shift+7 opens Keyboard shortcuts', () => {
    const ev = kd({ code: 'Digit7', key: '/', ctrlKey: true, shiftKey: true })
    expect(chordMatches(ev, chordOf('shortcuts'), false)).toBe(true)
  })
})
