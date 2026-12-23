// The waiting part of a sign-in card: Claude's sign-in link, one box for the code Claude shows, and Send (protocol signin-card.ts).
// The code goes into the card's signed edit and nowhere else.

import { cleanSignInCode, SIGNIN_CODE_MAX } from '@talos-app/protocol'
import { useState } from 'react'
import { AnswerButton } from '../../ui/AnswerButton.tsx'

export function SignInFields({
  url,
  titleId,
  busy,
  onSend,
}: {
  /** Already held to Claude's own hosts by the card's payload (dialogOf). */
  url: string
  titleId: string
  busy: boolean
  onSend: (code: string) => void
}) {
  const [text, setText] = useState('')
  const code = cleanSignInCode(text)
  const wrong = text.trim() !== '' && code === null
  // the button sends on its own click: the Mac app's guard (ProtectedInputScript.swift) cancels the submit that would follow
  const send = () => {
    if (code !== null && !busy) onSend(code)
  }
  return (
    <>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="mt-3 inline-flex min-h-11 items-center rounded-button border border-line px-4 text-sm font-medium text-text underline"
      >
        Open the sign-in page
      </a>
      <p className="mt-1 font-mono text-xs text-text-2">{new URL(url).hostname}</p>
      <form
        data-testid="signin-form"
        className="mt-3 flex min-w-0 flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          send()
        }}
      >
        <label htmlFor={`${titleId}-code`} className="text-sm text-text-2">
          Sign-in code
        </label>
        <input
          id={`${titleId}-code`}
          type="text"
          value={text}
          // room for the spaces and line break a paste can bring around it
          maxLength={SIGNIN_CODE_MAX + 8}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          disabled={busy}
          aria-invalid={wrong}
          aria-describedby={wrong ? `${titleId}-code-hint` : undefined}
          className="min-h-11 min-w-0 rounded-button border border-line bg-surface-2 px-3 py-2 font-mono text-base text-text"
          onChange={(e) => setText(e.target.value)}
        />
        {wrong ? (
          <p id={`${titleId}-code-hint`} className="text-xs text-text-2">
            A code is one piece with no spaces. Copy it again.
          </p>
        ) : null}
        <AnswerButton
          type="submit"
          disabled={busy || code === null}
          onClick={(e) => {
            e.preventDefault()
            send()
          }}
        >
          Send
        </AnswerButton>
      </form>
    </>
  )
}
