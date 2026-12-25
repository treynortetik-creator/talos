import { TERM_INPUT_SEND_MAX_BYTES } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type InputState, TermInput } from '../../src/features/terminal/remote/input.ts'
import {
  acceptTerminalData,
  arrowBytes,
  ctrlByte,
  ctrlTyped,
  MORE_BYTES,
  pasteBytes,
  SENTINEL,
  stripControls,
  type Typed,
  typedBytes,
} from '../../src/features/terminal/remote/keys.ts'
import { PhoneTyping } from '../../src/features/terminal/remote/PhoneTyping.tsx'
import { usePhoneScreen } from '../../src/features/terminal/remote/usePhoneScreen.ts'
import { cursorScrollTop, useFreeArea } from '../../src/features/terminal/remote/viewport.ts'

const bytesOf = (b: Uint8Array) => new TextDecoder().decode(b)

let sent: string[] = []

let tooLong = vi.fn()

let appMode = false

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

// Typing on the page, at most once (src/features/terminal/remote/input.ts): n counts 1, 2, 3..., one frame is in flight, an ack lets the
// next go, and anything not acked is Not sent and DROPPED, never sent again. Fake timers only.
describe('term input', () => {
  const e = (t: string) => new TextEncoder().encode(t)
  function make(over: { reject?: boolean } = {}) {
    vi.useFakeTimers()
    const sent: Array<{ n: number; text: string }> = []
    const refusals: Array<(code?: string) => void> = []
    const dones: number[] = []
    const states: InputState[] = []
    let stalled = 0
    let broken = 0
    const input = new TermInput({
      send: async (n, bytes, hooks) => {
        if (over.reject) throw new Error('offline')
        sent.push({ n, text: new TextDecoder().decode(bytes) })
        refusals.push((code = 'bad_frame') => hooks.refused(code, n))
        return { done: () => void dones.push(n) }
      },
      onState: (s) => void states.push(s),
      onStalled: () => void stalled++,
      onBroken: () => void broken++,
      setTimer: (f, ms) => setTimeout(f, ms),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    })
    return {
      input,
      sent,
      refusals,
      dones,
      states,
      stalled: () => stalled,
      broken: () => broken,
      last: () => states[states.length - 1] as InputState,
    }
  }

  describe('one frame at a time, n from 1', () => {
    it('a long line is split at 1 KiB into consecutive n, one per ack', async () => {
      const t = make()
      t.input.type(e('x'.repeat(2500)))
      await vi.advanceTimersByTimeAsync(0)
      for (let n = 1; n <= 3; n++) {
        expect(t.sent.at(-1)?.n).toBe(n)
        t.input.ack(n)
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(t.sent.map((s) => s.text.length)).toEqual([1024, 1024, 452])
      vi.useRealTimers()
    })
  })

  describe('never re-sent, and never claimed unsent when it may have landed', () => {
    it('an ack below the frame in flight (a Mac out of step) ends the view; the frame may have reached the pane; the waiting keys are Not sent; no n is reused', async () => {
      const t = make()
      t.input.type(e('one'))
      await vi.advanceTimersByTimeAsync(0)
      t.input.ack(1)
      t.input.type(e('two'))
      t.input.type(e('three'))
      await vi.advanceTimersByTimeAsync(0)
      expect(t.sent.map((s) => s.n)).toEqual([1, 2])
      t.input.ack(1) // below the frame in flight (2)
      expect(t.broken()).toBe(1)
      expect(t.last()).toEqual({ waiting: 0, notSent: 5, maybe: 3, rateLimited: false })
      expect(t.input.type(e('again'))).toBe(false)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(t.sent.map((s) => s.n)).toEqual([1, 2]) // nothing more, on any timer
      vi.useRealTimers()
    })

    it('a send that never left the page (offline) is Not sent, not "may have reached": its n is free again', async () => {
      const t = make({ reject: true })
      t.input.type(e('hello'))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(t.last()).toEqual({ waiting: 0, notSent: 5, maybe: 0, rateLimited: false })
      expect(t.broken()).toBe(0)
      vi.useRealTimers()
    })

    it('stop (a disconnect, Close): the frame in flight MAY have reached the pane; what waited is Not sent', async () => {
      const t = make()
      t.input.type(e('abc'))
      t.input.type(e('def'))
      await vi.advanceTimersByTimeAsync(0)
      t.input.stop()
      expect(t.last()).toEqual({ waiting: 0, notSent: 3, maybe: 3, rateLimited: false })
      expect(t.input.type(e('more'))).toBe(false)
      t.input.ack(1) // a late ack after the stop changes nothing
      await vi.advanceTimersByTimeAsync(60_000)
      expect(t.sent).toEqual([{ n: 1, text: 'abc' }])
      vi.useRealTimers()
    })
  })

  describe('a refusal is about ONE frame, and a rate limit is not the end of the view', () => {
    it('an ack calls done() for its frame (the pending entry is forgotten), and not for a refused one', async () => {
      const t = make()
      t.input.type(e('a'))
      await vi.advanceTimersByTimeAsync(0)
      t.input.ack(1)
      expect(t.dones).toEqual([1])
      vi.useRealTimers()
    })

    it('rate_limited: the relay never forwarded it, so it is Not sent (certainly), the view goes on, its n is free and the next ack clears the notice', async () => {
      const t = make()
      t.input.type(e('abc'))
      t.input.type(e('de'))
      await vi.advanceTimersByTimeAsync(0)
      t.refusals[0]?.('rate_limited')
      expect(t.broken()).toBe(0)
      expect(t.last()).toEqual({ waiting: 0, notSent: 5, maybe: 0, rateLimited: true })
      t.input.type(e('x'))
      await vi.advanceTimersByTimeAsync(0)
      expect(t.sent.at(-1)).toEqual({ n: 1, text: 'x' }) // the same n again: nothing was sent under it
      t.input.ack(1)
      expect(t.last()).toEqual({ waiting: 0, notSent: 0, maybe: 0, rateLimited: false })
      vi.useRealTimers()
    })

    it('an ack above the frame in flight is ignored: it is counted, the view goes on', async () => {
      const t = make()
      t.input.type(e('a'))
      await vi.advanceTimersByTimeAsync(0)
      t.input.ack(7)
      expect(t.broken()).toBe(0)
      expect(t.input.ignoredAcks).toBe(1)
      expect(t.last().waiting).toBe(1) // still in flight
      t.input.ack(1)
      expect(t.last().waiting).toBe(0)
      vi.useRealTimers()
    })
  })
})

// The bytes the typing screen sends (src/features/terminal/remote/keys.ts): the keys bar, sticky Ctrl, what a paste keeps, the 4 KiB
// refusal, and which of what xterm emits is the owner typing and which is the terminal answering the agent (never sent).
describe('term keys', () => {
  const s = (b: Uint8Array) => [...b]
  const e = (t: string) => [...new TextEncoder().encode(t)]

  describe('the key strip', () => {
    it('arrows are CSI A to D, and SS3 when the terminal is in application cursor mode', () => {
      expect(['up', 'down', 'right', 'left'].map((d) => String.fromCharCode(...arrowBytes(d as 'up', false)))).toEqual([
        '\x1b[A',
        '\x1b[B',
        '\x1b[C',
        '\x1b[D',
      ])
      expect(['up', 'down', 'right', 'left'].map((d) => String.fromCharCode(...arrowBytes(d as 'up', true)))).toEqual([
        '\x1bOA',
        '\x1bOB',
        '\x1bOC',
        '\x1bOD',
      ])
    })
  })

  describe('sticky Ctrl', () => {
    it('a letter, either case, is its control byte', () => {
      expect(s(ctrlByte('a') as Uint8Array)).toEqual([0x01])
      expect(s(ctrlByte('Z') as Uint8Array)).toEqual([0x1a])
      expect(s(ctrlByte('c') as Uint8Array)).toEqual([0x03])
      expect(s(ctrlByte('d') as Uint8Array)).toEqual([0x04])
      expect(s(ctrlByte('[') as Uint8Array)).toEqual([0x1b])
      expect([s(MORE_BYTES.ctrlD), s(MORE_BYTES.ctrlZ)]).toEqual([[0x04], [0x1a]])
    })
  })

  // jsdom's Uint8Array is not node's: bytes are compared as plain arrays
  const n = (r: Typed) => (r.ok ? { ok: true, bytes: [...r.bytes] } : r)
  const text = (t: string) => ({ ok: true, bytes: e(t) })
  const one = (b: number) => ({ ok: true, bytes: [b] })

  describe('the phone keyboard as bytes (typedBytes)', () => {
    it('text is UTF-8, as typed', () => {
      expect(n(typedBytes({ inputType: 'insertText', data: 'l' }))).toEqual(text('l'))
      expect(n(typedBytes({ inputType: 'insertText', data: '€' }))).toEqual(text('€'))
      expect(n(typedBytes({ inputType: 'insertText', data: '🙂' }))).toEqual(text('🙂'))
    })
    it('a replacement (insertReplacementText) sends nothing: the word it replaces is in the pane, so `hel` + `hello` would be `helhello`', () => {
      expect(typedBytes({ inputType: 'insertReplacementText', data: 'hello' })).toEqual({ ok: false, why: 'ignored' })
    })
    it('anything else the keyboard reports sends nothing', () => {
      for (const inputType of ['formatBold', 'historyUndo', 'insertFromPaste', 'insertFromDrop', 'deleteByCut'])
        expect(typedBytes({ inputType, data: 'x' }), inputType).toEqual({ ok: false, why: 'ignored' })
      expect(n(typedBytes({ inputType: 'insertText', data: null }))).toEqual({ ok: false, why: 'ignored' })
    })
  })

  describe('paste (pasteBytes)', () => {
    it('more than 4 KiB is refused; exactly 4 KiB is not; bytes count, not characters', () => {
      expect(pasteBytes('a'.repeat(TERM_INPUT_SEND_MAX_BYTES)).ok).toBe(true)
      expect(n(pasteBytes('a'.repeat(TERM_INPUT_SEND_MAX_BYTES + 1)))).toEqual({ ok: false, why: 'too_long' })
      expect(n(pasteBytes('é'.repeat(2049)))).toEqual({ ok: false, why: 'too_long' })
    })
    it('nothing left after stripping sends nothing', () => {
      expect(n(pasteBytes('\x1b\x03'))).toEqual({ ok: false, why: 'ignored' })
      expect(n(pasteBytes(''))).toEqual({ ok: false, why: 'ignored' })
    })
  })

  describe('Ctrl armed on the phone keyboard (ctrlTyped)', () => {
    const t = (inputType: string, data: string | null) => {
      const ev = { inputType, data }
      return ctrlTyped(ev, typedBytes(ev))
    }
    it('Return, Backspace and longer text go as they were', () => {
      expect(n(t('insertLineBreak', null))).toEqual(one(0x0d))
      expect(n(t('deleteContentBackward', null))).toEqual(one(0x7f))
      expect(n(t('insertText', 'ls'))).toEqual(text('ls'))
    })
  })

  describe('control bytes in pasted text', () => {
    it('control bytes are stripped, line breaks become a space, and tabs go too', () => {
      expect(stripControls('a\x1b[31mb\x03c\x00d\x7fe\x9bf')).toBe('a[31mbcdef')
      expect(stripControls('one\r\ntwo\nthree\rfour')).toBe('one two three four')
      expect(stripControls('x\ty')).toBe('xy')
    })
  })

  describe('what xterm emits: the owner typing, or the terminal answering the agent', () => {
    // none of these is a key, a paste of ours or plain text: they are dropped, whatever shape they have
    it.each([
      ['primary device attributes', '\x1b[?1;2c'],
      ['secondary device attributes', '\x1b[>0;276;0c'],
      ['device status ok', '\x1b[0n'],
      ['cursor position', '\x1b[12;40R'],
      ['private cursor position', '\x1b[?12;40R'],
      ['mode report', '\x1b[?2004;1$y'],
      ['colour answer', '\x1b]11;rgb:0a0a/0e0e/1010\x1b\\'],
      ['a version answer', '\x1bP>|xterm.js(5.5.0)\x1b\\'],
      ['a status string answer', '\x1bP1$r0m\x1b\\'],
      ['focus in', '\x1b[I'],
      ['mouse report', '\x1b[<0;10;5M'],
      ['two answers in one chunk', '\x1b[?1;2c\x1b[0n'],
      ['an answer nobody has heard of', '\x1b[99;99;99q'],
      ['any control byte at all', '\x03'],
    ])('%s that no key made is dropped', (_n, data) => {
      expect(acceptTerminalData(data, { byKey: false, pasting: false })).toBe(false)
    })

    it('plain text with no control byte (an IME word, a dictated phrase) is sent', () => {
      for (const t of ['a', 'hello world', '日本語', 'café €'])
        expect(acceptTerminalData(t, { byKey: false, pasting: false })).toBe(true)
    })

    it("a key is the owner's whatever it looks like, Shift+F3 (which is the shape of a cursor report) included", () => {
      for (const k of [
        '\r',
        '\t',
        '\x7f',
        '\x03',
        '\x1b',
        '\x1b[A',
        '\x1bOB',
        '\x1bb',
        '\x1b[3~',
        '\x1b[1;5C',
        '\x1b[Z',
        '\x1bOP',
        '\x1b[1;2R',
      ])
        expect(acceptTerminalData(k, { byKey: true, pasting: false }), JSON.stringify(k)).toBe(true)
    })

    it("our own paste is the owner's, bracketed or not", () => {
      expect(acceptTerminalData('\x1b[200~pasted text\x1b[201~', { byKey: false, pasting: true })).toBe(true)
    })
  })
})

// The phone's typing (remote/PhoneTyping.tsx): the hidden input the phone's own keyboard types into, the key strip above the
// keyboard, the more-keys panel, sticky and locked Ctrl, Hide typing, paste, and that nothing typed is kept. The real thing in a
// browser, with the real xterm, is test/terminal/phone-tap-to-type.spec.ts.
describe('phone typing', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  beforeEach(() => {
    sent = []
    tooLong = vi.fn()
    appMode = false
  })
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
    it('the Type button raises the keyboard: it focuses the input, the strip comes and the button goes', () => {
      render(<Harness />)
      click('term-type-button')
      expect(document.activeElement).toBe(input())
      expect(screen.getByTestId('key-strip')).toBeTruthy()
      expect(screen.queryByTestId('term-type-button')).toBeNull()
    })
  })

  describe('the key strip', () => {
    it('Esc, Tab and ^C send their bytes', () => {
      raise()
      for (const id of ['key-esc', 'key-tab', 'key-ctrl-c']) click(id)
      expect(sent).toEqual(['\x1b', '\t', '\x03'])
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

    it('a double tap (two taps within 350 ms) locks it: aria-pressed stays true, every key is Ctrl until a tap lets go', () => {
      vi.useFakeTimers()
      raise()
      click('key-ctrl')
      vi.setSystemTime(Date.now() + 200)
      click('key-ctrl')
      expect(pressed('key-ctrl')).toBe('true')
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
  })

  describe('the more keys panel', () => {
    it('Paste reads the clipboard and sends it stripped', async () => {
      vi.stubGlobal('navigator', { clipboard: { readText: async () => 'git status\x1b[0m\n' } })
      raise()
      click('key-more')
      await act(async () => click('key-paste'))
      expect(sent).toEqual(['git status[0m '])
      expect(document.activeElement).toBe(input())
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
})

// What a phone in a type or shell view needs of its screen (remote/usePhoneScreen.ts): the tab bar steps aside while the view is open
// and comes back when it ends (Close and Watch only both end it; so does leaving the screen), the screen follows the keyboard, and a
// tap on the terminal raises the keyboard. The page with the real tab bar is test/terminal/phone-tap-to-type.spec.ts.
describe('phone screen', () => {
  afterEach(() => {
    cleanup()
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })
  beforeEach(() => {
    delete document.documentElement.dataset.termFull
  })

  function parts() {
    const box = document.createElement('section')
    const input = document.createElement('input')
    document.body.append(box, input)
    return {
      box,
      input,
      boxRef: { current: box },
      phoneInput: { current: input },
      mounted: { current: null },
    }
  }
  const full = () => document.documentElement.dataset.termFull

  describe('usePhoneScreen', () => {
    it('sets data-term-full while a phone type or shell view is open, and removes it when the view ends (Close, Watch only)', () => {
      const p = parts()
      const { rerender } = renderHook(({ phoneType }) => usePhoneScreen({ ...p, phoneType, keyboard: false }), {
        initialProps: { phoneType: false },
      })
      expect(full()).toBeUndefined() // the cards, or a read-only view, or a computer: the tab bar stays
      rerender({ phoneType: true }) // a type or shell view opened
      expect(full()).toBe('open')
      rerender({ phoneType: false }) // Close, or Watch only (the view tier)
      expect(full()).toBeUndefined()
    })

    it('a tap on the terminal (mouseup, or click) raises the keyboard; its mousedown is stopped so xterm cannot take the focus', () => {
      const p = parts()
      renderHook(() => usePhoneScreen({ ...p, phoneType: true, keyboard: false }))
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      const reached = vi.fn()
      const child = document.createElement('div')
      child.addEventListener('mousedown', reached)
      p.box.append(child)
      act(() => void child.dispatchEvent(down))
      expect(down.defaultPrevented).toBe(true)
      expect(reached).not.toHaveBeenCalled()
      expect(document.activeElement).not.toBe(p.input)
      act(() => void child.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
      expect(document.activeElement).toBe(p.input)
      p.input.blur()
      act(() => void child.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      expect(document.activeElement).toBe(p.input)
    })

    it('scrolls to the cursor when the keyboard comes up, using the terminal when it is mounted', () => {
      const p = parts()
      const reveal = vi.fn()
      const mounted = { current: { revealCursor: reveal } as never }
      const { rerender } = renderHook(({ keyboard }) => usePhoneScreen({ ...p, mounted, phoneType: true, keyboard }), {
        initialProps: { keyboard: false },
      })
      expect(reveal).not.toHaveBeenCalled()
      rerender({ keyboard: true })
      expect(reveal).toHaveBeenCalledWith(p.box)
    })
  })
})

// The part of the page the phone's keyboard leaves free (remote/viewport.ts): the screen sits on the keyboard by following it.
describe('free area', () => {
  afterEach(() => vi.unstubAllGlobals())

  /** A visual viewport the test moves, and the page's window height (innerHeight stays whole while the keyboard is up, on iOS). */
  function fakeViewport(init: { height: number; offsetTop?: number }, innerHeight = 800) {
    const target = new EventTarget()
    const vv = Object.assign(target, { height: init.height, offsetTop: init.offsetTop ?? 0 })
    vi.stubGlobal('innerHeight', innerHeight)
    vi.stubGlobal('visualViewport', vv)
    return {
      vv,
      move(height: number, offsetTop = 0, type: 'resize' | 'scroll' = 'resize') {
        vv.height = height
        vv.offsetTop = offsetTop
        act(() => void target.dispatchEvent(new Event(type)))
      },
    }
  }

  describe('useFreeArea', () => {
    it('is the visual viewport once the keyboard takes room, and follows it as it moves', () => {
      const f = fakeViewport({ height: 800 })
      const { result } = renderHook(() => useFreeArea(true))
      expect(result.current).toBeNull() // the page is whole: its own layout is right
      f.move(509)
      expect(result.current).toEqual({ height: 509, top: 0 })
      f.move(470, 0)
      expect(result.current).toEqual({ height: 470, top: 0 })
    })

    it('goes back to null when the keyboard goes away, and stops listening when it is not wanted', () => {
      const f = fakeViewport({ height: 509 })
      const { result, rerender } = renderHook(({ on }) => useFreeArea(on), { initialProps: { on: true } })
      expect(result.current).toEqual({ height: 509, top: 0 })
      f.move(800)
      expect(result.current).toBeNull()
      f.move(509)
      expect(result.current).toEqual({ height: 509, top: 0 })
      rerender({ on: false })
      expect(result.current).toBeNull()
      f.move(400)
      expect(result.current).toBeNull()
    })
  })

  describe('cursorScrollTop', () => {
    const g = { rowsTop: 8, rowsHeight: 480, rows: 24, cursorY: 11, boxHeight: 200 } // 20 px rows
    it('puts the cursor row at the bottom of the box, with a little air under it', () => {
      // the cursor row ends at 8 + 12 * 20 = 248; the box shows 200 px, plus 8 of air
      expect(cursorScrollTop(g)).toBe(56)
    })
  })
})
