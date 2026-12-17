import { describe, expect, it } from 'vitest'
import { captureChord, supportedChord } from '../../src/lib/captureChord.ts'
import { chordMatches, DEFAULT_KEYMAP } from '../../src/lib/keymap.ts'

const kd = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init)
const chordOf = (id: string) => DEFAULT_KEYMAP.find((e) => e.id === id)!.chord!

describe('Shift + punctuation chords', () => {
  it('Ctrl+Shift+[ is an allowed web chord, so recording it should give a chord', () => {
    expect(supportedChord({ code: 'BracketLeft', shift: true }, 'web')).toBe(true)
    const ev = kd({ code: 'BracketLeft', key: '{', ctrlKey: true, shiftKey: true })
    expect(captureChord(ev, false, 'web')).toEqual({ code: 'BracketLeft', shift: true })
  })
  it('Ctrl+Shift+/ can be recorded', () => {
    const ev = kd({ code: 'Slash', key: '?', ctrlKey: true, shiftKey: true })
    expect(captureChord(ev, false, 'web')).toEqual({ code: 'Slash', shift: true })
  })
  it('a stored Ctrl+Shift+. binding fires when pressed', () => {
    const ev = kd({ code: 'Period', key: '>', ctrlKey: true, shiftKey: true })
    expect(chordMatches(ev, { code: 'Period', shift: true }, false)).toBe(true)
  })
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
  it('Ctrl+Meta is not Ctrl elsewhere', () => {
    const ev = kd({ code: 'KeyF', key: 'f', metaKey: true, ctrlKey: true })
    expect(chordMatches(ev, chordOf('findInThread'), false)).toBe(false)
  })
})

describe('German keyboard', () => {
  it('Ctrl+/ typed as Ctrl+Shift+7 opens Keyboard shortcuts', () => {
    const ev = kd({ code: 'Digit7', key: '/', ctrlKey: true, shiftKey: true })
    expect(chordMatches(ev, chordOf('shortcuts'), false)).toBe(true)
  })
  it('Ctrl+- on the Slash key stays ignored', () => {
    const ev = kd({ code: 'Slash', key: '-', ctrlKey: true })
    expect(chordMatches(ev, chordOf('shortcuts'), false)).toBe(false)
  })
})
