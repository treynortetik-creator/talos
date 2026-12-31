// Send pressed while a photo or file is still on its way. Nothing leaves the box (so nothing can be lost): the words, files and
// quotes wait where they are, and Send is pressed again by itself once every file is there. Any change to them ends the wait,
// and so does leaving the thread: what goes out is only ever what the owner pressed Send on.
import { ownValue } from '@talos-app/protocol'
import { type RefObject, useEffect, useLayoutEffect } from 'react'
import { type Chip, type HeldSend, type PhonePick, type ReplyTarget, useComposerStore } from './composerStore.ts'
import type { TerminalQuote } from './terminalQuote.ts'
import { NOT_SENT } from './useComposerSend.ts'

type Box = {
  text: string
  chips: Chip[]
  picks: PhonePick[]
  quotes: TerminalQuote[]
  replyTarget: ReplyTarget | undefined
}

function next(held: HeldSend, box: Box): 'wait' | 'send' | 'failed' | 'changed' {
  if (box.text !== held.text || box.quotes !== held.quotes || box.replyTarget !== held.replyTarget) return 'changed'
  const was = (key: string) => held.chips.find((c) => c.key === key)
  // a file taken out, or one being drawn on
  if (held.chips.some((h) => !box.chips.some((c) => c.key === h.key)) || box.chips.some((c) => c.drawing))
    return 'changed'
  // one that had failed before Send was pressed stays behind, as it does for any Send
  if (box.chips.some((c) => c.state === 'error' && was(c.key)?.state !== 'error')) return 'failed'
  if (box.picks.length > 0 || box.chips.some((c) => c.state === 'uploading')) return 'wait'
  // the phone gave no file, or the owner stopped waiting for it
  if (held.picked && !box.chips.some((c) => !was(c.key))) return 'changed'
  return 'send'
}

/** What a held message waits for, in words; undefined when none is held. */
export function useHeldSend(
  o: Box & {
    threadId: string
    taRef: RefObject<HTMLTextAreaElement | null>
    /** The Send button. */
    submit: (byItself: boolean) => void
    /** False when Send would do nothing now: a new thread can not be made while the connection is away. */
    canSend: boolean
    setError: (line: string) => void
    noteNotUploaded: () => boolean
  },
): string | undefined {
  const { threadId, text, chips, picks, quotes, replyTarget, taRef, submit, canSend, setError, noteNotUploaded } = o
  const held = useComposerStore((s) => ownValue(s.heldSends, threadId))
  // biome-ignore lint/correctness/useExhaustiveDependencies: submit, canSend and noteNotUploaded are this render's own
  useEffect(() => {
    if (!held) return
    // the box's own value, as Send reads it: state can lag it by a render
    const now = next(held, { text: taRef.current?.value ?? text, chips, picks, quotes, replyTarget })
    if (now === 'wait') return
    useComposerStore.getState().setHeldSend(threadId, undefined)
    if (now === 'send') {
      if (canSend) submit(true)
      else setError(NOT_SENT)
    } else if (now === 'failed') noteNotUploaded()
  }, [held, threadId, text, chips, picks, quotes, replyTarget])
  useLayoutEffect(
    () => () => {
      const s = useComposerStore.getState()
      if (!ownValue(s.heldSends, threadId)) return
      s.setHeldSend(threadId, undefined)
      s.setNotice(threadId, NOT_SENT) // said when the thread is opened again
    },
    [threadId],
  )
  if (!held) return undefined
  const coming = chips.filter((c) => c.state === 'uploading')
  const photos = coming.every((c) => c.file?.type.startsWith('image/')) && picks.every((p) => p.what === 'photo')
  const what = photos ? 'photo' : 'file'
  return coming.length + picks.length > 1 ? `${what}s are` : `${what} is`
}
