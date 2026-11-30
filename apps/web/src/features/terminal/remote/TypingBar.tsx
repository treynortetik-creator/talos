// The phone's typing controls under the terminal (docs/PROTOCOL.md, "Typing"): a keys bar (Esc, Tab, sticky Ctrl, ^C, Enter, the four
// arrows, Hide typing) and a one-line text field with Send and "Press Enter after the text". The field is 16 px or more, so a phone
// never zooms the page. It is the TERMINAL's field: it never touches the thread composer, and what is typed in it is held only while
// it is on screen (never in storage, a draft or a log). Hide typing makes it a REAL password input (type=password, autocomplete
// new-password, no autocorrect, no form, uncontrolled): the browser's save-password offer was chosen over the phone keyboard learning
// a sudo password. The text lives only in the input itself and is cleared on Send.
import { type ChangeEvent, type ClipboardEvent, useRef, useState } from 'react'
import { cn } from '../../../ui/cn.ts'
import { type Arrow, arrowBytes, ctrlByte, encodeLine, KEY_BYTES, stripControls } from './keys.ts'
import { TERM_WORDS } from './words.ts'

const KEY =
  'min-h-11 rounded-md border border-line bg-surface-2 px-1 text-sm text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus'

export function TypingBar({
  send,
  applicationCursorKeys,
  onTooLong,
  startHidden = false,
}: {
  /** Sends bytes to the view; false when it takes none any more. */
  send(bytes: Uint8Array): boolean
  applicationCursorKeys(): boolean
  onTooLong(): void
  /** Hide typing starts ON (a shell: what is typed may be a password). */
  startHidden?: boolean
}) {
  const [ctrl, setCtrl] = useState(false)
  const [hide, setHide] = useState(startHidden)
  const [enter, setEnter] = useState(true)
  // uncontrolled: the typed text is only the input's own value (never React state or an attribute); this is just how long it was
  const length = useRef(0)
  const field = useRef<HTMLInputElement>(null)

  const key = (bytes: Uint8Array) => {
    send(bytes)
    setCtrl(false)
  }
  const arrow = (dir: Arrow, label: string, glyph: string) => (
    <button
      type="button"
      aria-label={label}
      data-testid={`key-${dir}`}
      className={cn(KEY, 'text-base')}
      onClick={() => key(arrowBytes(dir, applicationCursorKeys(), ctrl))}
    >
      {glyph}
    </button>
  )

  const submit = () => {
    const el = field.current
    const r = encodeLine(el?.value ?? '', enter)
    if (!r.ok) {
      if (r.why === 'too_long') onTooLong()
      return
    }
    send(r.bytes)
    if (el) el.value = ''
    length.current = 0
    setCtrl(false)
  }

  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    const el = e.target
    // sticky Ctrl: the next single character typed is Ctrl+that character, sent at once, and Ctrl lets go
    // The character is the one just before the cursor, not the line's last one: with the cursor moved back, the last one could be a d,
    // and Ctrl+D ends the agent's shell.
    if (ctrl && el.value.length === length.current + 1) {
      const at = el.selectionStart ?? el.value.length
      const b = at > 0 ? ctrlByte(el.value.slice(at - 1, at)) : undefined
      setCtrl(false)
      if (b) {
        el.value = el.value.slice(0, at - 1) + el.value.slice(at)
        el.setSelectionRange(at - 1, at - 1)
        return void send(b)
      }
    }
    length.current = el.value.length
  }

  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault()
    const text = stripControls(e.clipboardData.getData('text'))
    const el = e.currentTarget
    el.setRangeText(text, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length, 'end')
    length.current = el.value.length
  }

  return (
    <div
      data-testid="typing-bar"
      className="flex shrink-0 flex-col gap-2 border-t border-line bg-surface px-3 pt-2 pb-3"
    >
      <fieldset aria-label={TERM_WORDS.keysLabel} className="m-0 grid min-w-0 grid-cols-5 gap-1.5 border-0 p-0">
        <button type="button" data-testid="key-esc" className={KEY} onClick={() => key(KEY_BYTES.esc)}>
          {TERM_WORDS.esc}
        </button>
        <button type="button" data-testid="key-tab" className={KEY} onClick={() => key(KEY_BYTES.tab)}>
          {TERM_WORDS.tab}
        </button>
        <button
          type="button"
          data-testid="key-ctrl"
          aria-pressed={ctrl}
          className={cn(KEY, ctrl && 'border-focus bg-surface')}
          onClick={() => setCtrl(!ctrl)}
        >
          {TERM_WORDS.ctrl}
        </button>
        <button type="button" data-testid="key-ctrl-c" className={KEY} onClick={() => key(KEY_BYTES.ctrlC)}>
          {TERM_WORDS.ctrlC}
        </button>
        <button type="button" data-testid="key-enter" className={KEY} onClick={() => key(KEY_BYTES.enter)}>
          {TERM_WORDS.enter}
        </button>
        {arrow('left', 'Left', '←')}
        {arrow('up', 'Up', '↑')}
        {arrow('down', 'Down', '↓')}
        {arrow('right', 'Right', '→')}
        <button
          type="button"
          data-testid="key-hide"
          aria-pressed={hide}
          className={cn(KEY, hide && 'border-focus bg-surface')}
          onClick={() => setHide(!hide)}
        >
          {TERM_WORDS.hideTyping}
        </button>
      </fieldset>
      <div className="flex items-center gap-2">
        <label htmlFor="term-line" className="sr-only">
          {TERM_WORDS.lineLabel}
        </label>
        <input
          ref={field}
          id="term-line"
          data-testid="term-line"
          // Hide typing: a real password input (the browser masks it; its save offer was chosen over the keyboard learning it)
          type={hide ? 'password' : 'text'}
          onChange={onChange}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              submit()
            }
          }}
          autoComplete={hide ? 'new-password' : 'off'}
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="send"
          data-1p-ignore
          data-lpignore="true"
          data-form-type="other"
          className="h-12 min-w-0 flex-1 rounded-button border border-line bg-bg px-3 font-mono text-[16px] text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        />
        <button
          type="button"
          onClick={submit}
          data-testid="term-send"
          className="h-12 shrink-0 rounded-button bg-accent px-4 text-[16px] font-semibold text-on-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          {TERM_WORDS.send}
        </button>
      </div>
      <label className="flex items-center gap-2 text-sm text-text-2">
        <input
          type="checkbox"
          data-testid="term-enter"
          checked={enter}
          onChange={(e) => setEnter(e.target.checked)}
          className="size-5"
        />
        {TERM_WORDS.pressEnter}
      </label>
    </div>
  )
}
