// What the typing screen sends, as bytes (docs/PROTOCOL.md, "Typing"). Nothing here keeps what was typed: these are pure functions.
import { TERM_INPUT_SEND_MAX_BYTES } from '@talos-app/protocol'

const enc = new TextEncoder()

/** The key strip's fixed keys. Arrows depend on the terminal's cursor mode (`arrowBytes`). */
export const KEY_BYTES = {
  esc: Uint8Array.of(0x1b),
  tab: Uint8Array.of(0x09),
  ctrlC: Uint8Array.of(0x03),
  enter: Uint8Array.of(0x0d),
} as const

export type Arrow = 'up' | 'down' | 'right' | 'left'
const LETTER = { up: 'A', down: 'B', right: 'C', left: 'D' } as const

/**
 * An arrow: CSI A to D, or SS3 when the pane's app asked for application cursor keys (xterm says so). With Ctrl armed it is the
 * modified form (`ESC [ 1 ; 5 A`), which does not depend on the mode.
 */
export function arrowBytes(dir: Arrow, applicationMode: boolean, ctrl = false): Uint8Array {
  if (ctrl) return enc.encode(`\x1b[1;5${LETTER[dir]}`)
  return enc.encode(`${applicationMode ? '\x1bO' : '\x1b['}${LETTER[dir]}`)
}

/** Ctrl and one character: its control byte, or null when it has none (nothing is sent). */
export function ctrlByte(ch: string): Uint8Array | null {
  if (ch.length !== 1) return null
  const c = ch.charCodeAt(0)
  if (c >= 0x61 && c <= 0x7a) return Uint8Array.of(c - 0x60)
  if (c >= 0x41 && c <= 0x5a) return Uint8Array.of(c - 0x40)
  if (c >= 0x5b && c <= 0x5f) return Uint8Array.of(c - 0x40) // [ \ ] ^ _
  if (ch === ' ' || ch === '@') return Uint8Array.of(0x00)
  if (ch === '?') return Uint8Array.of(0x7f)
  return null
}

/** The keys panel's fixed keys: the usual xterm sequences. */
export const MORE_BYTES = {
  ctrlD: Uint8Array.of(0x04),
  ctrlZ: Uint8Array.of(0x1a),
  ctrlL: Uint8Array.of(0x0c),
  ctrlR: Uint8Array.of(0x12),
  home: enc.encode('\x1b[H'),
  end: enc.encode('\x1b[F'),
  pageUp: enc.encode('\x1b[5~'),
  pageDown: enc.encode('\x1b[6~'),
} as const

/** The one character the hidden input always holds, so Backspace on an "empty" field still fires on iOS (it is never sent). */
export const SENTINEL = '\u200b'

/** What the phone keyboard told the hidden input, as far as this file needs it (a `beforeinput` event, or a `compositionend`). */
export type TypedEvent = { inputType: string; data: string | null }

export type Typed = { ok: true; bytes: Uint8Array } | { ok: false; why: 'ignored' | 'too_long' }

/**
 * The owner's keyboard as bytes: text is stripped of control bytes and sent as UTF-8; Backspace is DEL; Return is CR. A composition
 * is sent once, when it ends (`compositionend`), never while it is still being worked out. Paste has its own path (`pasteBytes`).
 * Anything else the keyboard reports (a format change, a drop, a history step) sends nothing. So does a replacement
 * (`insertReplacementText`, an autocorrect or suggestion): it replaces a word the PANE has, not this field (which holds only the
 * sentinel), so how many characters to delete first cannot be known, and sending the new word alone would double it (`hel` + `hello`).
 */
export function typedBytes(ev: TypedEvent): Typed {
  switch (ev.inputType) {
    case 'insertText':
    case 'compositionend':
      return textBytes(ev.data ?? '')
    case 'deleteContentBackward':
      return { ok: true, bytes: Uint8Array.of(0x7f) }
    case 'insertLineBreak':
    case 'insertParagraph':
      return { ok: true, bytes: KEY_BYTES.enter }
    default:
      return { ok: false, why: 'ignored' }
  }
}

function textBytes(text: string): Typed {
  const body = enc.encode(stripControls(text))
  if (body.length === 0) return { ok: false, why: 'ignored' }
  if (body.length > TERM_INPUT_SEND_MAX_BYTES) return { ok: false, why: 'too_long' }
  return { ok: true, bytes: body }
}

/**
 * The same typing with Ctrl armed: one typed character becomes its control byte (a character with none sends nothing); Return,
 * Backspace and longer text go as they were.
 */
export function ctrlTyped(ev: TypedEvent, typed: Typed): Typed {
  if (!typed.ok || !(ev.inputType === 'insertText' || ev.inputType === 'compositionend')) return typed
  const text = stripControls(ev.data ?? '')
  if ([...text].length !== 1) return typed
  const b = ctrlByte(text)
  return b ? { ok: true, bytes: b } : { ok: false, why: 'ignored' }
}

export type CtrlState = 'off' | 'once' | 'lock'

/** The Ctrl key's own tap: off arms it for one key; a second tap within 350 ms locks it; a tap on a lit one lets go. */
export function ctrlAfterTap(state: CtrlState, sinceLastTapMs: number): CtrlState {
  if (state === 'off') return 'once'
  if (state === 'once' && sinceLastTapMs <= 350) return 'lock'
  return 'off'
}

/** Pasted text: stripped of control bytes, refused over 4 KiB. */
export const pasteBytes = (text: string): Typed => textBytes(text)

/**
 * Control bytes in pasted or typed text: line breaks become a space and every other control byte (C0, DEL, C1, tab) is dropped, so pasted text can
 * never carry an escape sequence, a ^C or a newline into the pane.
 */
export function stripControls(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
  return text.replace(/\r\n|[\r\n]/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '')
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: telling control characters apart is the point
const HAS_CONTROL = /[\x00-\x1f\x7f-\x9f]/

/**
 * Is this chunk of xterm's `onData` the OWNER typing? xterm sends the terminal's own answers to the agent's queries (device
 * attributes, cursor position, mode and colour reports, a version, focus and mouse reports) through the same output as a key, and a
 * reply typed into the pane would be read as keys. So the rule is by provenance, not by shape: a key (xterm's `onKey` fires just
 * before its `onData`, with the same bytes) and our own paste are the owner's; anything else is sent only as plain text with no
 * control byte (an IME word), which no answer ever is, since every answer begins with an escape.
 */
export function acceptTerminalData(data: string, from: { byKey: boolean; pasting: boolean }): boolean {
  if (data.length === 0) return false
  return from.byKey || from.pasting || !HAS_CONTROL.test(data)
}
