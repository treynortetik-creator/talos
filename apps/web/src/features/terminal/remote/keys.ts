// What the typing screen sends, as bytes (docs/PROTOCOL.md, "Typing"). Nothing here keeps what was typed: these are pure functions.
import { TERM_INPUT_SEND_MAX_BYTES } from '@talos-app/protocol'

const enc = new TextEncoder()

/** The keys bar's fixed keys. Arrows depend on the terminal's cursor mode (`arrowBytes`). */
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

/**
 * Paste and the text line: line breaks become a space and every other control byte (C0, DEL, C1, tab) is dropped, so pasted text can
 * never carry an escape sequence, a ^C or a newline into the pane.
 */
export function stripControls(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
  return text.replace(/\r\n|[\r\n]/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '')
}

export type Line = { ok: true; bytes: Uint8Array } | { ok: false; why: 'empty' | 'too_long' }

/** The text line as bytes: stripped, UTF-8, Enter after it when asked; refused over 4 KiB (the words are the screen's). */
export function encodeLine(text: string, enter: boolean): Line {
  const body = enc.encode(stripControls(text))
  if (body.length > TERM_INPUT_SEND_MAX_BYTES) return { ok: false, why: 'too_long' }
  if (body.length === 0 && !enter) return { ok: false, why: 'empty' }
  const bytes = new Uint8Array(body.length + (enter ? 1 : 0))
  bytes.set(body)
  if (enter) bytes[body.length] = 0x0d
  return { ok: true, bytes }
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
