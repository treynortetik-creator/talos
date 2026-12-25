// The message box of a thread that is not made yet (threads/NewThreadScreen.tsx): its first message makes the thread.
import { type AttachmentRefT, ownValue } from '@talos-app/protocol'
import { coarsePointer } from '../../lib/native.ts'
import { prefillComposer, useComposerStore } from './composerStore.ts'

export type ThreadStarter = {
  /** False while no thread can be made (the Mac is away, or one is being made): Send does nothing and the words stay in the box. */
  can: boolean
  /** Makes the thread for this message; its id. Rejects with ThreadNotMade, and then nothing was sent. */
  make: (words: string, attachments: AttachmentRefT[]) => Promise<string>
  /** Goes to the thread, once its first message is on the way. */
  open: (id: string) => void
}

/** The thread was not made; the message is why, in a sentence for the person. */
export class ThreadNotMade extends Error {}

/** What came into the box after Send goes along to the new thread: words, and files that are not uploading any more. */
export function moveBox(from: string, to: string, words: string): void {
  const { chips, setChips } = useComposerStore.getState()
  const along = (ownValue(chips, from) ?? []).filter((c) => c.state !== 'uploading')
  if (along.length > 0) {
    setChips(from, (cur) => cur.filter((c) => !along.includes(c)))
    setChips(to, along)
  }
  if (words.trim()) prefillComposer(to, words)
  // typing goes on in the new thread's box; on a phone the keyboard went down with the send
  else if (!coarsePointer()) useComposerStore.setState((s) => ({ replyFocus: { ...s.replyFocus, [to]: true } }))
}
