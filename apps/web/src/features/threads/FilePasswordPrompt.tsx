// Ported from t3code apps/web/src/components/files/FilePasswordPrompt.tsx, commit 0404f700e, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import { useEffect, useId, useRef } from 'react'
import { Button } from '../../ui/button.tsx'
import { Input } from '../../ui/input.tsx'

/**
 * Asks for a file's password. It lives only in the field, which is emptied on Unlock: never in the store, a draft, the URL or a log
 * line. The field has no `name`, so no form can send it.
 */
export function FilePasswordPrompt({
  incorrect,
  onSubmit,
}: {
  incorrect: boolean
  onSubmit: (password: string) => void
}) {
  const field = useRef<HTMLInputElement>(null)
  const status = useId()
  // after a wrong password the field is back, ready to type in again
  useEffect(() => {
    if (incorrect) field.current?.focus()
  }, [incorrect])
  return (
    <form
      data-no-capture=""
      className="flex flex-col items-center justify-center gap-3 p-4"
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        const input = field.current
        const password = input?.value
        if (!input || !password) return
        input.value = ''
        onSubmit(password)
      }}
    >
      <p id={status} role={incorrect ? 'alert' : 'status'} className="m-0 text-sm text-text">
        {incorrect ? 'Incorrect password. Try again.' : 'This file requires a password.'}
      </p>
      <div className="flex w-full max-w-xs gap-2">
        <Input
          ref={field}
          type="password"
          aria-label="File password"
          aria-describedby={status}
          autoComplete="off"
          // password managers: this is not a login for them to remember
          data-1p-ignore=""
          data-lpignore="true"
          data-form-type="other"
          className="min-w-0 flex-1"
          required
        />
        <Button type="submit">Unlock</Button>
      </div>
    </form>
  )
}
