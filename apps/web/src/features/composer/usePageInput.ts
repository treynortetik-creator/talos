import { type RefObject, useEffect, useEffectEvent } from 'react'
import { isIosWeb, isNativeShell } from '../../lib/native.ts'
import { isEditor, isTypedChar, typeInto } from '../look/idle/firstKey.ts'
import { touchOnly } from './fileDrag.ts'

export type ComposerPaste = Pick<
  React.ClipboardEvent<HTMLTextAreaElement>,
  'currentTarget' | 'clipboardData' | 'preventDefault'
>

// A box that is open but has just lost focus still owns the next key or paste.
const BUSY = [
  'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"]',
  '[role="search"], [data-testid="terminal-slot"]',
  '[data-card-id] :is(input, textarea, select, [contenteditable]):not([hidden], [type="hidden"])',
].join(', ')

/** Nothing that takes keys has the focus. A click on the chat's words gives it to the list of messages, which only scrolls. */
function nothingFocused() {
  const el = document.activeElement
  return (
    !el ||
    el === document.body ||
    el === document.documentElement ||
    el.matches('[role="region"][aria-label="Messages"]')
  )
}

function takesPageInput(e: Event, box: HTMLTextAreaElement | null): box is HTMLTextAreaElement {
  // A paste is sent to the words last clicked or marked, not to what has the focus: only a text field there keeps it.
  if (e.defaultPrevented || !nothingFocused() || (e.target instanceof Element && isEditor(e.target))) return false
  if (!box || box.disabled || box.readOnly || box.closest('[inert], [hidden], [aria-hidden="true"]')) return false
  return !touchOnly() && !document.querySelector(BUSY)
}

/** Listen on the way back up, after the page's own controls and the idle scene have had the event. */
export function usePageInput(
  enabled: boolean,
  ref: RefObject<HTMLTextAreaElement | null>,
  onPaste: (event: ComposerPaste) => void,
) {
  const paste = useEffectEvent(onPaste)
  useEffect(() => {
    if (!enabled || isNativeShell() || isIosWeb()) return
    const key = (e: KeyboardEvent) => {
      const box = ref.current
      // The space bar goes on scrolling the chat: no message starts with it.
      if (e.key === ' ' || !isTypedChar(e) || !takesPageInput(e, box)) return
      box.focus({ preventScroll: true })
      if (document.activeElement !== box) return
      e.preventDefault()
      typeInto(box, e.key)
    }
    const onPagePaste = (e: ClipboardEvent) => {
      const box = ref.current
      const data = e.clipboardData
      if (!data || !takesPageInput(e, box)) return
      // Leave other files to an explicit paste in the box.
      try {
        const files = Array.from(data.files ?? [])
        if (files.some((file) => !file.type.startsWith('image/'))) return
        if (!files.length && data.types && !data.types.includes('text/plain')) return
      } catch {
        // Dictation can supply text but no readable file list. The box handles that too.
      }
      box.focus({ preventScroll: true })
      if (document.activeElement === box)
        paste({ currentTarget: box, clipboardData: data, preventDefault: () => e.preventDefault() })
    }
    window.addEventListener('keydown', key)
    window.addEventListener('paste', onPagePaste)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('paste', onPagePaste)
    }
  }, [enabled, ref])
}
