// The bytes the typing screen sends (src/features/terminal/remote/keys.ts): the keys bar, sticky Ctrl, what a paste keeps, the 4 KiB
// refusal, and which of what xterm emits is the owner typing and which is the terminal answering the agent (never sent).
import { TERM_INPUT_SEND_MAX_BYTES } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import {
  acceptTerminalData,
  arrowBytes,
  ctrlByte,
  encodeLine,
  KEY_BYTES,
  stripControls,
} from '../../src/features/terminal/remote/keys.ts'

const s = (b: Uint8Array) => [...b]
const e = (t: string) => [...new TextEncoder().encode(t)]

describe('the keys bar', () => {
  it('Esc, Tab, ^C and Enter', () => {
    expect(s(KEY_BYTES.esc)).toEqual([0x1b])
    expect(s(KEY_BYTES.tab)).toEqual([0x09])
    expect(s(KEY_BYTES.ctrlC)).toEqual([0x03])
    expect(s(KEY_BYTES.enter)).toEqual([0x0d])
  })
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
  it('an arrow with Ctrl armed is the modified CSI form, in either mode', () => {
    expect(String.fromCharCode(...arrowBytes('left', false, true))).toBe('\x1b[1;5D')
    expect(String.fromCharCode(...arrowBytes('left', true, true))).toBe('\x1b[1;5D')
  })
})

describe('sticky Ctrl', () => {
  it('a letter, either case, is its control byte', () => {
    expect(s(ctrlByte('a') as Uint8Array)).toEqual([0x01])
    expect(s(ctrlByte('Z') as Uint8Array)).toEqual([0x1a])
    expect(s(ctrlByte('c') as Uint8Array)).toEqual([0x03])
    expect(s(ctrlByte('d') as Uint8Array)).toEqual([0x04])
  })
  it('the punctuation that has one', () => {
    expect(s(ctrlByte('[') as Uint8Array)).toEqual([0x1b])
    expect(s(ctrlByte('\\') as Uint8Array)).toEqual([0x1c])
    expect(s(ctrlByte(']') as Uint8Array)).toEqual([0x1d])
    expect(s(ctrlByte('^') as Uint8Array)).toEqual([0x1e])
    expect(s(ctrlByte('_') as Uint8Array)).toEqual([0x1f])
    expect(s(ctrlByte(' ') as Uint8Array)).toEqual([0x00])
    expect(s(ctrlByte('?') as Uint8Array)).toEqual([0x7f])
  })
  it('anything else has none: null, so nothing is sent', () => {
    expect(ctrlByte('1')).toBeNull()
    expect(ctrlByte('é')).toBeNull()
    expect(ctrlByte('ab')).toBeNull()
    expect(ctrlByte('')).toBeNull()
  })
})

describe('paste and the text line', () => {
  it('control bytes are stripped, line breaks become a space, and tabs go too', () => {
    expect(stripControls('a\x1b[31mb\x03c\x00d\x7fe\x9bf')).toBe('a[31mbcdef')
    expect(stripControls('one\r\ntwo\nthree\rfour')).toBe('one two three four')
    expect(stripControls('x\ty')).toBe('xy')
  })
  it('text and emoji pass whole', () => {
    expect(stripControls('café € 日本 🙂')).toBe('café € 日本 🙂')
  })
  it('a line is UTF-8, with Enter appended only when asked', () => {
    expect(encodeLine('land it now', true)).toEqual({ ok: true, bytes: Uint8Array.from([...e('land it now'), 0x0d]) })
    expect(encodeLine('€', false)).toEqual({ ok: true, bytes: Uint8Array.from(e('€')) })
  })
  it('a line is stripped before it is encoded: a pasted escape never reaches the pane', () => {
    const r = encodeLine('rm\x1b[2J', false)
    expect(r.ok && String.fromCharCode(...r.bytes)).toBe('rm[2J')
  })
  it('an empty line sends nothing unless Enter is on', () => {
    expect(encodeLine('', false)).toEqual({ ok: false, why: 'empty' })
    expect(encodeLine('', true)).toEqual({ ok: true, bytes: Uint8Array.from([0x0d]) })
  })
  it('more than 4 KiB is refused; exactly 4 KiB is not', () => {
    expect(encodeLine('a'.repeat(TERM_INPUT_SEND_MAX_BYTES), false).ok).toBe(true)
    expect(encodeLine('a'.repeat(TERM_INPUT_SEND_MAX_BYTES + 1), false)).toEqual({ ok: false, why: 'too_long' })
    // bytes, not characters: 2,049 two-byte characters are over
    expect(encodeLine('é'.repeat(2049), false)).toEqual({ ok: false, why: 'too_long' })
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
