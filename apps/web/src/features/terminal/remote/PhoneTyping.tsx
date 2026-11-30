// Typing on a phone (docs/PROTOCOL.md, "Typing"): the phone's own keyboard types straight into the pane, one key at a time, through a
// hidden input of OUR OWN (never xterm's textarea, which stays inert on a touch device). Above the keyboard sits one strip of keys the
// phone lacks (Esc, Tab, Ctrl, ^C, the arrows), a panel of more of them, and the Hide typing switch.
//
// Nothing typed is kept here: the input's value is the one sentinel character after every event (the keyboard's text is mapped to
// bytes by keys.ts and handed to `send` at once), and no typed character is in React state, storage, an attribute or a log. Hide
// typing makes the input a REAL password input (type=password, autocomplete new-password), so the phone's keyboard offers no
// suggestions and does not learn it. The keyboard is up exactly while the input has focus; a tap on any key here keeps that focus
// (mousedown is prevented, which is what would move it; pointerdown is NOT, because WebKit then sends the tap no click), so a key
// never drops the keyboard.
import { type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject, useEffect, useRef, useState } from 'react'
import { cn } from '../../../ui/cn.ts'
import {
  type Arrow,
  arrowBytes,
  type CtrlState,
  ctrlAfterTap,
  ctrlTyped,
  KEY_BYTES,
  MORE_BYTES,
  pasteBytes,
  SENTINEL,
  type Typed,
  typedBytes,
} from './keys.ts'
import { useInputEvents } from './useInputEvents.ts'
import { TERM_WORDS } from './words.ts'

const keepFocus = (e: ReactMouseEvent) => e.preventDefault()

const KEY =
  'h-full min-w-8 grow basis-0 overflow-hidden whitespace-nowrap rounded-md border-2 border-transparent bg-surface-2 bg-clip-padding px-0 text-[13px] font-medium text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus'
const LIT = 'bg-accent text-on-accent'
const PANEL_KEY =
  'h-[42px] rounded-md border border-line bg-surface-2 px-1 text-sm font-medium text-text focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus'

export function PhoneTyping({
  inputRef,
  keyboard,
  onKeyboard,
  send,
  applicationCursorKeys,
  onTooLong,
}: {
  inputRef: RefObject<HTMLInputElement | null>
  /** The keyboard is up (the input has focus). */
  keyboard: boolean
  onKeyboard(up: boolean): void
  /** Sends bytes to the view; false when it takes none any more. */
  send(bytes: Uint8Array): boolean
  applicationCursorKeys(): boolean
  onTooLong(): void
}) {
  const [ctrl, setCtrl] = useState<CtrlState>('off')
  const [more, setMore] = useState(false)
  // Hide typing starts off: what is typed stays visible (the switch is there for a password)
  const [hide, setHide] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const ctrlRef = useRef<CtrlState>('off')
  const lastCtrlTap = useRef(0)
  const live = useRef({ send, onTooLong, applicationCursorKeys })
  live.current = { send, onTooLong, applicationCursorKeys }

  const setCtrlNow = (c: CtrlState) => {
    ctrlRef.current = c
    setCtrl(c)
  }
  /** Bytes the owner typed or tapped: sent once; a Ctrl armed for one key lets go. */
  const emit = (bytes: Uint8Array) => {
    live.current.send(bytes)
    if (ctrlRef.current === 'once') setCtrlNow('off')
  }
  const emitTyped = (r: Typed) => {
    if (r.ok) return emit(r.bytes)
    if (r.why === 'too_long') live.current.onTooLong()
    else if (ctrlRef.current === 'once') setCtrlNow('off') // a key with no control byte still uses up the armed Ctrl
  }
  const press = (bytes: Uint8Array) => {
    setNote(null)
    emit(bytes)
  }

  // The hidden input's own events (typed text, composition, Enter, paste)
  useInputEvents(inputRef, {
    typed: (ev) => {
      setNote(null)
      const r = typedBytes(ev)
      emitTyped(ctrlRef.current === 'off' ? r : ctrlTyped(ev, r))
    },
    paste: (text) => {
      setNote(null)
      emitTyped(pasteBytes(text))
    },
    ctrlArmed: () => ctrlRef.current !== 'off',
  })

  // changing the input's type must not drop the keyboard
  // biome-ignore lint/correctness/useExhaustiveDependencies: `hide` is what asks for the focus back
  useEffect(() => {
    if (keyboard) inputRef.current?.focus()
  }, [hide])
  // the strip and panel go with the keyboard
  useEffect(() => {
    if (!keyboard) {
      setMore(false)
      setNote(null)
    }
  }, [keyboard])

  const tapCtrl = () => {
    const now = Date.now()
    setCtrlNow(ctrlAfterTap(ctrlRef.current, now - lastCtrlTap.current))
    lastCtrlTap.current = now
    setNote(null)
  }
  const paste = async () => {
    setNote(null)
    let text: string
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) return setNote(TERM_WORDS.pasteRefused)
      text = await navigator.clipboard.readText()
    } catch {
      return setNote(TERM_WORDS.pasteRefused)
    } finally {
      inputRef.current?.focus() // the phone's paste bubble may have taken the keyboard
    }
    const r = pasteBytes(text)
    if (!r.ok && r.why === 'ignored') return setNote(TERM_WORDS.pasteEmpty)
    emitTyped(r)
  }

  const arrow = (dir: Arrow, label: string, glyph: string) => (
    <StripKey
      label={label}
      testId={`key-${dir}`}
      onTap={() => press(arrowBytes(dir, live.current.applicationCursorKeys(), ctrlRef.current !== 'off'))}
    >
      {glyph}
    </StripKey>
  )
  const panelKey = (testId: string, text: string, bytes: Uint8Array, label?: string) => (
    <button
      key={testId}
      type="button"
      data-testid={testId}
      aria-label={label}
      className={PANEL_KEY}
      onMouseDown={keepFocus}
      onClick={() => press(bytes)}
    >
      {text}
    </button>
  )
  const ctrlNote = ctrl === 'lock' ? TERM_WORDS.ctrlLocked : ctrl === 'once' ? TERM_WORDS.ctrlNext : null
  const shown = note ?? ctrlNote

  return (
    <>
      {/* the hidden input: the keyboard types here. Opacity 0 and one pixel, never display:none (a phone raises no keyboard for that). */}
      <input
        ref={inputRef}
        data-testid="term-type-input"
        aria-label={TERM_WORDS.typeInputLabel}
        type={hide ? 'password' : 'text'}
        defaultValue={SENTINEL}
        autoComplete={hide ? 'new-password' : 'off'}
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
      {shown && (
        <p
          role="status"
          data-testid="term-key-note"
          className="pointer-events-none absolute top-14 left-1/2 z-10 max-w-[90%] -translate-x-1/2 rounded-full border border-line bg-surface-2 px-3.5 py-1.5 text-center text-xs text-text"
        >
          {shown}
        </p>
      )}
      {!keyboard && (
        <button
          type="button"
          data-testid="term-type-button"
          aria-label={TERM_WORDS.typeButton}
          onClick={() => inputRef.current?.focus()}
          className="absolute right-3.5 bottom-[max(14px,env(safe-area-inset-bottom))] z-10 flex size-[52px] items-center justify-center rounded-full bg-accent text-on-accent shadow-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          <KeyboardIcon />
        </button>
      )}
      {keyboard && more && (
        <fieldset
          id="term-more"
          aria-label={TERM_WORDS.moreLabel}
          data-testid="key-panel"
          className="m-0 grid min-w-0 shrink-0 grid-cols-4 gap-1.5 border-0 border-t border-line bg-surface px-1.5 pt-2 pb-2"
        >
          {panelKey('key-ctrl-d', '^D', MORE_BYTES.ctrlD)}
          {panelKey('key-ctrl-z', '^Z', MORE_BYTES.ctrlZ)}
          {panelKey('key-ctrl-l', '^L', MORE_BYTES.ctrlL)}
          {panelKey('key-ctrl-r', '^R', MORE_BYTES.ctrlR)}
          {panelKey('key-pipe', '|', new TextEncoder().encode('|'), 'Pipe')}
          {panelKey('key-tilde', '~', new TextEncoder().encode('~'), 'Tilde')}
          {panelKey('key-slash', '/', new TextEncoder().encode('/'), 'Slash')}
          {panelKey('key-dash', '-', new TextEncoder().encode('-'), 'Dash')}
          {panelKey('key-home', TERM_WORDS.keyHome, MORE_BYTES.home)}
          {panelKey('key-end', TERM_WORDS.keyEnd, MORE_BYTES.end)}
          {panelKey('key-pgup', TERM_WORDS.keyPageUp, MORE_BYTES.pageUp)}
          {panelKey('key-pgdn', TERM_WORDS.keyPageDown, MORE_BYTES.pageDown)}
          <button
            type="button"
            data-testid="key-paste"
            className={cn(PANEL_KEY, 'col-span-2')}
            onMouseDown={keepFocus}
            onClick={() => void paste()}
          >
            {TERM_WORDS.paste}
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={hide}
            data-testid="key-hide"
            className={cn(PANEL_KEY, 'col-span-2 flex items-center justify-between px-3')}
            onMouseDown={keepFocus}
            onClick={() => setHide(!hide)}
          >
            {TERM_WORDS.hideTyping}
            <span aria-hidden="true" className={cn('relative h-5 w-[34px] rounded-full', hide ? 'bg-ok' : 'bg-text-2')}>
              <span
                className={cn(
                  'absolute top-0.5 size-4 rounded-full bg-white transition-[left]',
                  hide ? 'left-4' : 'left-0.5',
                )}
              />
            </span>
          </button>
        </fieldset>
      )}
      {keyboard && (
        <fieldset
          aria-label={TERM_WORDS.keysLabel}
          data-testid="key-strip"
          className="m-0 flex h-11 w-full min-w-0 shrink-0 border-0 border-t border-line bg-surface p-0"
        >
          <StripKey label={TERM_WORDS.esc} testId="key-esc" onTap={() => press(KEY_BYTES.esc)}>
            {TERM_WORDS.esc}
          </StripKey>
          <StripKey label={TERM_WORDS.tab} testId="key-tab" onTap={() => press(KEY_BYTES.tab)}>
            {TERM_WORDS.tab}
          </StripKey>
          <StripKey
            label={TERM_WORDS.ctrl}
            testId="key-ctrl"
            pressed={ctrl !== 'off'}
            className={cn(ctrl !== 'off' && LIT, ctrl === 'lock' && 'underline decoration-2 underline-offset-4')}
            onTap={tapCtrl}
          >
            {TERM_WORDS.ctrl}
          </StripKey>
          <StripKey label={TERM_WORDS.ctrlC} testId="key-ctrl-c" onTap={() => press(KEY_BYTES.ctrlC)}>
            {TERM_WORDS.ctrlC}
          </StripKey>
          {arrow('left', 'Left', '←')}
          {arrow('up', 'Up', '↑')}
          {arrow('down', 'Down', '↓')}
          {arrow('right', 'Right', '→')}
          <StripKey
            label={TERM_WORDS.moreKeys}
            testId="key-more"
            expanded={more}
            controls="term-more"
            className={cn(more && LIT)}
            onTap={() => {
              setNote(null)
              setMore(!more)
            }}
          >
            ⋯
          </StripKey>
          <StripKey label={TERM_WORDS.hideKeyboard} testId="key-hide-keyboard" onTap={() => inputRef.current?.blur()}>
            ⌄
          </StripKey>
        </fieldset>
      )}
    </>
  )
}

function StripKey({
  label,
  testId,
  onTap,
  children,
  pressed,
  expanded,
  controls,
  className,
}: {
  label: string
  testId: string
  onTap(): void
  children: ReactNode
  pressed?: boolean
  expanded?: boolean
  controls?: string
  className?: string
}) {
  return (
    <button
      type="button"
      aria-label={label}
      data-testid={testId}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-controls={controls}
      className={cn(KEY, className)}
      // a tap here must not move the focus out of the hidden input, or the keyboard drops
      onMouseDown={keepFocus}
      onClick={onTap}
    >
      {children}
    </button>
  )
}

function KeyboardIcon() {
  return (
    <svg
      aria-hidden="true"
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    >
      <rect x="2.5" y="6" width="19" height="12" rx="2.5" />
      <path d="M6.5 10h.01M10 10h.01M14 10h.01M17.5 10h.01M7 14h10" />
    </svg>
  )
}
