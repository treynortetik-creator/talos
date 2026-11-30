// Several questions at once (the agent's AskUserQuestion, which Claude Code shows as tabs): every question on one card, each with its options and a text
// box for its free-text one, and one button that sends all the answers in ONE signed frame. Nothing is sent until every question has an answer.
import {
  cleanDialogText,
  DIALOG_TABS_SEND_LABEL,
  DIALOG_TEXT_MAX,
  type DialogQuestionT,
  type DialogTabAnswerT,
  dialogTabTextProblem,
  dialogVisibleText,
} from '@talos-app/protocol'
import { useState } from 'react'
import { Button } from '../../ui/index.ts'

export type DialogQuestionsProps = {
  questions: readonly DialogQuestionT[]
  /** Ties the radios and the boxes to this card. */
  titleId: string
  busy: boolean
  onSend: (answers: DialogTabAnswerT[]) => void
}

/** What the box says under words it will not send. */
export const DIALOG_TEXT_REFUSED = {
  plain: 'Use plain text on one line.',
  row: 'The Mac could not tell this from one of the choices. Pick the choice, or word it another way.',
  wide: 'Too long for the Mac\u2019s screen. Make it shorter.',
} as const

function refusal(q: DialogQuestionT, text: string): string | null {
  if (text.trim() === '') return null
  const words = cleanDialogText(text)
  if (words === null) return DIALOG_TEXT_REFUSED.plain
  const problem = dialogTabTextProblem(q, words)
  return problem === null ? null : DIALOG_TEXT_REFUSED[problem]
}

/** What question `q` would send for the picked option and the typed words, or null while it is not answered. */
function answerFor(q: DialogQuestionT, choice: number | undefined, text: string): DialogTabAnswerT | null {
  if (choice === undefined) return null
  if (choice !== q.free_text) return { choice }
  const words = cleanDialogText(text)
  return words === null || dialogTabTextProblem(q, words) !== null ? null : { choice, text: words }
}

export function DialogQuestions({ questions, titleId, busy, onSend }: DialogQuestionsProps) {
  const [picked, setPicked] = useState<Record<number, number>>({})
  const [texts, setTexts] = useState<Record<number, string>>({})
  const answers = questions.map((q, i) => answerFor(q, picked[i], texts[i] ?? ''))
  const ready = answers.every((a) => a !== null)

  return (
    <form
      data-testid="dialog-questions"
      className="mt-3 flex min-w-0 flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready && !busy) onSend(answers as DialogTabAnswerT[])
      }}
    >
      {questions.map((q, i) => {
        const text = texts[i] ?? ''
        const wrong = refusal(q, text)
        const boxId = `${titleId}-q${i}-text`
        return (
          <fieldset
            // the order on the screen is the identity of a question: it never changes for the life of the card
            // biome-ignore lint/suspicious/noArrayIndexKey: questions are fixed for the life of the card
            key={i}
            className="m-0 min-w-0 rounded-button border border-line p-3"
          >
            <legend className="px-1 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">
              {dialogVisibleText(q.header)}
            </legend>
            <p className="text-sm text-text [overflow-wrap:anywhere]">{dialogVisibleText(q.question)}</p>
            <div className="mt-2 flex min-w-0 flex-col gap-1">
              {q.options.map((label, j) => (
                <label
                  // two options may read the same
                  // biome-ignore lint/suspicious/noArrayIndexKey: options are fixed for the life of the card
                  key={j}
                  className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 rounded-button bg-surface-2 px-3 py-2 text-sm text-text has-[:checked]:ring-2 has-[:checked]:ring-accent"
                >
                  <input
                    type="radio"
                    name={`${titleId}-q${i}`}
                    checked={picked[i] === j}
                    disabled={busy}
                    className="size-4 shrink-0 accent-accent"
                    onChange={() => setPicked((p) => ({ ...p, [i]: j }))}
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{dialogVisibleText(label)}</span>
                </label>
              ))}
            </div>
            {q.free_text !== undefined && picked[i] === q.free_text ? (
              <div className="mt-2 flex min-w-0 flex-col gap-1">
                <label htmlFor={boxId} className="sr-only">
                  Your answer to: {dialogVisibleText(q.question)}
                </label>
                <input
                  id={boxId}
                  type="text"
                  value={text}
                  maxLength={DIALOG_TEXT_MAX}
                  autoComplete="off"
                  disabled={busy}
                  aria-invalid={wrong !== null}
                  aria-describedby={`${boxId}-hint`}
                  className="min-h-11 min-w-0 rounded-button border border-line bg-surface-2 px-3 py-2 text-base text-text"
                  onChange={(e) => setTexts((t) => ({ ...t, [i]: e.target.value }))}
                />
                <p id={`${boxId}-hint`} className="text-xs text-text-2">
                  {wrong ?? 'Typed to your agent exactly as you write it.'}
                </p>
              </div>
            ) : null}
          </fieldset>
        )
      })}
      <Button type="submit" disabled={busy || !ready}>
        {DIALOG_TABS_SEND_LABEL}
      </Button>
    </form>
  )
}
