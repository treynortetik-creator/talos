// Tap-to-answer: the short answers an agent offers under a message that ends in a question (protocol `Message.choices`), plus
// Other. A tap sends the choice as the owner's own message through the client's normal signed send (queued while offline), with
// `reply_to` the agent's message. Each choice is drawn as text, never as markdown, a link or HTML.
import type { MessageT } from '@talos-app/protocol'
import { useRef } from 'react'
import { create } from 'zustand'
import { useTalosClient } from '../../lib/client.ts'
import { Button } from '../../ui/button.tsx'
import { useComposerStore } from '../composer/composerStore.ts'

/** The agent's spoken copy of a message: a file message, `reply_to` that message, carrying only voice-reply audio. */
const isVoiceCopy = (m: MessageT): boolean =>
  m.author === 'agent' &&
  m.kind === 'file' &&
  m.reply_to !== undefined &&
  m.attachments.length > 0 &&
  m.attachments.every((a) => a.role === 'voice_reply')

/**
 * The message whose choices may be shown: the newest one that is not a system row, when the agent wrote it and it offers some.
 * The question's own spoken copy (sent after it) is skipped; audio for any other message still counts as a later message.
 */
export function answerableChoicesId(messages: readonly MessageT[]): string | undefined {
  const spokenFor: string[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as MessageT
    if (m.author === 'system') continue
    if (isVoiceCopy(m)) {
      spokenFor.push(m.reply_to as string)
      continue
    }
    if (spokenFor.some((id) => id !== m.id)) return undefined
    return m.author === 'agent' && m.kind === 'text' && m.choices && m.choices.length > 0 ? m.id : undefined
  }
  return undefined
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
 * The message whose buttons show: `answerableChoicesId`, but only once this thread has caught up with the relay (online, and the
 * first `ready` of this run seen). A cached snapshot may hold a question that was already answered on another device.
 */
export const shownChoicesId = (messages: readonly MessageT[], caughtUp: boolean): string | undefined =>
  caughtUp ? answerableChoicesId(messages) : undefined

const excerptOf = (t: string) => {
  const one = t.replace(/\s+/g, ' ').trim()
  return one.length > 80 ? `${one.slice(0, 79)}…` : one
}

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
      // the owner's message is now the newest, so these go; the guard stays on until then
    } catch {
      sending.current = false
      markTap(m.id, true)
    }
  }
  const other = () => {
    useComposerStore.getState().setReplyTo(m.thread_id, { id: m.id, author: 'agent', excerpt: excerptOf(m.text ?? '') })
    document.querySelector<HTMLTextAreaElement>('[data-testid="composer"] textarea')?.focus()
  }
  return (
    <div className="mt-2" data-testid="msg-choices">
      <div className="flex flex-wrap gap-2">
        {choices.map((c) => (
          <Button key={c} variant="outline" onClick={() => void pick(c)} data-testid="msg-choice">
            <span className="[overflow-wrap:anywhere]">{c}</span>
          </Button>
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
