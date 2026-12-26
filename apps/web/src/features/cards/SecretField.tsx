// The hidden field for a password or key, shared by the private card and Settings > Saved keys > Replace (#2464). The value lives only
// in this component's state: never in the store, a draft, IndexedDB, localStorage, the URL or a log line, and it is not part of a bug
// report's picture (`data-no-capture`). It is emptied after a save, after 5 minutes of nothing typed, and when the page is hidden or
// closed or this component goes away (the thread is left). It is never queued: a Save that cannot go now leaves it here.
import { SECRET_FIELD_IDLE_MS, SECRET_VALUE_MAX_BYTES, SECRET_WORDING, trimPastedLineEnd } from '@talos-app/protocol'
import { type ClipboardEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import type { SecretAnswer, SecretTarget } from '../../lib/secretClient.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { Button } from '../../ui/index.ts'

export type SecretFieldProps = {
  target: SecretTarget
  /** Called with the Mac's answer to a Save that went through (saved, or refused with its words). */
  onAnswer: (a: SecretAnswer) => void
  /** The second button: "No thanks" on the card, "Cancel" in Settings. */
  secondLabel: string
  onSecond: () => void
  /** The second button is busy elsewhere (a card's decline is on its way). */
  secondBusy?: boolean
  /** Words between the field and the buttons: read before Save (a phone's keyboard covers what is under the buttons). */
  notice?: ReactNode
}

export function SecretField({ target, onAnswer, secondLabel, onSecond, secondBusy = false, notice }: SecretFieldProps) {
  const client = useTalosClient()
  const [value, setValue] = useState('')
  const [shown, setShown] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const idle = useRef<ReturnType<typeof setTimeout> | null>(null)
  const id = useId()
  // The typed text lives in the input's own value (a DOM property), never in its `value` attribute, so it is not in the page's markup;
  // `value` in state is what Save sends. A pasted block is shown as dots, never as its text.
  const inputRef = useRef<HTMLInputElement | null>(null)
  // what the field holds, readable from the page-hidden handlers and from a Save that is still on its way
  const valueRef = useRef('')
  const emptiedByPage = useRef(false)
  const put = useCallback((v: string) => {
    valueRef.current = v
    setValue(v)
  }, [])
  const forget = useCallback(() => {
    if (inputRef.current) inputRef.current.value = ''
    put('')
    setShown(false)
  }, [put])
  // emptied by the page (idle, hidden, closed): said so when, and only when, there was something in it. Any older note (a failed Save's
  // "still here") is replaced, never left beside an empty field.
  const forgetQuietly = useCallback(() => {
    if (valueRef.current !== '') {
      emptiedByPage.current = true
      setError(SECRET_WORDING.emptied)
    }
    forget()
  }, [forget])
  // five quiet minutes and the field is emptied; the page leaving the screen (closed, another app, locked) empties it at once
  const arm = () => {
    if (idle.current) clearTimeout(idle.current)
    idle.current = setTimeout(forgetQuietly, SECRET_FIELD_IDLE_MS)
  }
  useEffect(() => {
    const away = () => {
      if (document.visibilityState === 'hidden') forgetQuietly()
    }
    window.addEventListener('pagehide', forgetQuietly)
    document.addEventListener('visibilitychange', away)
    return () => {
      window.removeEventListener('pagehide', forgetQuietly)
      document.removeEventListener('visibilitychange', away)
      if (idle.current) clearTimeout(idle.current)
    }
  }, [forgetQuietly])
  // A value with line breaks inside (a key block) cannot live in a one-line field, which drops them: it is kept as pasted, shown as
  // dots, and the field is read-only until Clear. Only the one final line end is dropped, by the Mac, as for any paste.
  const core = trimPastedLineEnd(value)
  const multi = /[\r\n]/.test(core)
  const lines = core.split(/\r\n|\r|\n/).length
  const dots = '•'.repeat(Math.min(Array.from(core).length, 24))
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    setError(null)
    const text = e.clipboardData?.getData('text') ?? ''
    if (!/[\r\n]/.test(trimPastedLineEnd(text))) return // one line: the field takes it as it always did
    e.preventDefault()
    put(text)
    arm()
  }
  const save = async () => {
    const secret = client.secret
    if (busy) return
    if (value === '') return setError('Type or paste it first.')
    // counted in bytes of what is sealed (the whole value, line end included), as the Mac counts: a longer one is said so, never cut and never mistaken for a lost connection
    if (new TextEncoder().encode(value).length > SECRET_VALUE_MAX_BYTES) return setError(SECRET_WORDING.tooLong)
    if (!secret?.available()) return setError(SECRET_WORDING.offline)
    setBusy(true)
    setError(null)
    emptiedByPage.current = false
    try {
      const a = await secret.give(target, value)
      if (a.state === 'saved') {
        forget()
        setError(null)
      } else setError(a.text)
      onAnswer(a)
    } catch (e) {
      // the words of the failure only: the value is not in any error this path makes; if the page emptied the field meanwhile, "still
      // here" would be untrue
      if (emptiedByPage.current) setError(SECRET_WORDING.emptied)
      else setError(e instanceof TalosClientError && e.message ? e.message : SECRET_WORDING.offline)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mt-3 flex flex-col gap-2">
      <div data-no-capture="" className="flex items-stretch gap-2">
        {multi && shown ? (
          <textarea
            id={id}
            data-testid="secret-field"
            readOnly
            value={value}
            rows={Math.min(Math.max(lines, 2), 8)}
            aria-label={`Value for ${target.name}`}
            className="min-w-0 flex-1 resize-none rounded-button border border-line bg-surface-2 px-3 py-2 font-mono text-base text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          />
        ) : (
          <input
            id={id}
            data-testid="secret-field"
            type={shown && !multi ? 'text' : 'password'}
            ref={(el) => {
              inputRef.current = el
              if (el && multi) el.value = dots // set on every render and every remount (Show swaps the field), never as the attribute
            }}
            readOnly={multi}
            onChange={(e) => {
              if (multi) return
              setError(null)
              put(e.target.value)
              arm()
            }}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void save()
            }}
            aria-label={`Value for ${target.name}`}
            placeholder="Paste or type it here"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            // password managers and keyboards: this is not a login for them to remember
            data-1p-ignore=""
            data-lpignore="true"
            data-form-type="other"
            className="min-h-11 min-w-0 flex-1 rounded-button border border-line bg-surface-2 px-3 font-mono text-base text-text placeholder:font-sans placeholder:text-text-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          />
        )}
        <Button
          variant="outline"
          aria-pressed={shown}
          aria-controls={id}
          data-testid="secret-show"
          onClick={() => setShown((s) => !s)}
        >
          {shown ? 'Hide' : 'Show'}
        </Button>
        {multi ? (
          <Button
            variant="outline"
            data-testid="secret-clear"
            onClick={() => {
              setError(null)
              forget()
            }}
          >
            {SECRET_WORDING.clear}
          </Button>
        ) : null}
      </div>
      {multi ? (
        <p data-testid="secret-multi-note" className="m-0 text-xs text-text-2">
          {lines} lines pasted. Clear it to type a shorter one instead.
        </p>
      ) : null}
      {error ? (
        <p role="alert" data-testid="secret-error" className="m-0 text-sm text-danger">
          {macWords(error)}
        </p>
      ) : null}
      {notice}
      <div className="flex gap-2">
        <Button
          variant="outline"
          className="flex-1"
          disabled={secondBusy}
          data-testid="secret-second"
          onClick={() => {
            setError(null)
            forget()
            onSecond()
          }}
        >
          {secondLabel}
        </Button>
        <AnswerButton className="flex-1" aria-busy={busy} data-testid="secret-save" onClick={() => void save()}>
          {SECRET_WORDING.save}
        </AnswerButton>
      </div>
    </div>
  )
}
