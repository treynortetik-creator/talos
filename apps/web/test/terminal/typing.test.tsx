import { TERM_INPUT_SEND_MAX_BYTES } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type InputState, TermInput } from '../../src/features/terminal/remote/input.ts'
import {
  acceptTerminalData,
  pasteBytes,
  SENTINEL,
  stripControls,
  type Typed,
  typedBytes,
} from '../../src/features/terminal/remote/keys.ts'
import { PhoneTyping } from '../../src/features/terminal/remote/PhoneTyping.tsx'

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
      send={(b) => {
        sent.push(bytesOf(b))
        return true
      }}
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
  })
})

// The bytes the typing screen sends (src/features/terminal/remote/keys.ts): the keys bar, sticky Ctrl, what a paste keeps, the 4 KiB
// refusal, and which of what xterm emits is the owner typing and which is the terminal answering the agent (never sent).
describe('term keys', () => {
  // jsdom's Uint8Array is not node's: bytes are compared as plain arrays
  const n = (r: Typed) => (r.ok ? { ok: true, bytes: [...r.bytes] } : r)

  describe('the phone keyboard as bytes (typedBytes)', () => {
    it('a replacement (insertReplacementText) sends nothing: the word it replaces is in the pane, so `hel` + `hello` would be `helhello`', () => {
      expect(typedBytes({ inputType: 'insertReplacementText', data: 'hello' })).toEqual({ ok: false, why: 'ignored' })
    })
  })

  describe('paste (pasteBytes)', () => {
    it('more than 4 KiB is refused; exactly 4 KiB is not; bytes count, not characters', () => {
      expect(pasteBytes('a'.repeat(TERM_INPUT_SEND_MAX_BYTES)).ok).toBe(true)
      expect(n(pasteBytes('a'.repeat(TERM_INPUT_SEND_MAX_BYTES + 1)))).toEqual({ ok: false, why: 'too_long' })
      expect(n(pasteBytes('é'.repeat(2049)))).toEqual({ ok: false, why: 'too_long' })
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
    it('accepts a real key but drops terminal replies with the same bytes', () => {
      const data = '\x1b[12;40R'
      expect(acceptTerminalData(data, { byKey: true, pasting: false })).toBe(true)
      expect(acceptTerminalData(data, { byKey: false, pasting: false })).toBe(false)
    })
  })
})

// The phone's typing (remote/PhoneTyping.tsx): the hidden input the phone's own keyboard types into, the key strip above the
// keyboard, the more-keys panel, sticky and locked Ctrl, Hide typing, paste, and that nothing typed is kept.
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

  describe('the hidden input', () => {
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

    it('control bytes in typed text never reach the pane', () => {
      raise()
      before('insertText', 'a\x1b[31m\x03')
      before('insertText', '\x1b')
      expect(sent).toEqual(['a[31m'])
    })
  })

  describe('Ctrl', () => {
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
