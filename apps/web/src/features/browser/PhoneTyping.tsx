// Typing on a phone: the phone's own keyboard types into a hidden input of OUR OWN, and what it types goes to the page as `text`
// (Backspace and Return as `key`). Nothing typed is kept here: the input's value is the one sentinel character after every event
// (useInputEvents puts it back), and no typed character is in React state, storage, an attribute or a log. The input is
// password-safe: no autocorrect, no autocapitalise, no spellcheck, no autofill or password-manager help. The keyboard is up
// exactly while the input has focus; the Keyboard button raises it, and Hide keyboard puts it away.
import type { MouseEvent as ReactMouseEvent, RefObject } from 'react'
import { IconKeyboard } from '../../ui/icons.tsx'
import { SENTINEL } from '../terminal/remote/keys.ts'
import { useInputEvents } from '../terminal/remote/useInputEvents.ts'
import { textEvents, typedEvents } from './keys.ts'
import type { BrowserEv } from './types.ts'
import { BROWSER_WORDS } from './words.ts'

const keepFocus = (e: ReactMouseEvent) => e.preventDefault()

export function PhoneTyping({
  inputRef,
  keyboard,
  onKeyboard,
  act,
}: {
  inputRef: RefObject<HTMLInputElement | null>
  /** The keyboard is up (the input has focus). */
  keyboard: boolean
  onKeyboard(up: boolean): void
  act(ev: BrowserEv): void
}) {
  useInputEvents(inputRef, {
    typed: (ev) => {
      for (const e of typedEvents(ev)) act(e)
    },
    paste: (text) => {
      for (const e of textEvents(text)) act(e)
    },
    ctrlArmed: () => false,
  })
  return (
    <>
      {/* opacity 0 and one pixel, never display:none (a phone raises no keyboard for that) */}
      <input
        ref={inputRef}
        data-testid="browser-type-input"
        aria-label={BROWSER_WORDS.typeInputLabel}
        type="text"
        defaultValue={SENTINEL}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        enterKeyHint="enter"
        data-1p-ignore
        data-lpignore="true"
        data-form-type="other"
        onFocus={() => onKeyboard(true)}
        onBlur={() => onKeyboard(false)}
        className="pointer-events-none absolute top-0 left-0 size-px border-0 p-0 text-[16px] opacity-0"
      />
      {keyboard ? (
        <button
          type="button"
          data-testid="browser-hide-keyboard"
          aria-label={BROWSER_WORDS.hideKeyboard}
          onMouseDown={keepFocus}
          onClick={() => inputRef.current?.blur()}
          className="absolute right-3.5 bottom-3.5 z-10 flex size-11 items-center justify-center rounded-full border border-line bg-surface text-text shadow-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          <span aria-hidden="true">⌄</span>
        </button>
      ) : (
        <button
          type="button"
          data-testid="browser-type-button"
          aria-label={BROWSER_WORDS.typeButton}
          onClick={() => inputRef.current?.focus()}
          className="absolute right-3.5 bottom-[max(14px,env(safe-area-inset-bottom))] z-10 flex size-[52px] items-center justify-center rounded-full bg-accent text-on-accent shadow-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          <IconKeyboard width={26} height={26} />
        </button>
      )}
    </>
  )
}
