// The needs-you card for a Claude Code dialog in a thread session (docs/OPTION-C.md "Needs-you prompts"). The card mirrors the
// dialog: one real button per option, in the order the screen shows them, and a tap is the whole approval. The Mac
// presses the key. This file draws every state of the card (waiting, pressing, answered, nothing pressed, closed, expired).
// The folder, the server and every label come from a repository, so they are plain text with hidden characters shown
// (`dialogVisibleText`: the marker brackets are marked too, so a label cannot print a marker of its own), never markdown and
// never HTML. The bridge writes its sentences with the same function, so they arrive already marked.
import {
  type CardT,
  cardExpiryMs,
  cleanDialogText,
  DIALOG_FOOTNOTE,
  DIALOG_NOTHING_PRESSED_TITLE,
  DIALOG_PRESSING_TEXT,
  DIALOG_TEXT_MAX,
  type DialogTabAnswerT,
  dialogOf,
  dialogVisibleText,
  SIGNIN_CLOSED_TEXT,
  SIGNIN_FOOTNOTE,
  SIGNIN_SENDING_TEXT,
} from '@talos-app/protocol'
import type { ReactNode, Ref } from 'react'
import { hostSteps, useHost } from '../../lib/hostWords.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { cn } from '../../ui/cn.ts'
import { useAnswerDraft } from './answerDrafts.ts'
import { DialogQuestions } from './DialogQuestions.tsx'
import { expiredDialogReasonLine, expiredReasonLine, isExpiredNow } from './logic.ts'
import { SignInFields } from './SignInFields.tsx'
import { formatClock, formatExpiry, revealHidden } from './util.ts'

/** How the Mac joins a screen's rows of text into one line (`PaneSelect.rowBreak`). */
const ROW_BREAK = ' \u23ce '

export type DialogCardProps = {
  card: CardT
  header: ReactNode
  titleId: string
  rootRef: Ref<HTMLElement>
  pulse: boolean
  hash: string
  now: number
  busy: boolean
  error: string | null
  timeZone: string
  /** The rendered hash no longer matches the card the Mac signed. */
  altered: boolean
  /** A tap was sent from this device and the card has not changed yet. */
  decided: boolean
  /** The index of the pressed option, or null for the login card's one button. `text` is the owner's own words, for a question's free-text option only. */
  onChoose: (choice: number | null, text?: string) => void
  /** A sign-in card's Send, with the code from its box. */
  onSignIn: (code: string) => void
  /** A card of several questions: one answer for each, sent together. */
  onAnswers: (answers: DialogTabAnswerT[]) => void
}

const STARTUP_KINDS: readonly string[] = ['trust', 'mcp_consent', 'dev_channels', 'bypass']
/** The answered text of an exit: the option's own label ("No, exit", "Exit") or the bypass line ("Exited: ..."). */
const EXIT_ANSWER = /^\s*(no\b|exit)/i

type Phase = 'waiting' | 'pressing' | 'answered' | 'nothing' | 'failed' | 'closed' | 'expired'

function phaseOf(card: CardT, expired: boolean, decided: boolean): Phase {
  if (card.state === 'expired' || card.resolution?.action === 'expired') return 'expired'
  if (card.state === 'pending') return expired ? 'expired' : decided ? 'pressing' : 'waiting'
  if (card.state === 'resolved') return 'pressing'
  if (card.state === 'superseded') return 'closed'
  if (card.result?.ok) return 'answered'
  return card.result?.ran === false ? 'nothing' : 'failed'
}

export function DialogCard({
  card,
  header,
  titleId,
  rootRef,
  pulse,
  hash,
  now,
  busy,
  error,
  timeZone,
  altered,
  decided,
  onChoose,
  onSignIn,
  onAnswers,
}: DialogCardProps) {
  const host = useHost()
  // by the card and what it asks: another card, or this one with other questions, starts empty
  const [draft, onDraft] = useAnswerDraft(card.id, hash)
  const text = draft.text
  const d = dialogOf(card)
  const phase = phaseOf(card, isExpiredNow(card, now), decided)
  const shell = (children: ReactNode, tone = 'border-warn') => (
    <article
      ref={rootRef}
      aria-labelledby={titleId}
      data-card-id={card.id}
      data-card-state={phase}
      data-card-kind="dialog"
      data-talos-protected=""
      data-payload-hash={hash}
      className={cn('incised rounded-card border bg-surface p-4', tone, pulse && 'ring-2 ring-accent')}
    >
      {header}
      {children}
    </article>
  )
  if (altered)
    return shell(
      <>
        <h3 id={titleId} className="mt-1 text-lg font-medium text-text">
          {revealHidden(card.title)}
        </h3>
        <p role="alert" className="mt-2 text-sm font-medium text-danger">
          ⚠ This card was altered in transit. Don't answer it.
        </p>
      </>,
      'border-danger',
    )
  if (!d)
    return shell(
      <>
        <h3 id={titleId} className="mt-1 text-lg font-medium text-text">
          {revealHidden(card.title)}
        </h3>
        <p className="mt-2 text-sm text-text-2">{hostSteps(host).dialogHere}</p>
      </>,
    )

  // a sign-in presses no key on a pane: it keeps its title, and its own words below
  const signInUrl = d.signin_url
  const title = phase === 'nothing' && signInUrl === undefined ? DIALOG_NOTHING_PRESSED_TITLE : card.title
  const done = phase !== 'waiting' && phase !== 'pressing'
  const result = card.result?.text
  const by = card.resolution?.by
  const when = formatClock(card.result?.at ?? card.resolution?.at ?? '', timeZone)
  // what the card says under the title once it is no longer waiting
  const expiredText = signInUrl === undefined ? hostSteps(host).dialogExpired : SIGNIN_CLOSED_TEXT
  const reasonOf = signInUrl === undefined ? expiredDialogReasonLine : expiredReasonLine
  const reasonLine = phase === 'expired' ? reasonOf(card, host) : null
  // With a reason to show, a prompt's stock sentence would contradict it ("still waiting" after the agent went on). A sign-in's does not.
  const endedText = reasonLine && signInUrl === undefined ? 'Expired.' : expiredText
  const resultText = phase === 'expired' ? endedText : (result ?? '')

  return shell(
    <>
      <h3 id={titleId} className="mt-1 text-lg font-medium text-text">
        {revealHidden(title)}
      </h3>
      {d.subject !== null && phase !== 'nothing' ? (
        <p
          data-testid="dialog-subject"
          // a command or a path is monospace; the usage limit's subject is a sentence (which limit, when it resets), set as words
          className={cn(
            'mt-2 whitespace-pre-wrap rounded-button bg-surface-2 p-2 text-sm text-text [overflow-wrap:anywhere]',
            d.dialog_kind === 'usage_limit' ? 'font-sans' : 'font-mono',
            // a menu is mostly words: they wrap between words, and only a word wider than the card breaks
            d.dialog_kind !== 'usage_limit' && d.dialog_kind !== 'generic_select' && 'break-all',
          )}
        >
          {d.dialog_kind === 'generic_select'
            ? // a menu's rows of text come joined by the Mac's row mark: each is set on its own line, as the screen had them
              d.subject.split(ROW_BREAK).map(dialogVisibleText).join('\n')
            : dialogVisibleText(d.subject)}
        </p>
      ) : null}
      {card.warning && (phase === 'waiting' || phase === 'pressing') ? (
        <p data-testid="dialog-warning" className="mt-2 text-sm font-medium text-warn">
          ⚠ {revealHidden(card.warning)}
        </p>
      ) : null}
      {phase === 'waiting' || phase === 'pressing' ? (
        <p data-testid="dialog-body" className="mt-2 text-sm text-text-2">
          {revealHidden(card.body ?? '')}
        </p>
      ) : null}
      {done && resultText ? (
        <p data-testid="dialog-result" className="mt-2 text-sm text-text [overflow-wrap:anywhere]">
          {revealHidden(resultText)}
        </p>
      ) : null}
      {reasonLine ? (
        <p data-testid="expired-reason" className="mt-1 text-sm text-text-2 [overflow-wrap:anywhere]">
          {revealHidden(reasonLine)}
        </p>
      ) : null}
      {phase === 'answered' ? (
        <p data-testid="dialog-meta" className="mt-1 font-mono text-xs text-text-2">
          {[
            by ? `Answered on ${dialogVisibleText(by)}` : 'Answered',
            when,
            // only a startup question that was not answered Exit or No says the agent is starting: a sign-in, a usage-limit answer,
            // a menu pick, a tool or question on a session already running, and an exit start nothing
            STARTUP_KINDS.includes(d.dialog_kind) && !EXIT_ANSWER.test(result ?? '') ? 'your agent is starting' : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      ) : null}
      {phase === 'pressing' ? (
        <p role="status" aria-live="polite" className="mt-3 text-sm text-text-2">
          {signInUrl === undefined ? DIALOG_PRESSING_TEXT : SIGNIN_SENDING_TEXT}
        </p>
      ) : null}
      {phase === 'waiting' ? (
        <>
          {signInUrl !== undefined ? (
            <SignInFields url={signInUrl} titleId={titleId} busy={busy} onSend={onSignIn} />
          ) : d.questions !== undefined ? (
            <DialogQuestions
              questions={d.questions}
              titleId={titleId}
              busy={busy}
              draft={draft}
              onDraft={onDraft}
              onSend={onAnswers}
            />
          ) : (
            <fieldset
              data-testid="dialog-buttons"
              className="m-0 mt-3 flex min-w-0 flex-wrap items-stretch gap-2 border-0 p-0"
            >
              <legend className="sr-only">Choose an answer</legend>
              {d.dialog_kind === 'login' ? (
                <AnswerButton disabled={busy} onClick={() => onChoose(null)}>
                  {dialogVisibleText(card.primary_label)}
                </AnswerButton>
              ) : (
                d.options.map((label, i) =>
                  i === d.free_text ? (
                    // the question's free-text option: the owner's own words, typed here and sent in the signed answer
                    <form
                      // biome-ignore lint/suspicious/noArrayIndexKey: options are fixed for the life of the card
                      key={i}
                      data-testid="dialog-free-text"
                      className="flex w-full min-w-0 flex-col gap-2"
                      onSubmit={(e) => {
                        e.preventDefault()
                        const words = cleanDialogText(text)
                        if (words !== null && !busy) onChoose(i, words)
                      }}
                    >
                      <label htmlFor={`${titleId}-text`} className="text-sm text-text-2">
                        {dialogVisibleText(label)}
                      </label>
                      <input
                        id={`${titleId}-text`}
                        type="text"
                        value={text}
                        maxLength={DIALOG_TEXT_MAX}
                        autoComplete="off"
                        disabled={busy}
                        aria-invalid={text !== '' && cleanDialogText(text) === null}
                        aria-describedby={`${titleId}-text-hint`}
                        className="min-h-11 min-w-0 rounded-button border border-line bg-surface-2 px-3 py-2 text-base text-text"
                        onChange={(e) => {
                          const words = e.target.value
                          onDraft(() => ({ text: words }))
                        }}
                      />
                      <p id={`${titleId}-text-hint`} className="text-xs text-text-2">
                        {text !== '' && cleanDialogText(text) === null
                          ? 'Use plain text on one line.'
                          : 'Typed to your agent exactly as you write it.'}
                      </p>
                      <AnswerButton type="submit" variant="outline" disabled={busy || cleanDialogText(text) === null}>
                        Send your answer
                      </AnswerButton>
                    </form>
                  ) : (
                    <AnswerButton
                      // the screen order is the identity: two options may read the same
                      // biome-ignore lint/suspicious/noArrayIndexKey: options are fixed for the life of the card
                      key={i}
                      variant="outline"
                      disabled={busy}
                      className="h-auto whitespace-normal py-2 text-left [overflow-wrap:anywhere]"
                      onClick={() => onChoose(i)}
                    >
                      {dialogVisibleText(label)}
                    </AnswerButton>
                  ),
                )
              )}
            </fieldset>
          )}
          {error ? (
            <p role="alert" className="mt-2 text-sm text-danger">
              {error}
            </p>
          ) : null}
          <p data-testid="dialog-footnote" className="mt-3 text-xs text-text-2">
            {signInUrl === undefined ? DIALOG_FOOTNOTE : SIGNIN_FOOTNOTE}
          </p>
          <p className="mt-1 font-mono text-xs text-text-2" data-testid="card-expiry">
            Expires {formatExpiry(new Date(cardExpiryMs(card)).toISOString(), timeZone, now)} if nobody answers
          </p>
        </>
      ) : null}
    </>,
    phase === 'waiting' || phase === 'pressing' ? 'border-warn' : 'border-line',
  )
}
