// The bytes the typing screen sends (src/features/terminal/remote/keys.ts): the keys bar, sticky Ctrl, what a paste keeps, the 4 KiB
// refusal, and which of what xterm emits is the owner typing and which is the terminal answering the agent (never sent).
import { TERM_INPUT_SEND_MAX_BYTES } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import {
  acceptTerminalData,
  arrowBytes,
  ctrlAfterTap,
  ctrlByte,
  ctrlTyped,
  KEY_BYTES,
  MORE_BYTES,
  pasteBytes,
  SENTINEL,
  stripControls,
  type Typed,
  typedBytes,
} from '../../src/features/terminal/remote/keys.ts'

const s = (b: Uint8Array) => [...b]
const e = (t: string) => [...new TextEncoder().encode(t)]

describe('the key strip', () => {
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
  it('a finished composition is its text; one still being composed sends nothing', () => {
    expect(n(typedBytes({ inputType: 'compositionend', data: '日本語' }))).toEqual(text('日本語'))
    expect(n(typedBytes({ inputType: 'insertCompositionText', data: 'に' }))).toEqual({ ok: false, why: 'ignored' })
  })
  it('Backspace is DEL', () => {
    expect(n(typedBytes({ inputType: 'deleteContentBackward', data: null }))).toEqual(one(0x7f))
  })
  it('a line break or a paragraph (Return) is CR', () => {
    expect(n(typedBytes({ inputType: 'insertLineBreak', data: null }))).toEqual(one(0x0d))
    expect(n(typedBytes({ inputType: 'insertParagraph', data: null }))).toEqual(one(0x0d))
  })
  it('control bytes in typed text are stripped, so no key can carry an escape sequence', () => {
    expect(n(typedBytes({ inputType: 'insertText', data: 'a\x1b[31m\x03b' }))).toEqual(text('a[31mb'))
    expect(n(typedBytes({ inputType: 'insertText', data: '\x1b' }))).toEqual({ ok: false, why: 'ignored' })
    expect(n(typedBytes({ inputType: 'insertText', data: 'x\ny' }))).toEqual(text('x y'))
  })
  it('anything else the keyboard reports sends nothing', () => {
    for (const inputType of ['formatBold', 'historyUndo', 'insertFromPaste', 'insertFromDrop', 'deleteByCut'])
      expect(typedBytes({ inputType, data: 'x' }), inputType).toEqual({ ok: false, why: 'ignored' })
    expect(n(typedBytes({ inputType: 'insertText', data: null }))).toEqual({ ok: false, why: 'ignored' })
  })
  it('the sentinel is one invisible character the field always holds', () => {
    expect(SENTINEL).toBe('​')
  })
})

describe('paste (pasteBytes)', () => {
  it('control bytes are stripped and line breaks become a space', () => {
    expect(n(pasteBytes('echo hi\x1b[31m\x03\nnext'))).toEqual(text('echo hi[31m next'))
  })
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
  it('one typed letter is its control byte', () => {
    expect(n(t('insertText', 'c'))).toEqual(one(0x03))
    expect(n(t('insertText', 'D'))).toEqual(one(0x04))
    expect(n(t('compositionend', 'r'))).toEqual(one(0x12))
  })
  it('a character with no control byte sends nothing', () => {
    expect(n(t('insertText', '5'))).toEqual({ ok: false, why: 'ignored' })
    expect(n(t('insertText', 'é'))).toEqual({ ok: false, why: 'ignored' })
  })
  it('Return, Backspace and longer text go as they were', () => {
    expect(n(t('insertLineBreak', null))).toEqual(one(0x0d))
    expect(n(t('deleteContentBackward', null))).toEqual(one(0x7f))
    expect(n(t('insertText', 'ls'))).toEqual(text('ls'))
  })
})

describe('the Ctrl key tap (ctrlAfterTap)', () => {
  it('a tap arms it for one key; a second tap within 350 ms locks it; a tap on a lit one lets go', () => {
    expect(ctrlAfterTap('off', 10_000)).toBe('once')
    expect(ctrlAfterTap('once', 350)).toBe('lock')
    expect(ctrlAfterTap('once', 351)).toBe('off')
    expect(ctrlAfterTap('lock', 10)).toBe('off')
    expect(ctrlAfterTap('lock', 5000)).toBe('off')
  })
})

describe('the more keys panel', () => {
  it('the usual xterm sequences', () => {
    const str = (b: Uint8Array) => String.fromCharCode(...b)
    expect(str(MORE_BYTES.ctrlD)).toBe('\x04')
    expect(str(MORE_BYTES.ctrlZ)).toBe('\x1a')
    expect(str(MORE_BYTES.ctrlL)).toBe('\x0c')
    expect(str(MORE_BYTES.ctrlR)).toBe('\x12')
    expect(str(MORE_BYTES.home)).toBe('\x1b[H')
    expect(str(MORE_BYTES.end)).toBe('\x1b[F')
    expect(str(MORE_BYTES.pageUp)).toBe('\x1b[5~')
    expect(str(MORE_BYTES.pageDown)).toBe('\x1b[6~')
  })
})

describe('control bytes in pasted text', () => {
  it('control bytes are stripped, line breaks become a space, and tabs go too', () => {
    expect(stripControls('a\x1b[31mb\x03c\x00d\x7fe\x9bf')).toBe('a[31mbcdef')
    expect(stripControls('one\r\ntwo\nthree\rfour')).toBe('one two three four')
    expect(stripControls('x\ty')).toBe('xy')
  })
  it('text and emoji pass whole', () => {
    expect(stripControls('café € 日本 🙂')).toBe('café € 日本 🙂')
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
