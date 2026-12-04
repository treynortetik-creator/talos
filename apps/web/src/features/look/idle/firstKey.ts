// The first typed character while the idle scene is up, in a thread. The owner started typing at a page they could not see: the
// character must land in the message box, once. If the box (or any other editor) already has focus the key goes there by itself
// and nothing is done here. Otherwise the box takes focus and the character is inserted at its saved caret through the input
// event, so the composer's own draft update runs, and the key is stopped so the browser does not type it a second time.
// Shortcuts (any chord with Ctrl, Cmd or Alt), keys that are not a character (Enter, Escape, arrows), and input-method keys
// (a dead key, a composition in progress) are left to run as they would.
import { isImeKey } from '../../../ui/keys.ts'

const COMPOSER_BOX = '[data-testid="composer"] textarea'

const isEditor = (el: Element | null): boolean =>
  el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))

/** A key that types one character (a space included), with no shortcut modifier. */
export function isTypedChar(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey || isImeKey(e)) return false
  // a script can dispatch a bare keydown with no key at all: that is not a character
  return typeof e.key === 'string' && Array.from(e.key).length === 1
}

/** Gives the character to the message box. True when it did (the key is stopped); false when the key should run as it would. */
export function deliverFirstKey(doc: Document, e: KeyboardEvent): boolean {
  if (e.defaultPrevented || !isTypedChar(e)) return false
  if (isEditor(doc.activeElement)) return false
  const box = doc.querySelector<HTMLTextAreaElement>(COMPOSER_BOX)
  if (!box || box.disabled || box.readOnly) return false
  e.preventDefault()
  box.focus({ preventScroll: true })
  const start = box.selectionStart ?? box.value.length
  const end = box.selectionEnd ?? start
  box.setRangeText(e.key, start, end, 'end')
  box.dispatchEvent(new Event('input', { bubbles: true }))
  return true
}
