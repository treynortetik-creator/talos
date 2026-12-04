// Text that went through Notes, Messages or a chat comes back wrapped in curly quotes, with stray spaces or a zero-width
// character on either end. Whatever the owner pastes into a link or path box is cleaned the same way before it is checked.
import { describe, expect, it } from 'vitest'
import { cleanPasted } from '../../src/lib/pastedText.ts'

describe('cleanPasted', () => {
  it('strips curly, straight and angle quotes and spaces at either end', () => {
    expect(cleanPasted('\u201C/Users/alex/agent\u201D')).toBe('/Users/alex/agent')
    expect(cleanPasted(" '/Users/alex/agent' ")).toBe('/Users/alex/agent')
    expect(cleanPasted('\u2018https://example.com/enroll#abc\u2019')).toBe('https://example.com/enroll#abc')
    expect(cleanPasted('<https://example.com>')).toBe('https://example.com')
    expect(cleanPasted('\u00A0\u200B"x"\u200B\n')).toBe('x')
  })
  it('leaves quotes inside the text alone', () => {
    expect(cleanPasted('/Users/alex/Alex\u2019s folder')).toBe('/Users/alex/Alex\u2019s folder')
  })
  it('empty stays empty', () => expect(cleanPasted('  \u201C\u201D ')).toBe(''))
})
