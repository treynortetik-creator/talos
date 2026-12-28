import { otherAgent, ownValue } from '@talos-app/protocol'
import { type KeyboardEvent, type RefObject, useCallback, useEffect } from 'react'
import { type ClientState, useTalos, useTalosClient } from '../../lib/client.ts'
import { answerableChoicesIds } from '../threads/ChoiceButtons.tsx'
import { useLiveReply } from '../threads/liveReply.ts'

export function useNextMessage(
  thread: string,
  box: RefObject<HTMLTextAreaElement | null>,
  text: string,
  setText: (text: string) => void,
  available: boolean,
) {
  const { store } = useTalosClient()
  const offer = useTalos((s) => ownValue(s.nextMessages ?? {}, thread))
  const writing = useLiveReply((s) => !!ownValue(s.byThread, thread))
  const eligible = (s: ClientState) => {
    if (
      !offer ||
      ownValue(s.nextMessages ?? {}, thread) !== offer ||
      s.config?.prompt_suggestions !== true ||
      s.connection !== 'online'
    )
      return false
    const current = s.threads.find((t) => t.id === thread)
    if (!current || current.archived || otherAgent(current)) return false
    const messages = ownValue(s.messages, thread)
    const last = messages?.at(-1)
    return (
      !!messages &&
      last?.author === 'agent' &&
      last.thread_id === thread &&
      last.id === offer.reply &&
      !last.text?.trimEnd().endsWith('?') &&
      !s.cards.some((c) => c.thread_id === thread && c.state === 'pending') &&
      !answerableChoicesIds(messages).length
    )
  }
  const allowed = useTalos(eligible)
  const dismiss = useCallback(() => {
    store.setState((s) => {
      if (!s.nextMessages || ownValue(s.nextMessages, thread) !== offer) return s
      const { [thread]: _old, ...nextMessages } = s.nextMessages
      return { nextMessages }
    })
  }, [store, thread, offer])
  useEffect(() => {
    if (offer && (text || !allowed || writing)) dismiss()
  }, [offer, text, allowed, writing, dismiss])

  if (!available || !offer || !allowed || writing || text) return
  const accept = () => {
    const ta = box.current
    if (!ta || ta.value || !eligible(store.getState()) || ownValue(useLiveReply.getState().byThread, thread)) return
    dismiss()
    setText(offer.text)
    ta.focus({ preventScroll: true })
  }
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey)
      return false
    if (e.key !== 'Tab' && e.key !== 'ArrowRight' && e.key !== 'Escape') return false
    e.preventDefault()
    e.stopPropagation()
    if (!e.repeat) (e.key === 'Escape' ? dismiss : accept)()
    return true
  }
  return { text: offer.text, accept, onKey }
}
