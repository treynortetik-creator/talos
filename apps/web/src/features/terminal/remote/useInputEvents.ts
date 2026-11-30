// The events of the hidden input the phone's own keyboard types into (PhoneTyping.tsx). Native listeners: React's onBeforeInput is
// not the browser's beforeinput. The field always holds the one sentinel character: every key is cancelled (or, where the keyboard
// will not allow that, the field is put back at the input event), so Backspace on an "empty" field still fires on iOS.
import { type RefObject, useEffect, useRef } from 'react'
import { SENTINEL, type TypedEvent } from './keys.ts'

export type InputEventHandlers = {
  /** A key the keyboard typed, as keys.ts reads it. */
  typed(ev: TypedEvent): void
  /** Pasted text (the paste itself is cancelled). */
  paste(text: string): void
  /** Ctrl is armed or locked: the first update of a composition is then the key. */
  ctrlArmed(): boolean
}

export function useInputEvents(inputRef: RefObject<HTMLInputElement | null>, handlers: InputEventHandlers) {
  const h = useRef(handlers)
  h.current = handlers
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    const reset = () => {
      if (el.value !== SENTINEL) el.value = SENTINEL
      el.setSelectionRange(SENTINEL.length, SENTINEL.length)
    }
    const onBefore = (e: InputEvent) => {
      // a composition (an IME word) is sent once, when it ends; a paste has its own path
      if (e.isComposing || e.inputType === 'insertCompositionText') return
      if (e.inputType.startsWith('insertFrom')) return void e.preventDefault()
      if (e.cancelable) e.preventDefault() // the field stays as it was: the sentinel
      h.current.typed({ inputType: e.inputType, data: e.data })
    }
    const onInput = (e: Event) => {
      if (!(e as InputEvent).isComposing) reset()
    }
    // Gboard composes even one letter and ends the composition only at the next space. With Ctrl armed the FIRST update is the key:
    // its first character is sent as the Ctrl byte, the field is put back to the sentinel (which ends the composition), Ctrl lets go
    // (unless locked), and the compositionend that follows sends nothing.
    let swallow = false
    const onCompositionStart = () => {
      swallow = false
    }
    const onCompositionUpdate = (e: CompositionEvent) => {
      if (swallow || !h.current.ctrlArmed()) return
      swallow = true
      const first = [...(e.data ?? '')][0] ?? ''
      h.current.typed({ inputType: 'insertText', data: first })
      reset()
    }
    const onCompositionEnd = (e: CompositionEvent) => {
      const done = swallow
      swallow = false
      if (!done) h.current.typed({ inputType: 'compositionend', data: e.data })
      reset()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.isComposing) return
      e.preventDefault()
      h.current.typed({ inputType: 'insertLineBreak', data: null })
    }
    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault()
      h.current.paste(e.clipboardData?.getData('text') ?? '')
    }
    el.addEventListener('beforeinput', onBefore)
    el.addEventListener('input', onInput)
    el.addEventListener('compositionstart', onCompositionStart)
    el.addEventListener('compositionupdate', onCompositionUpdate)
    el.addEventListener('compositionend', onCompositionEnd)
    el.addEventListener('keydown', onKeyDown)
    el.addEventListener('paste', onPaste)
    return () => {
      el.removeEventListener('beforeinput', onBefore)
      el.removeEventListener('input', onInput)
      el.removeEventListener('compositionstart', onCompositionStart)
      el.removeEventListener('compositionupdate', onCompositionUpdate)
      el.removeEventListener('compositionend', onCompositionEnd)
      el.removeEventListener('keydown', onKeyDown)
      el.removeEventListener('paste', onPaste)
    }
  }, [inputRef])
}
