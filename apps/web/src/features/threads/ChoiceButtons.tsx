// Tap-to-answer: the short answers an agent offers under a message that ends in a question (protocol `Message.choices`), plus
// Other. A tap sends the choice as the owner's own message through the client's normal signed send (queued while offline), with
// `reply_to` the agent's message. Each choice is drawn as text, never as markdown, a link or HTML.

import { type MessageT, VOICE_FOLLOW_UP_FAILED_TEXT } from '@talos-app/protocol'
import { useRef } from 'react'
import { create } from 'zustand'
import { useTalosClient } from '../../lib/client.ts'
import { replyExcerpt } from '../../lib/replyExcerpt.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { Button } from '../../ui/button.tsx'
import { useComposerStore } from '../composer/composerStore.ts'

/**
 * What the bridge sends after a message it was asked to speak: a file message, `reply_to` that message, carrying only
 * voice-reply audio, or the fixed line that says the audio could not be delivered.
 */
const isSpokenFollowUp = (m: MessageT): m is MessageT & { reply_to: string } =>
  m.author === 'agent' &&
  m.reply_to !== undefined &&
  (m.kind === 'file'
    ? m.attachments.length > 0 && m.attachments.every((a) => a.role === 'voice_reply')
    : m.kind === 'text' && m.text === VOICE_FOLLOW_UP_FAILED_TEXT)

const isQuestion = (m: MessageT): boolean =>
  m.author === 'agent' && m.kind === 'text' && !!m.choices && m.choices.length > 0

/**
 * The messages whose choices may be shown, oldest first: the questions nobody has answered (`reply_to` answers one) and
 * nothing after them has retired. One pass, oldest to newest, so a row only ever retires the questions before it:
 * - a system row, another question and the owner's answer to a question retire nothing;
 * - nor does what the agent sends straight after an answer (text, card, file, app view): it nearly always replies to one;
 * - the spoken follow-up of a question or of such a reply retires nothing; one of any other message does;
 * - every other row retires them: a typed message (also one that quotes something that is not a question), an agent message
 *   that follows no answer, an event.
 */
export function answerableChoicesIds(messages: readonly MessageT[]): string[] {
  const questions = new Set(messages.filter(isQuestion).map((m) => m.id))
  const isAnswer = (m: MessageT) => m.author === 'owner' && m.reply_to !== undefined && questions.has(m.reply_to)
  const answered = new Set(messages.filter(isAnswer).map((m) => m.reply_to))
  let open: string[] = []
  let afterAnswer = false
  const current = new Set<string>() // questions and replies to answers since the last row that retired them all
  for (const m of messages) {
    if (m.author === 'system') continue
    if (isSpokenFollowUp(m)) {
      if (!current.has(m.reply_to)) open = []
    } else if (isQuestion(m)) {
      current.add(m.id)
      open.push(m.id)
      afterAnswer = false
    } else if (isAnswer(m)) {
      afterAnswer = true
    } else if (afterAnswer && (m.author === 'agent' || m.kind === 'app')) {
      current.add(m.id)
    } else {
      open = []
      current.clear()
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

  const pick = async (choice: string) => {
    if (sending.current) return
    sending.current = true
    markTap(m.id, false)
    try {
      await client.sendMessage({ threadId: m.thread_id, text: choice, replyTo: m.id })
      // the owner's message answers this question, so these go; the guard stays on until then
    } catch {
      sending.current = false
      markTap(m.id, true)
    }
  }
  const other = () => {
    const excerpt = excerptOf(m.text ?? '', m.format)
    useComposerStore.getState().setReplyTo(m.thread_id, { id: m.id, author: 'agent', excerpt })
    document.querySelector<HTMLTextAreaElement>('[data-testid="composer"] textarea')?.focus()
  }
  return (
    <div className="mt-2" data-testid="msg-choices">
      <div className="flex flex-wrap gap-2">
        {choices.map((c) => (
          <AnswerButton key={c} variant="outline" onClick={() => void pick(c)} data-testid="msg-choice">
            <span className="[overflow-wrap:anywhere]">{c}</span>
          </AnswerButton>
        ))}
        <Button variant="ghost" onClick={other} data-testid="msg-choice-other">
          Other
        </Button>
      </div>
      {failed && (
        <p role="alert" className="m-0 mt-1 text-sm text-text-2" data-testid="msg-choice-error">
          Couldn't send that. Tap it again.
        </p>
      )}
    </div>
  )
}
