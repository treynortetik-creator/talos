// A ready attachment survives a reload: its upload reference (the media id the bridge keeps, with the name, size and hash; never
// the file's bytes) is stored beside the thread's draft, and the chip comes back ready. Without it the caption returned and
// the file silently did not. An upload that was still running, or that failed, has no reference and is not stored.
// A "Send as a text file" chip is left out: its words come back into the box (fileWords.ts), and the chip would repeat them.
// The list lives under `refs:<thread>` (a thread id never holds a colon). It goes with the rest of the device's drafts at a
// session end. A file the bridge no longer has makes the send fail with the usual "couldn't send" line; the chip stays.

import { AttachmentRef, type AttachmentRefT, ownValue } from '@talos-app/protocol'
import { useEffect, useRef } from 'react'
import type { Storage } from '../../lib/storage.ts'
import { type Chip, composerResets, newChipKey, useComposerStore } from './composerStore.ts'

const refsKey = (threadId: string) => `refs:${threadId}`

async function loadRefs(storage: Storage, threadId: string): Promise<AttachmentRefT[]> {
  const v = await storage.get<unknown>('drafts', refsKey(threadId))
  if (!Array.isArray(v)) return []
  return v.flatMap((x) => {
    const p = AttachmentRef.safeParse(x)
    return p.success ? [p.data] : []
  })
}

export function useChipRefs(o: { storage: Storage; threadId: string; chips: Chip[] }): void {
  const { storage, threadId, chips } = o
  // The thread whose stored list has been read: nothing is written before that (the chips would still be empty).
  const readFor = useRef<string | null>(null)
  const written = useRef('')
  useEffect(() => {
    readFor.current = null
    written.current = ''
    const reset = composerResets()
    let gone = false
    void loadRefs(storage, threadId)
      .catch(() => [])
      .then((refs) => {
        if (gone || composerResets() !== reset) return
        const live = ownValue(useComposerStore.getState().chips, threadId) ?? []
        // Chips already in memory (a thread switch, not a reload) are the truth; the stored list only fills an empty box.
        if (live.length === 0 && refs.length > 0) {
          useComposerStore.getState().setChips(
            threadId,
            refs.map((ref) => ({ key: newChipKey(ref.name), name: ref.name, state: 'ready', ref, progress: 1 })),
          )
          written.current = JSON.stringify(refs)
        }
        readFor.current = threadId
      })
    return () => {
      gone = true
    }
  }, [storage, threadId])
  useEffect(() => {
    if (readFor.current !== threadId) return
    const refs = chips.flatMap((c) => (c.state === 'ready' && c.ref && c.fromText === undefined ? [c.ref] : []))
    const raw = JSON.stringify(refs)
    if (raw === written.current) return
    written.current = raw
    if (refs.length === 0) void storage.del('drafts', refsKey(threadId)).catch(() => {})
    // Durable the moment it returns: a reload right after the upload must still find it.
    else if (storage.putSync) storage.putSync('drafts', refsKey(threadId), refs)
    else void storage.put('drafts', refsKey(threadId), refs).catch(() => {})
  }, [storage, threadId, chips])
}
