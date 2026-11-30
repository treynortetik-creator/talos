// The phone's keys bar and text line (remote/TypingBar.tsx): the bytes each control sends, sticky Ctrl, Hide typing, what a paste
// keeps, the 4 KiB refusal, and that the field is a terminal field (16 px, no autocorrect, no autofill). The real thing in a
// browser, with the real xterm, is test/terminal/remote-typing.spec.ts.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TypingBar } from '../../src/features/terminal/remote/TypingBar.tsx'

afterEach(cleanup)
const bytesOf = (b: Uint8Array) => String.fromCharCode(...b)

function bar(over: { appMode?: boolean } = {}) {
  const sent: string[] = []
  const tooLong = vi.fn()
  render(
    <TypingBar
      send={(b) => (sent.push(bytesOf(b)), true)}
      applicationCursorKeys={() => over.appMode ?? false}
      onTooLong={tooLong}
    />,
  )
  return { sent, tooLong, line: screen.getByTestId('term-line') as HTMLInputElement }
}
const click = (id: string) => fireEvent.click(screen.getByTestId(id))

describe('the keys bar', () => {
  it('Esc, Tab, ^C and Enter send their bytes', () => {
    const { sent } = bar()
    for (const id of ['key-esc', 'key-tab', 'key-ctrl-c', 'key-enter']) click(id)
    expect(sent).toEqual(['\x1b', '\t', '\x03', '\r'])
  })

  it('the arrows are CSI, or SS3 when the terminal is in application cursor mode', () => {
    const a = bar()
    for (const d of ['up', 'down', 'right', 'left']) click(`key-${d}`)
    expect(a.sent).toEqual(['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D'])
    cleanup()
    const b = bar({ appMode: true })
    for (const d of ['up', 'down', 'right', 'left']) click(`key-${d}`)
    expect(b.sent).toEqual(['\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD'])
  })

  it('every key is at least 44 px tall, labelled, and reachable by name', () => {
    bar()
    for (const name of ['Esc', 'Tab', 'Ctrl', '^C', 'Enter', 'Left', 'Up', 'Down', 'Right', 'Hide typing'])
      expect(screen.getByRole('button', { name }).className).toContain('min-h-11')
  })
})

describe('sticky Ctrl', () => {
  it('arms on a tap (aria-pressed), the next letter typed in the line is Ctrl+it, and Ctrl lets go', () => {
    const { sent, line } = bar()
    click('key-ctrl')
    expect(screen.getByTestId('key-ctrl').getAttribute('aria-pressed')).toBe('true')
    fireEvent.change(line, { target: { value: 'c' } })
    expect(sent).toEqual(['\x03'])
    expect(line.value).toBe('') // the letter is not left in the line
    expect(screen.getByTestId('key-ctrl').getAttribute('aria-pressed')).toBe('false')
    fireEvent.change(line, { target: { value: 'c' } }) // Ctrl has let go: now it is just text
    expect(sent).toEqual(['\x03'])
    expect(line.value).toBe('c')
  })

  it('with the cursor in the middle of the line, it is the character just typed that becomes Ctrl+it, not the last one in the line', () => {
    const { sent, line } = bar()
    fireEvent.change(line, { target: { value: 'ls -d' } }) // ends in d: Ctrl+D would end the agent's shell
    click('key-ctrl')
    // c typed after "ls", with the cursor moved back there
    fireEvent.change(line, { target: { value: 'lsc -d', selectionStart: 3, selectionEnd: 3 } })
    expect(sent).toEqual(['\x03'])
    expect(line.value).toBe('ls -d') // only the typed c is taken out
    expect(line.selectionStart).toBe(2) // and the cursor stays where it was
  })

  it('a character with no control byte sends nothing and still lets go', () => {
    const { sent, line } = bar()
    click('key-ctrl')
    fireEvent.change(line, { target: { value: '5' } })
    expect(sent).toEqual([])
    expect(screen.getByTestId('key-ctrl').getAttribute('aria-pressed')).toBe('false')
  })

  it('Ctrl with an arrow is the modified sequence', () => {
    const { sent } = bar()
    click('key-ctrl')
    click('key-left')
    expect(sent).toEqual(['\x1b[1;5D'])
  })
})

describe('the text line', () => {
  it('Send sends the text and Enter (the checkbox is on), then clears the line', () => {
    const { sent, line } = bar()
    fireEvent.change(line, { target: { value: 'land it now' } })
    click('term-send')
    expect(sent).toEqual(['land it now\r'])
    expect(line.value).toBe('')
  })

  it('with "Press Enter after the text" off, only the text goes', () => {
    const { sent, line } = bar()
    click('term-enter')
    fireEvent.change(line, { target: { value: 'half a' } })
    click('term-send')
    expect(sent).toEqual(['half a'])
  })

  it('the Enter key in the field sends, as Send does; there is no form around the field (a browser would offer to save its text)', () => {
    const { sent, line } = bar()
    fireEvent.change(line, { target: { value: 'ls' } })
    expect(line.closest('form')).toBeNull()
    fireEvent.keyDown(line, { key: 'Enter' })
    expect(sent).toEqual(['ls\r'])
    fireEvent.change(line, { target: { value: 'x' } })
    fireEvent.keyDown(line, { key: 'Enter', isComposing: true }) // an IME choosing a word is not Send
    expect(sent).toEqual(['ls\r'])
  })

  it('an empty line with Enter on sends Enter; with Enter off it sends nothing', () => {
    const { sent } = bar()
    click('term-send')
    click('term-enter')
    click('term-send')
    expect(sent).toEqual(['\r'])
  })

  it('a paste has its control bytes stripped, and lands where the cursor is', () => {
    const { line } = bar()
    fireEvent.change(line, { target: { value: 'ab' } })
    line.setSelectionRange(1, 1)
    fireEvent.paste(line, { clipboardData: { getData: () => 'X\x1b[31mY\x03\nZ' } })
    expect(line.value).toBe('aX[31mY Zb')
  })

  it('more than 4 KiB is refused with the screen told, and nothing is sent or cleared', () => {
    const { sent, tooLong, line } = bar()
    fireEvent.change(line, { target: { value: 'a'.repeat(4097) } })
    click('term-send')
    expect(sent).toEqual([])
    expect(tooLong).toHaveBeenCalledTimes(1)
    expect(line.value.length).toBe(4097)
  })

  it('the field is a terminal field: 16 px or more, no autocorrect, no autocapitalise, no spellcheck, no autofill', () => {
    const { line } = bar()
    expect(line.className).toContain('text-[16px]')
    expect(line.getAttribute('autocorrect')).toBe('off')
    expect(line.getAttribute('autocapitalize')).toBe('none')
    expect(line.getAttribute('autocomplete')).toBe('off')
    expect(line.getAttribute('spellcheck')).toBe('false')
    expect(line.getAttribute('id')).toBe('term-line')
    expect(document.querySelector('label[for="term-line"]')?.textContent).toBe('Text to send')
  })

  it('Hide typing makes the field a real password input (a save-password offer was chosen over the keyboard learning it), with no autocorrect, no autofill, no form, and nothing controlled', () => {
    const { line } = bar()
    expect(line.type).toBe('text')
    click('key-hide')
    expect(line.type).toBe('password')
    expect(line.className).not.toContain('text-security')
    expect(screen.getByTestId('key-hide').getAttribute('aria-pressed')).toBe('true')
    expect(line.getAttribute('autocomplete')).toBe('new-password')
    expect(line.getAttribute('autocorrect')).toBe('off')
    expect(line.getAttribute('autocapitalize')).toBe('none')
    expect(line.getAttribute('spellcheck')).toBe('false')
    expect(line.closest('form')).toBeNull()
    expect(document.querySelector('form')).toBeNull()
    click('key-hide')
    expect(line.type).toBe('text')
    expect(line.getAttribute('autocomplete')).toBe('off')
  })

  it("the field is uncontrolled: the typed text is the DOM input's own value, never a React-set value attribute, and is gone after Send", () => {
    const { line, sent } = bar()
    click('key-hide')
    fireEvent.change(line, { target: { value: 'canary-5d2c' } })
    expect(line.getAttribute('value')).toBeNull()
    click('term-send')
    expect(sent).toEqual(['canary-5d2c\r'])
    expect(line.value).toBe('')
    expect(line.getAttribute('value')).toBeNull()
    expect(document.body.innerHTML).not.toContain('canary')
  })

  it('what was typed is never in the page after Send, hidden or not: not the value, not an attribute', () => {
    const { line } = bar()
    click('key-hide')
    fireEvent.change(line, { target: { value: 'canary-77aa' } })
    click('term-send')
    expect(line.value).toBe('')
    expect(document.body.innerHTML).not.toContain('canary')
    expect(line.getAttribute('value') ?? '').not.toContain('canary')
  })
})

describe('nothing is kept', () => {
  it('the bar never writes to storage, and holds no text after Send', () => {
    const set = vi.spyOn(Storage.prototype, 'setItem')
    const { line } = bar()
    fireEvent.change(line, { target: { value: 'canary-6e1a' } })
    click('term-send')
    expect(set).not.toHaveBeenCalled()
    expect(document.body.innerHTML).not.toContain('canary')
    set.mockRestore()
  })
})
