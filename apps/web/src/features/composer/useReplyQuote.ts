// A reply draft's quote survives a reload: the quoted message (id, author, short excerpt) is stored beside the thread's draft
// under `reply:<thread>` (a thread id never holds a colon) and put back when the box is empty of a quote. It goes with the
// rest of the device's drafts at a session end. Sending or cancelling the quote deletes it.

import { ownValue } from '@talos-app/protocol'
import { useEffect, useRef } from 'react'
import type { Storage } from '../../lib/storage.ts'
import { composerResets, type ReplyTarget, useComposerStore } from './composerStore.ts'

const replyKey = (threadId: string) => `reply:${threadId}`
const AUTHORS = ['owner', 'agent', 'other']

// The stored quote goes too: its Composer may be gone (the owner left mid-send), and then nothing else deletes it.
export const dropStoredReply = (storage: Storage, threadId: string): Promise<void> =>
  storage.del('drafts', replyKey(threadId)).catch(() => {})

async function loadReply(storage: Storage, threadId: string): Promise<ReplyTarget | undefined> {
  const v = await storage.get<Partial<ReplyTarget>>('drafts', replyKey(threadId))
  if (!v || typeof v.id !== 'string' || typeof v.excerpt !== 'string' || !AUTHORS.includes(v.author as string)) {
    return undefined
  }
  return { id: v.id, author: v.author as ReplyTarget['author'], excerpt: v.excerpt }
}

export function useReplyQuote(o: { storage: Storage; threadId: string; target: ReplyTarget | undefined }): void {
  const { storage, threadId, target } = o
  // The thread whose stored quote has been read: nothing is written before that (the target would still be empty).
  const readFor = useRef<string | null>(null)
  const written = useRef('')
  useEffect(() => {
    readFor.current = null
    written.current = ''
    const reset = composerResets()
    let gone = false
    void loadReply(storage, threadId)
      .catch(() => undefined)
      .then((stored) => {
        if (gone || composerResets() !== reset) return
        // A quote already in memory (a thread switch, not a reload) is the truth; the stored one only fills an empty slot.
        if (stored && !ownValue(useComposerStore.getState().replyTo, threadId)) {
          useComposerStore.getState().setReplyTo(threadId, stored)
        }
        written.current = JSON.stringify(ownValue(useComposerStore.getState().replyTo, threadId) ?? null)
        readFor.current = threadId
      })
    return () => {
      gone = true
    }
  }, [storage, threadId])
  useEffect(() => {
    if (readFor.current !== threadId) return
    const raw = JSON.stringify(target ?? null)
    if (raw === written.current) return
    written.current = raw
    if (!target) void storage.del('drafts', replyKey(threadId)).catch(() => {})
    else if (storage.putSync) storage.putSync('drafts', replyKey(threadId), target)
    else void storage.put('drafts', replyKey(threadId), target).catch(() => {})
  }, [storage, threadId, target])
}
