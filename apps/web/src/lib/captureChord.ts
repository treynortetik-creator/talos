import { type Chord, chordMatches, DEFAULT_KEYMAP, type KeyEntry } from './keymap.ts'

const KEY_CODE =
  /^(Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-2])|Slash|Backslash|Period|Comma|Minus|Equal|Quote|Semicolon|Backquote|BracketLeft|BracketRight|Space|Enter|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right))$/

const RESERVED_LETTERS = new Set(['a', 'c', 'l', 'n', 'r', 't', 'v', 'w', 'x', 'y', 'z'])

export function isReservedShortcutKey(key: string, shift: boolean, scope: KeyEntry['scope']): boolean {
  return RESERVED_LETTERS.has(key.toLowerCase()) || (scope === 'web' && !shift && (key === '[' || key === ']'))
}

/** Keep common editing and browser shortcuts available, including when loading a stored preference. */
export function supportedChord(value: unknown, scope: KeyEntry['scope']): value is Chord {
  if (!value || typeof value !== 'object') return false
  const c = value as Chord
  if (typeof c.code !== 'string' || !KEY_CODE.test(c.code)) return false
  if (c.code.startsWith('Key') && isReservedShortcutKey(c.code.slice(3), false, scope)) return false
  if (scope === 'web' && !c.shift && /^Bracket(Left|Right)$/.test(c.code)) return false
  return c.mod === undefined && c.metaOnly === undefined && (c.shift === undefined || typeof c.shift === 'boolean')
}

export function captureChord(ev: KeyboardEvent, mac: boolean, scope: KeyEntry['scope']): Chord | null {
  if (ev.altKey || (mac ? !ev.metaKey || ev.ctrlKey : !ev.ctrlKey || ev.metaKey)) return null
  if (isReservedShortcutKey(ev.key, ev.shiftKey, scope)) return null
  // Preserve the dispatcher's layout rules. For punctuation, try its existing logical keys as well as the physical key.
  const code = /^[a-z]$/i.test(ev.key) ? `Key${ev.key.toUpperCase()}` : ev.code
  const candidates = [code, ...DEFAULT_KEYMAP.flatMap((e) => (e.chord ? [e.chord.code] : []))]
  for (const candidate of candidates) {
    const chord = { code: candidate, ...(ev.shiftKey ? { shift: true } : {}) }
    if (supportedChord(chord, scope) && chordMatches(ev, chord, mac)) return chord
  }
  return null
}
