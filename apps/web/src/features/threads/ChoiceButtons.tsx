// Tap-to-answer: the short answers an agent offers under a message that ends in a question (protocol `Message.choices`), plus
// Other. A tap sends the choice as the owner's own message through the client's normal signed send (queued while offline), with
// `reply_to` the agent's message. Each choice is drawn as text, never as markdown, a link or HTML.

import {
  isKnownSummary,
  isProjectOffer,
  isSpokenFollowUp,
  type MessageT,
  START_PROJECT,
  STOP_HERE,
} from '@talos-app/protocol'
import { useRef } from 'react'
import { useNavigate } from 'react-router'
import { create } from 'zustand'
import { useTalosClient } from '../../lib/client.ts'
import { isOldCard } from '../../lib/historyPlace.ts'
import { replyExcerpt } from '../../lib/replyExcerpt.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { Button } from '../../ui/button.tsx'
import { IconBook } from '../../ui/icons.tsx'
import { useComposerStore } from '../composer/composerStore.ts'
import { NEW_PROJECT_PATH } from './newThread.ts'

const isQuestion = (m: MessageT): boolean =>
  m.author === 'agent' && m.kind === 'text' && !!m.choices && m.choices.length > 0

/**
 * The messages whose choices may be shown, oldest first: the questions nobody has answered (`reply_to` answers one) and
 * nothing after them has retired. One pass, oldest to newest, so a row only ever retires the questions before it:
 * - a system row, another question and the owner's answer to a question retire nothing;
 * - nor does what the agent sends straight after an answer (text, card, file, app view): it nearly always replies to one;
 * - nor does a spoken follow-up: it belongs to its text, and may come after a newer question;
 * - every other row retires them: a typed message (also one that quotes something that is not a question), an agent message
 *   that follows no answer, an event.
 */
export function answerableChoicesIds(messages: readonly MessageT[]): string[] {
  const questions = new Set(messages.filter(isQuestion).map((m) => m.id))
  const isAnswer = (m: MessageT) => m.author === 'owner' && m.reply_to !== undefined && questions.has(m.reply_to)
  const answered = new Set(messages.filter(isAnswer).map((m) => m.reply_to))
  let open: string[] = []
  let afterAnswer = false
  for (const m of messages) {
    if (m.author === 'system' || isSpokenFollowUp(m) || isOldCard(m)) continue
    if (isQuestion(m)) {
      open.push(m.id)
      afterAnswer = false
    } else if (isAnswer(m)) {
      afterAnswer = true
    } else if (!afterAnswer || (m.author !== 'agent' && m.kind !== 'app')) {
      open = []
      afterAnswer = false
    }
  }
  return open.filter((id) => !answered.has(id))
}

/**
 * The agent messages whose last tap failed to send. Kept here, not in the buttons: a send that cannot be queued takes the
 * owner's row back out, the buttons return as a fresh mount, and they must come back with their line.
 */
const useFailedTaps = create<{ failed: Record<string, true> }>(() => ({ failed: {} }))
const markTap = (id: string, failed: boolean) =>
  useFailedTaps.setState((s) => {
    const { [id]: _gone, ...rest } = s.failed
    return { failed: failed ? { ...rest, [id]: true } : rest }
  })
/** For tests: forget every failed tap. */
export const resetFailedTaps = () => useFailedTaps.setState({ failed: {} })

/**
 * The messages whose buttons show: `answerableChoicesIds`, but only once this thread has caught up with the relay (online, and
 * the first `ready` of this run seen). A cached snapshot may hold a question that was already answered on another device.
 */
export const shownChoicesIds = (messages: readonly MessageT[], caughtUp: boolean): string[] =>
  caughtUp ? answerableChoicesIds(messages) : []

const excerptOf = replyExcerpt

export function ChoiceButtons({ m }: { m: MessageT }) {
  const client = useTalosClient()
  const sending = useRef(false) // a second tap before the first settles sends nothing
  const failed = useFailedTaps((s) => s.failed[m.id] === true)
  const choices = Array.isArray(m.choices) ? m.choices : []
  if (choices.length === 0) return null

  const pick = async (choice: string): Promise<boolean> => {
    if (sending.current) return false
    sending.current = true
    markTap(m.id, false)
    try {
      await client.sendMessage({ threadId: m.thread_id, text: choice, replyTo: m.id })
      // the owner's message answers this question, so these go; the guard stays on until then
      return true
    } catch {
      sending.current = false
      markTap(m.id, true)
      return false
    }
  }
  const summary = isKnownSummary(m)
  const stops = choices.at(-1) === STOP_HERE // a question of the setup interview
  const offer = isProjectOffer(m)
  const size = stops || summary || offer ? 'text-base' : undefined
  const answers = stops ? choices.slice(0, -1) : choices
  const other = () => {
    const excerpt = excerptOf(m.text ?? '', m.format)
    useComposerStore.getState().setReplyTo(m.thread_id, { id: m.id, author: 'agent', excerpt })
    document.querySelector<HTMLTextAreaElement>('[data-testid="composer"] textarea')?.focus()
  }
  return (
    <div className="mt-2" data-testid="msg-choices">
      <div className="flex flex-wrap gap-2">
        {offer ? (
          <ProjectButton onPick={() => pick(START_PROJECT)} />
        ) : (
          answers.map((c, i) => (
            <AnswerButton
              key={c}
              variant={summary && i === 0 ? 'primary' : 'outline'}
              className={size}
              onClick={() => void pick(c)}
              data-testid="msg-choice"
            >
              <span className="[overflow-wrap:anywhere]">{c}</span>
            </AnswerButton>
          ))
        )}
        {summary || offer || answers.length === 0 ? null : (
          <Button variant={stops ? 'outline' : 'ghost'} className={size} onClick={other} data-testid="msg-choice-other">
            {stops ? 'Something else' : 'Other'}
          </Button>
        )}
      </div>
      {stops && (
        <AnswerButton
          variant="ghost"
          className="mt-1 px-0 text-base text-text-2"
          onClick={() => void pick(STOP_HERE)}
          data-testid="msg-choice"
        >
          {STOP_HERE}
        </AnswerButton>
      )}
      {summary && (
        <p className="m-0 mt-3 flex items-center gap-2 text-sm text-text-2">
          <IconBook width={16} height={16} />
          You find it any time in Memory.
        </p>
      )}
      {failed && (
        <p role="alert" className="m-0 mt-1 text-sm text-text-2" data-testid="msg-choice-error">
          Couldn't send that. Tap it again.
        </p>
      )}
    </div>
  )
}

/** The project after the interview (the person chose Both): the answer goes out, and the screen for a new project opens. */
function ProjectButton({ onPick }: { onPick: () => Promise<boolean> }) {
  const navigate = useNavigate()
  return (
    <AnswerButton
      className="text-base"
      onClick={async () => {
        if (await onPick()) navigate(NEW_PROJECT_PATH)
      }}
      data-testid="msg-choice"
    >
      {START_PROJECT}
    </AnswerButton>
  )
}
