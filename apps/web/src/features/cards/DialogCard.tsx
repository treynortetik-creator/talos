// The needs-you card for a Claude Code dialog in a thread session (docs/OPTION-C.md "Needs-you prompts"). The card mirrors the
// dialog: one real button per option, in the order the screen shows them, and a tap is the whole approval. The Mac
// presses the key. This file draws every state of the card (waiting, pressing, answered, nothing pressed, closed, expired).
// The folder, the server and every label come from a repository, so they are plain text with hidden characters shown
// (`dialogVisibleText`: the marker brackets are marked too, so a label cannot print a marker of its own), never markdown and
// never HTML. The bridge writes its sentences with the same function, so they arrive already marked.
import {
  ASK_FILES_FEATURE,
  type AttachmentRefT,
  askTakesFiles,
  type CardT,
  cardExpiryMs,
  DIALOG_ANSWERING_TEXT,
  DIALOG_FOOTNOTE,
  DIALOG_NOTHING_PRESSED_TITLE,
  DIALOG_PRESSING_TEXT,
  type DialogCardPayloadT,
  type DialogTabAnswerT,
  dialogAnswerText,
  dialogOf,
  dialogShownLabel,
  dialogVisibleText,
  isChromeImportDialog,
  SIGNIN_CLOSED_TEXT,
  SIGNIN_FOOTNOTE,
  SIGNIN_SENDING_TEXT,
} from '@talos-app/protocol'
import { type ReactNode, type Ref, useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { hostSteps, useHost } from '../../lib/hostWords.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { cn } from '../../ui/cn.ts'
import { useAnswerDraft } from './answerDrafts.ts'
import { DialogQuestions } from './DialogQuestions.tsx'
import {
  answeredInClaude,
  awaitingConfirmation,
  expiredDialogReasonLine,
  expiredReasonLine,
  isExpiredNow,
  WAITING_FOR_MAC,
} from './logic.ts'
import { OwnAnswer } from './QuestionFiles.tsx'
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
  error: ReactNode
  /** The rendered hash no longer matches the card the Mac signed. */
  altered: boolean
  /** A tap was sent from this device and the card has not changed yet. */
  decided: boolean
  /** The index of the pressed option, or null for the login card's one button. `text` and `files` are the owner's own answer, for a question's free-text option only. */
  onChoose: (choice: number | null, text?: string, files?: AttachmentRefT[]) => void
  /** A sign-in card's Send, with the code from its box. */
  onSignIn: (code: string) => void
  /** A card of several questions: one answer for each, sent together. */
  onAnswers: (answers: DialogTabAnswerT[]) => void
}

const STARTUP_KINDS: readonly string[] = ['trust', 'mcp_consent', 'dev_channels', 'bypass']
/** The answered text of an exit: the option's own label ("No, exit", "Exit") or the bypass line ("Exited: ..."). */
const EXIT_ANSWER = /^\s*(no\b|exit)/i

/**
 * The folded line of an answered card, without its time. "You answered: X" only when the result IS the answer: the words the bridge
 * writes for one of this card's own buttons. A sign-in, the usage limit and the Chrome import say what came of the tap instead, so
 * their result stands alone, as does any result that is none of the buttons. A question whose result does not name the answer (it
 * was sent, several were, or it was the owner's own words) still says that it was answered.
 */
function foldedWords(d: DialogCardPayloadT, result: string): string {
  const importCard = isChromeImportDialog(d.dialog_id)
  const saysOutcome = d.dialog_kind === 'login' || d.dialog_kind === 'usage_limit' || importCard
  const named =
    !saysOutcome &&
    d.options.some(
      // an older Mac wrote the screen's own words
      (o, i) =>
        i !== d.free_text && [dialogAnswerText(d.dialog_kind, d.subject, o), dialogVisibleText(o)].includes(result),
    )
  const words = revealHidden(result.replace(/\.$/, ''))
  if (named) return `You answered: ${words}`
  return words === '' || (d.dialog_kind === 'agent_question' && !importCard) ? 'You answered' : words
}

type Phase = 'waiting' | 'pressing' | 'answered' | 'nothing' | 'failed' | 'closed' | 'expired'

function phaseOf(card: CardT, expired: boolean, decided: boolean): Phase {
  if (card.state === 'expired' || card.resolution?.action === 'expired') return 'expired'
  if (card.state === 'pending') return expired ? 'expired' : decided ? 'pressing' : 'waiting'
  if (card.state === 'resolved') return 'pressing'
  if (card.state === 'superseded') return 'closed'
  if (card.result?.ok) return 'answered'
  return card.result?.ran === false ? 'nothing' : 'failed'
}

/** Whether the card has folded to its one answered line. */
export const dialogFolded = (card: CardT): boolean =>
  dialogOf(card) !== null && phaseOf(card, false, false) === 'answered'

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
  const [expanded, setExpanded] = useState(false)
  // an older relay refuses an answer with files whole; whether the Mac takes them, the card says (askTakesFiles)
  const filesOffered = useTalos((s) => s.relayFeatures.includes(ASK_FILES_FEATURE))
  const d = dialogOf(card)
  const phase = phaseOf(card, isExpiredNow(card, now), decided)
  const shell = (children: ReactNode, tone = 'border-warn', folded = false) => (
    <article
      ref={rootRef}
      aria-labelledby={titleId}
      data-card-id={card.id}
      data-card-state={phase}
      data-card-kind="dialog"
      data-talos-protected=""
      data-payload-hash={hash}
      className={cn(
        'incised rounded-card border bg-surface',
        folded ? 'p-3' : 'p-4',
        tone,
        pulse && 'ring-2 ring-accent',
      )}
    >
      {folded ? null : header}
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
  const when = formatClock(card.result?.at ?? card.resolution?.at ?? '')
  // what the card says under the title once it is no longer waiting
  const expiredText = signInUrl === undefined ? hostSteps(host).dialogExpired : SIGNIN_CLOSED_TEXT
  const reasonOf = signInUrl === undefined ? expiredDialogReasonLine : expiredReasonLine
  const reasonLine = phase === 'expired' ? reasonOf(card, host) : null
  // With a reason to show, a prompt's stock sentence would contradict it ("still waiting" after the agent went on). A sign-in's does not.
  const endedText = answeredInClaude(card) ?? (reasonLine && signInUrl === undefined ? 'Expired.' : expiredText)
  const resultText = phase === 'expired' ? endedText : (result ?? '')

  // an answered card folds to one line, like every other decided card (CardView's collapsed line); a tap opens the rest
  const answered = phase === 'answered'
  const inWords = d.dialog_kind === 'usage_limit' || d.dialog_kind === 'agent_question'
  const details = (
    <>
      <h3 id={answered ? undefined : titleId} className="mt-1 text-lg font-medium text-text">
        {revealHidden(title)}
      </h3>
      {d.subject !== null && phase !== 'nothing' ? (
        <p
          data-testid="dialog-subject"
          // a command or a path is monospace; the usage limit's subject (which limit, when it resets) and a question are sentences, set as words
          className={cn(
            'mt-2 whitespace-pre-wrap rounded-button bg-surface-2 p-2 text-sm text-text [overflow-wrap:anywhere]',
            inWords ? 'font-sans' : 'font-mono',
            // a menu is mostly words: they wrap between words, and only a word wider than the card breaks
            !inWords && d.dialog_kind !== 'generic_select' && 'break-all',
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
      {/* a question says it all itself: its title, the question and the choices */}
      {(phase === 'waiting' || phase === 'pressing') && d.dialog_kind !== 'agent_question' ? (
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
          {!decided && awaitingConfirmation(card)
            ? WAITING_FOR_MAC
            : signInUrl !== undefined
              ? SIGNIN_SENDING_TEXT
              : d.dialog_kind === 'agent_question'
                ? DIALOG_ANSWERING_TEXT
                : DIALOG_PRESSING_TEXT}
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
                    // the question's free-text option: the owner's own words and files, sent in the signed answer
                    <OwnAnswer
                      // biome-ignore lint/suspicious/noArrayIndexKey: options are fixed for the life of the card
                      key={i}
                      cardId={card.id}
                      label={dialogVisibleText(label)}
                      titleId={titleId}
                      text={text}
                      onText={(words) => onDraft(() => ({ text: words }))}
                      busy={busy}
                      takesFiles={filesOffered && askTakesFiles(d)}
                      onSend={(words, files) => onChoose(i, words, files)}
                    />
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
                      {dialogShownLabel(d.dialog_kind, label)}
                    </AnswerButton>
                  ),
                )
              )}
            </fieldset>
          )}
          {error ? (
            <div role="alert" className="mt-2 text-sm text-danger">
              {error}
            </div>
          ) : null}
          {d.dialog_kind === 'agent_question' ? null : (
            <p data-testid="dialog-footnote" className="mt-3 text-xs text-text-2">
              {signInUrl === undefined ? DIALOG_FOOTNOTE : SIGNIN_FOOTNOTE}
            </p>
          )}
          <p className="mt-1 font-mono text-xs text-text-2" data-testid="card-expiry">
            Expires {formatExpiry(new Date(cardExpiryMs(card)).toISOString(), now)} if nobody answers
          </p>
        </>
      ) : null}
    </>
  )
  if (answered) {
    return shell(
      <>
        <button
          type="button"
          className="flex min-h-11 w-full items-center gap-2 text-left"
          data-card-status=""
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {/* one line high: a title with under 6rem left wraps to a second line, which is cut off, instead of showing one letter */}
          <span className="flex h-[1lh] min-w-0 flex-1 flex-wrap gap-x-2 overflow-hidden text-sm">
            <span data-testid="collapse-line" className="flex min-w-0 max-w-full text-text" aria-live="polite">
              <span className="truncate">{foldedWords(d, result ?? '')}</span>
              {when ? <span className="shrink-0 whitespace-pre">{`, ${when}`}</span> : null}
            </span>
            <span id={titleId} className="min-w-0 flex-1 basis-24 truncate text-text-2">
              {revealHidden(title)}
            </span>
          </span>
        </button>
        {expanded ? (
          <div className="mt-2 border-t border-line pt-2">
            {header}
            {details}
          </div>
        ) : null}
      </>,
      'border-line',
      true,
    )
  }
  return shell(details, phase === 'waiting' || phase === 'pressing' ? 'border-warn' : 'border-line')
}
