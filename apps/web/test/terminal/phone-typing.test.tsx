// The phone's typing (remote/PhoneTyping.tsx): the hidden input the phone's own keyboard types into, the key strip above the
// keyboard, the more-keys panel, sticky and locked Ctrl, Hide typing, paste, and that nothing typed is kept. The real thing in a
// browser, with the real xterm, is test/terminal/phone-tap-to-type.spec.ts.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SENTINEL } from '../../src/features/terminal/remote/keys.ts'
import { PhoneTyping } from '../../src/features/terminal/remote/PhoneTyping.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
const bytesOf = (b: Uint8Array) => new TextDecoder().decode(b)

let sent: string[] = []
let tooLong = vi.fn()
let appMode = false
beforeEach(() => {
  sent = []
  tooLong = vi.fn()
  appMode = false
})

/** The screen's own wiring: the keyboard is up exactly while the input has focus. */
function Harness() {
  const ref = useRef<HTMLInputElement>(null)
  const [kb, setKb] = useState(false)
  return (
    <PhoneTyping
      inputRef={ref}
      keyboard={kb}
      onKeyboard={setKb}
      send={(b) => (sent.push(bytesOf(b)), true)}
      applicationCursorKeys={() => appMode}
      onTooLong={tooLong}
    />
  )
}
const input = () => screen.getByTestId('term-type-input') as HTMLInputElement
const raise = () => {
  render(<Harness />)
  act(() => input().focus())
}
const click = (id: string) => fireEvent.click(screen.getByTestId(id))
const before = (inputType: string, data: string | null = null, init: InputEventInit = {}) => {
  let ok = true
  act(() => {
    ok = input().dispatchEvent(
      new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true, ...init }),
    )
  })
  return ok
}
const type = (text: string) => {
  for (const ch of text) before('insertText', ch)
}
const pressed = (id: string) => screen.getByTestId(id).getAttribute('aria-pressed')

describe('keyboard down: reading', () => {
  it('shows the round Type button and no strip; the hidden input is there but nothing has focus', () => {
    render(<Harness />)
    const fab = screen.getByRole('button', { name: 'Type' })
    expect(fab.className).toContain('size-[52px]')
    expect(screen.queryByTestId('key-strip')).toBeNull()
    expect(screen.queryByTestId('key-panel')).toBeNull()
    expect(document.activeElement).not.toBe(input())
  })

  it('the Type button raises the keyboard: it focuses the input, the strip comes and the button goes', () => {
    render(<Harness />)
    click('term-type-button')
    expect(document.activeElement).toBe(input())
    expect(screen.getByTestId('key-strip')).toBeTruthy()
    expect(screen.queryByTestId('term-type-button')).toBeNull()
  })

  it('the keyboard down again (the input loses focus) brings the Type button back and takes the strip and panel away', () => {
    raise()
    click('key-more')
    expect(screen.getByTestId('key-panel')).toBeTruthy()
    act(() => input().blur())
    expect(screen.getByTestId('term-type-button')).toBeTruthy()
    expect(screen.queryByTestId('key-strip')).toBeNull()
    expect(screen.queryByTestId('key-panel')).toBeNull()
  })
})

describe('the key strip', () => {
  it('Esc, Tab and ^C send their bytes', () => {
    raise()
    for (const id of ['key-esc', 'key-tab', 'key-ctrl-c']) click(id)
    expect(sent).toEqual(['\x1b', '\t', '\x03'])
  })

  it('the arrows are CSI, or SS3 when the terminal is in application cursor mode', () => {
    raise()
    for (const d of ['up', 'down', 'right', 'left']) click(`key-${d}`)
    expect(sent).toEqual(['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D'])
    sent = []
    appMode = true
    for (const d of ['up', 'down', 'right', 'left']) click(`key-${d}`)
    expect(sent).toEqual(['\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD'])
  })

  it('is one row of ten named keys, 44 px tall, each at least 32 px wide, with no wrapping', () => {
    raise()
    const strip = screen.getByTestId('key-strip')
    expect(strip.className).toContain('h-11')
    expect(strip.className).not.toContain('flex-wrap')
    const names = ['Esc', 'Tab', 'Ctrl', '^C', 'Left', 'Up', 'Down', 'Right', 'More keys', 'Hide keyboard']
    expect([...strip.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(names)
    for (const n of names) expect(screen.getByRole('button', { name: n }).className).toContain('min-w-8')
  })

  it('a tap on a key keeps the focus in the input: mousedown is prevented (pointerdown is not: WebKit then sends no click), and the keyboard stays up', () => {
    raise()
    for (const id of ['key-esc', 'key-ctrl', 'key-up', 'key-more', 'key-ctrl-c']) {
      const b = screen.getByTestId(id)
      expect(fireEvent.mouseDown(b), `${id} mousedown`).toBe(false)
      expect(fireEvent.pointerDown(b), `${id} pointerdown`).toBe(true)
      click(id)
      expect(document.activeElement, id).toBe(input())
    }
    for (const id of ['key-ctrl-d', 'key-paste', 'key-hide']) {
      const b = screen.getByTestId(id)
      expect(fireEvent.mouseDown(b), `${id} mousedown`).toBe(false)
    }
  })

  it('the hide keyboard key drops the keyboard (the one key that takes the focus away)', () => {
    raise()
    click('key-hide-keyboard')
    expect(document.activeElement).not.toBe(input())
    expect(screen.queryByTestId('key-strip')).toBeNull()
  })
})

describe('the hidden input', () => {
  it('typed text is sent at once, character by character, and the field stays at the sentinel', () => {
    raise()
    expect(input().value).toBe(SENTINEL)
    const handled = [...'ls -l'].map((ch) => !before('insertText', ch)) // preventDefault: the field is left alone
    expect(handled.every(Boolean)).toBe(true)
    expect(sent).toEqual(['l', 's', ' ', '-', 'l'])
    expect(input().value).toBe(SENTINEL)
  })

  it('Backspace is DEL, even with nothing typed (the sentinel is what it deletes)', () => {
    raise()
    before('deleteContentBackward')
    before('deleteContentBackward')
    expect(sent).toEqual(['\x7f', '\x7f'])
  })

  it('the Enter key, a line break and a paragraph are CR, once each', () => {
    raise()
    fireEvent.keyDown(input(), { key: 'Enter' })
    before('insertLineBreak')
    before('insertParagraph')
    expect(sent).toEqual(['\r', '\r', '\r'])
  })

  it('Enter while an IME is composing is not Enter', () => {
    raise()
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true })
    expect(sent).toEqual([])
  })

  it('a replacement (insertReplacementText) sends nothing and is cancelled', () => {
    raise()
    type('hel')
    expect(before('insertReplacementText', 'hello')).toBe(false)
    expect(sent).toEqual(['h', 'e', 'l'])
  })

  it('a composition is sent once, when it ends, and not while it is being worked out', () => {
    raise()
    fireEvent.compositionStart(input())
    before('insertCompositionText', 'に', { isComposing: true })
    before('insertCompositionText', 'にほ', { isComposing: true })
    input().value = `${SENTINEL}にほ`
    fireEvent(input(), new InputEvent('input', { bubbles: true, isComposing: true }))
    expect(sent).toEqual([])
    expect(input().value).toBe(`${SENTINEL}にほ`) // the IME's own text is not reset under it
    fireEvent.compositionEnd(input(), { data: '日本' })
    expect(sent).toEqual(['日本'])
    expect(input().value).toBe(SENTINEL)
  })

  it('a keyboard that cannot cancel beforeinput still sends once, and the input event puts the sentinel back', () => {
    raise()
    before('insertText', 'q', { cancelable: false })
    input().value = `${SENTINEL}q` // the browser typed it into the field
    fireEvent(input(), new InputEvent('input', { bubbles: true }))
    expect(sent).toEqual(['q'])
    expect(input().value).toBe(SENTINEL)
  })

  it('control bytes in typed text never reach the pane', () => {
    raise()
    before('insertText', 'a\x1b[31m\x03')
    before('insertText', '\x1b')
    expect(sent).toEqual(['a[31m'])
  })

  it('a format change, history step or drop sends nothing', () => {
    raise()
    for (const t of ['formatBold', 'historyUndo', 'insertFromDrop', 'deleteByCut']) before(t, 'x')
    expect(sent).toEqual([])
  })

  it('a paste has its control bytes stripped and is sent whole; the paste itself is cancelled', () => {
    raise()
    const ok = fireEvent.paste(input(), { clipboardData: { getData: () => 'echo hi\x1b[31m\x03\nnext' } })
    expect(ok).toBe(false)
    expect(sent).toEqual(['echo hi[31m next'])
  })

  it('more than 4 KiB pasted is refused with the screen told, and nothing is sent', () => {
    raise()
    fireEvent.paste(input(), { clipboardData: { getData: () => 'a'.repeat(4097) } })
    expect(sent).toEqual([])
    expect(tooLong).toHaveBeenCalledTimes(1)
  })

  it('is a terminal field: 16 px, no autocorrect, no autocapitalise, no spellcheck, no autofill, no form, Enter key hint', () => {
    raise()
    const el = input()
    expect(el.className).toContain('text-[16px]')
    expect(el.getAttribute('autocorrect')).toBe('off')
    expect(el.getAttribute('autocapitalize')).toBe('none')
    expect(el.getAttribute('autocomplete')).toBe('off')
    expect(el.getAttribute('spellcheck')).toBe('false')
    expect(el.getAttribute('enterkeyhint')).toBe('enter')
    expect(el.hasAttribute('data-1p-ignore')).toBe(true)
    expect(el.getAttribute('data-lpignore')).toBe('true')
    expect(el.getAttribute('data-form-type')).toBe('other')
    expect(el.type).toBe('text')
    expect(el.closest('form')).toBeNull()
    expect(el.getAttribute('aria-label')).toBe('Type into the terminal')
  })

  it('is one pixel and see-through, never display:none (a phone raises no keyboard for that)', () => {
    raise()
    expect(input().className).toContain('opacity-0')
    expect(input().className).toContain('size-px')
    expect(input().className).not.toContain('hidden')
  })
})

describe('Ctrl', () => {
  it('a tap arms it (aria-pressed, a note), the next typed letter is Ctrl+it, and Ctrl lets go', () => {
    raise()
    click('key-ctrl')
    expect(pressed('key-ctrl')).toBe('true')
    expect(screen.getByRole('status').textContent).toBe('ctrl: next key')
    before('insertText', 'c')
    expect(sent).toEqual(['\x03'])
    expect(pressed('key-ctrl')).toBe('false')
    before('insertText', 'c') // let go: just text now
    expect(sent).toEqual(['\x03', 'c'])
  })

  it('on the strip, an arrow is the Ctrl form, and Ctrl lets go', () => {
    raise()
    click('key-ctrl')
    click('key-left')
    expect(sent).toEqual(['\x1b[1;5D'])
    expect(pressed('key-ctrl')).toBe('false')
    click('key-left')
    expect(sent).toEqual(['\x1b[1;5D', '\x1b[D'])
  })

  it('a character with no control byte sends nothing and still lets go', () => {
    raise()
    click('key-ctrl')
    before('insertText', '5')
    expect(sent).toEqual([])
    expect(pressed('key-ctrl')).toBe('false')
  })

  it('a tap on a lit Ctrl (after the double-tap time) lets go with nothing sent', () => {
    vi.useFakeTimers()
    raise()
    click('key-ctrl')
    vi.setSystemTime(Date.now() + 351)
    click('key-ctrl')
    expect(pressed('key-ctrl')).toBe('false')
    before('insertText', 'c')
    expect(sent).toEqual(['c'])
  })

  it('a double tap (two taps within 350 ms) locks it: aria-pressed stays true, every key is Ctrl until a tap lets go', () => {
    vi.useFakeTimers()
    raise()
    click('key-ctrl')
    vi.setSystemTime(Date.now() + 200)
    click('key-ctrl')
    expect(pressed('key-ctrl')).toBe('true')
    expect(screen.getByTestId('key-ctrl').className).toContain('underline') // the lock is shown
    expect(screen.getByRole('status').textContent).toBe('ctrl locked: tap ctrl to let go')
    before('insertText', 'c')
    before('insertText', 'd')
    click('key-up')
    expect(sent).toEqual(['\x03', '\x04', '\x1b[1;5A'])
    expect(pressed('key-ctrl')).toBe('true')
    vi.setSystemTime(Date.now() + 5000)
    click('key-ctrl') // tapped again: unlocked
    expect(pressed('key-ctrl')).toBe('false')
    before('insertText', 'c')
    expect(sent.at(-1)).toBe('c')
  })

  // Gboard composes even one letter and ends the composition only at the next space
  const compose = (data: string) =>
    act(() => {
      input().dispatchEvent(new CompositionEvent('compositionupdate', { data, bubbles: true }))
    })
  const startComposition = () =>
    act(() => void input().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
  const endComposition = (data: string) =>
    act(() => void input().dispatchEvent(new CompositionEvent('compositionend', { data, bubbles: true })))

  it('Ctrl armed, then a composed letter: the FIRST update is ^C, Ctrl lets go, and the compositionend that follows sends nothing', () => {
    raise()
    click('key-ctrl')
    startComposition()
    input().value = `${SENTINEL}c`
    compose('c')
    expect(sent).toEqual(['\x03'])
    expect(pressed('key-ctrl')).toBe('false')
    expect(input().value).toBe(SENTINEL) // reset, which ends the composition
    compose('c ') // the keyboard goes on with the word
    endComposition('c ') // and ends it at the space: no space after ^C
    expect(sent).toEqual(['\x03'])
    expect(input().value).toBe(SENTINEL)
    // the next composition is an ordinary one again
    startComposition()
    compose('l')
    endComposition('ls ')
    expect(sent).toEqual(['\x03', 'ls '])
  })

  it('Ctrl locked: every composed letter is a Ctrl byte, once each, and Ctrl stays', () => {
    vi.useFakeTimers()
    raise()
    click('key-ctrl')
    vi.setSystemTime(Date.now() + 100)
    click('key-ctrl')
    for (const ch of ['c', 'd']) {
      startComposition()
      compose(ch)
      endComposition(`${ch} `)
    }
    expect(sent).toEqual(['\x03', '\x04'])
    expect(pressed('key-ctrl')).toBe('true')
  })

  it('a composition with Ctrl off is not touched until it ends', () => {
    raise()
    startComposition()
    compose('l')
    compose('ls')
    expect(sent).toEqual([])
    endComposition('ls')
    expect(sent).toEqual(['ls'])
  })

  it('a once-armed Ctrl lets go after a strip or panel key too', () => {
    raise()
    click('key-ctrl')
    click('key-esc')
    expect(pressed('key-ctrl')).toBe('false')
  })
})

describe('the more keys panel', () => {
  it('the ⋯ key opens a panel above the strip with the keyboard still up; ⋯ again closes it', () => {
    raise()
    const more = screen.getByTestId('key-more')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    click('key-more')
    const panel = screen.getByTestId('key-panel')
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(input())
    // above the strip in the page
    expect(
      panel.compareDocumentPosition(screen.getByTestId('key-strip')) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    click('key-more')
    expect(screen.queryByTestId('key-panel')).toBeNull()
  })

  it('every key sends its bytes once and leaves the panel open', () => {
    raise()
    click('key-more')
    const want: Array<[string, string]> = [
      ['key-ctrl-d', '\x04'],
      ['key-ctrl-z', '\x1a'],
      ['key-ctrl-l', '\x0c'],
      ['key-ctrl-r', '\x12'],
      ['key-pipe', '|'],
      ['key-tilde', '~'],
      ['key-slash', '/'],
      ['key-dash', '-'],
      ['key-home', '\x1b[H'],
      ['key-end', '\x1b[F'],
      ['key-pgup', '\x1b[5~'],
      ['key-pgdn', '\x1b[6~'],
    ]
    for (const [id, bytes] of want) {
      sent = []
      click(id)
      expect(sent, id).toEqual([bytes])
      expect(screen.getByTestId('key-panel'), id).toBeTruthy()
    }
  })

  it('Paste reads the clipboard and sends it stripped', async () => {
    vi.stubGlobal('navigator', { clipboard: { readText: async () => 'git status\x1b[0m\n' } })
    raise()
    click('key-more')
    await act(async () => click('key-paste'))
    expect(sent).toEqual(['git status[0m '])
    expect(document.activeElement).toBe(input())
  })

  it('Paste over 4 KiB is refused with the screen told', async () => {
    vi.stubGlobal('navigator', { clipboard: { readText: async () => 'a'.repeat(5000) } })
    raise()
    click('key-more')
    await act(async () => click('key-paste'))
    expect(sent).toEqual([])
    expect(tooLong).toHaveBeenCalledTimes(1)
  })

  it('Paste refused by the phone says so in words; so does a phone with no clipboard; an empty clipboard says that', async () => {
    vi.stubGlobal('navigator', {
      clipboard: {
        readText: async () => {
          throw new Error('denied')
        },
      },
    })
    raise()
    click('key-more')
    await act(async () => click('key-paste'))
    expect(screen.getByRole('status').textContent).toBe("Paste isn't allowed here. Use the keyboard's own paste.")
    vi.stubGlobal('navigator', {})
    await act(async () => click('key-paste'))
    expect(screen.getByRole('status').textContent).toBe("Paste isn't allowed here. Use the keyboard's own paste.")
    vi.stubGlobal('navigator', { clipboard: { readText: async () => '' } })
    await act(async () => click('key-paste'))
    expect(screen.getByRole('status').textContent).toBe('Nothing to paste.')
    expect(sent).toEqual([])
  })

  it('Hide typing is a switch, off to start; on it makes the input a password input with no suggestions, off puts it back', () => {
    raise()
    click('key-more')
    const sw = screen.getByRole('switch', { name: 'Hide typing' })
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(input().type).toBe('text')
    click('key-hide')
    expect(sw.getAttribute('aria-checked')).toBe('true')
    expect(input().type).toBe('password')
    expect(input().getAttribute('autocomplete')).toBe('new-password')
    expect(input().getAttribute('autocorrect')).toBe('off')
    expect(input().closest('form')).toBeNull()
    expect(document.activeElement).toBe(input()) // changing the type does not drop the keyboard
    before('insertText', 'x') // and typing still goes
    expect(sent).toEqual(['x'])
    click('key-hide')
    expect(input().type).toBe('text')
    expect(input().getAttribute('autocomplete')).toBe('off')
  })
})

describe('nothing is kept', () => {
  it('what was typed is nowhere in the page: not the field, an attribute, the text, or storage', () => {
    const set = vi.spyOn(Storage.prototype, 'setItem')
    raise()
    click('key-more')
    click('key-hide')
    type('canary-5d2c')
    fireEvent.paste(input(), { clipboardData: { getData: () => 'canary-77aa' } })
    expect(input().value).toBe(SENTINEL)
    expect(input().getAttribute('value')).toBe(SENTINEL) // the one sentinel, never what was typed
    expect(document.body.innerHTML).not.toContain('canary')
    expect(set).not.toHaveBeenCalled()
    set.mockRestore()
  })
})
