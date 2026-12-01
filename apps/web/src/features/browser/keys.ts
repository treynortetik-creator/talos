// What the keyboard sends, as events (pure: nothing here keeps what was typed). A printable key with no Ctrl or Meta goes as `text`;
// every other key goes as `key{key, code, mods, down}`, once down and once up. A phone's keyboard types into a hidden input
// (PhoneTyping): its text goes as `text`, Backspace and Enter as `key`.
import { BROWSER_MODS, BROWSER_TEXT_MAX } from '@talos-app/protocol'
import type { BrowserEv } from './types.ts'

export type KeyLike = {
  key: string
  code: string
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  shiftKey: boolean
}

/** The modifiers held, in the protocol's order (alt, ctrl, meta, shift). */
export const modsOf = (
  e: Pick<KeyLike, 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'>,
): Array<(typeof BROWSER_MODS)[number]> =>
  BROWSER_MODS.filter((m) =>
    m === 'alt' ? e.altKey : m === 'ctrl' ? e.ctrlKey : m === 'meta' ? e.metaKey : e.shiftKey,
  )

/** One character (one code point) that is text, not a control or a named key such as "Enter". */
// biome-ignore lint/suspicious/noControlCharactersInRegex: telling control characters apart is the point
const isPrintable = (key: string) => [...key].length === 1 && !/[\u0000-\u001f\u007f-\u009f]/u.test(key)

/** A key the owner pressed (`down`) or let go of. Null when nothing is sent (the release of a printable key). */
export function keyEvent(e: KeyLike, down: boolean): BrowserEv | null {
  if (isPrintable(e.key) && !e.ctrlKey && !e.metaKey) return down ? { type: 'text', s: e.key } : null
  return { type: 'key', key: e.key, code: e.code, mods: modsOf(e), down }
}

/** Text cut into pieces the protocol takes (never splitting a character), control characters dropped (a newline stays). */
export function textEvents(text: string): BrowserEv[] {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
  const clean = text.replace(/\r\n|\r/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
  const out: BrowserEv[] = []
  let at = 0
  while (at < clean.length) {
    let end = Math.min(clean.length, at + BROWSER_TEXT_MAX)
    const last = clean.charCodeAt(end - 1)
    if (end < clean.length && last >= 0xd800 && last <= 0xdbff) end-- // do not split a surrogate pair
    out.push({ type: 'text', s: clean.slice(at, end) })
    at = end
  }
  return out
}

/** What the phone keyboard told the hidden input (a `beforeinput` event, or a `compositionend`). */
export type TypedEvent = { inputType: string; data: string | null }

const press = (key: string, code: string): BrowserEv[] => [
  { type: 'key', key, code, mods: [], down: true },
  { type: 'key', key, code, mods: [], down: false },
]

/** The phone's keyboard as events: text is text, Backspace and Return are keys, anything else (a format change, a replacement) sends nothing. */
export function typedEvents(ev: TypedEvent): BrowserEv[] {
  switch (ev.inputType) {
    case 'insertText':
    case 'compositionend':
      return textEvents(ev.data ?? '')
    case 'deleteContentBackward':
      return press('Backspace', 'Backspace')
    case 'insertLineBreak':
    case 'insertParagraph':
      return press('Enter', 'Enter')
    default:
      return []
  }
}
