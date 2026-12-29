// The idle screen of the Terminal route in a browser and in the iPhone app: the picker, then the two FIXED cards, "Watch your agent's
// terminal" (read-only), "Type into your agent's terminal" and, when the Mac lists term-shell/1, "Open a shell on your Mac". They are app UI. Nothing an agent writes can make, fill in or point at
// one: there is no agent card, no deep link and no notification button that opens either, and one tap is one session. Typing is never
// an upgrade of a view in place: it is its own card and its own tap (a new `term.open`).

import { forwardRef, useState } from 'react'
import { Button } from '../../../ui/button.tsx'
import { cn } from '../../../ui/cn.ts'
import { TERM_WORDS } from './words.ts'

export type Target = { id: string; name: string }

type CardProps = {
  testId: string
  titleId: string
  title: string
  line: string
  button: string
  buttonId: string
  disabled: boolean
  onTap: () => void
}
const OneCard = forwardRef<HTMLButtonElement, CardProps>(function OneCard(p, ref) {
  return (
    <section
      data-testid={p.testId}
      aria-labelledby={p.titleId}
      className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4"
    >
      <h2 id={p.titleId} className="text-md font-semibold text-text">
        {p.title}
      </h2>
      <p className="text-md text-text-2">{p.line}</p>
      <Button
        ref={ref}
        data-testid={p.buttonId}
        onClick={p.onTap}
        aria-disabled={p.disabled}
        className={cn(p.disabled && 'opacity-50')}
      >
        {p.button}
      </Button>
    </section>
  )
})

export const TermCards = forwardRef<
  HTMLButtonElement,
  {
    targets: Target[]
    words: string | null
    unavailable: string | null
    typeUnavailable: string | null
    /** The shell card is drawn only when the Mac lists term-shell/1 (`shellListed`); `shellUnavailable` is why it cannot be used now. */
    shellListed: boolean
    shellUnavailable: string | null
    onStart: (target: string, tier: 'view' | 'type' | 'shell') => void
    again: boolean
  }
>(function TermCards(
  { targets, words, unavailable, typeUnavailable, shellListed, shellUnavailable, onStart, again },
  typeButton,
) {
  const [target, setTarget] = useState('main')
  const chosen = targets.some((t) => t.id === target) ? target : 'main'
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-4 p-6">
      {words && (
        <p role="status" data-testid="terminal-ended" className="text-md text-text">
          {words}
        </p>
      )}
      {targets.length > 1 && (
        <label className="flex flex-col gap-1 text-sm text-text-2">
          {TERM_WORDS.pickerLabel}
          <select
            data-testid="terminal-target"
            value={chosen}
            onChange={(e) => setTarget(e.target.value)}
            className="min-h-11 rounded-button border border-line bg-surface px-3 text-md text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            {targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <OneCard
        testId="terminal-card"
        titleId="remote-term-title"
        title={TERM_WORDS.cardTitle}
        line={TERM_WORDS.cardLine}
        button={again ? TERM_WORDS.watchAgain : TERM_WORDS.watch}
        buttonId="terminal-watch"
        disabled={unavailable !== null}
        onTap={() => onStart(chosen, 'view')}
      />
      {unavailable && (
        <p data-testid="terminal-unavailable" className="text-sm text-text-2">
          {unavailable}
        </p>
      )}
      <OneCard
        ref={typeButton}
        testId="terminal-card-type"
        titleId="remote-term-type-title"
        title={TERM_WORDS.typeCardTitle}
        line={TERM_WORDS.typeCardLine}
        button={TERM_WORDS.open}
        buttonId="terminal-open-type"
        disabled={typeUnavailable !== null}
        onTap={() => onStart(chosen, 'type')}
      />
      {typeUnavailable && typeUnavailable !== unavailable && (
        <p data-testid="terminal-type-unavailable" className="text-sm text-text-2">
          {typeUnavailable}
        </p>
      )}
      {shellListed && (
        <>
          <OneCard
            testId="terminal-card-shell"
            titleId="remote-term-shell-title"
            title={TERM_WORDS.shellCardTitle}
            line={TERM_WORDS.shellCardLine}
            button={TERM_WORDS.openShell}
            buttonId="terminal-open-shell"
            disabled={shellUnavailable !== null}
            // a shell has no target: the picker does not apply
            onTap={() => onStart('shell', 'shell')}
          />
          {shellUnavailable && shellUnavailable !== unavailable && shellUnavailable !== typeUnavailable && (
            <p data-testid="terminal-shell-unavailable" className="text-sm text-text-2">
              {shellUnavailable}
            </p>
          )}
        </>
      )}
    </div>
  )
})
