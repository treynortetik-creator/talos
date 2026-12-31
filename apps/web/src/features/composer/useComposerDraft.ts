// The box's text across time: the stored draft per thread (read on open, saved as the owner types, flushed on leaving),
// a prefill from other features, and words handed back from a send that failed after the owner left.

import { ownValue } from '@talos-app/protocol'
import { type Dispatch, type RefObject, type SetStateAction, useEffect, useRef, useState } from 'react'
import type { Storage as AppStorage } from '../../lib/storage.ts'
import { addMention } from '../files/mention.ts'
import {
  composerResets,
  draftUnsaved,
  loadDraft,
  noteBoxClosed,
  noteBoxOpened,
  noteDraftEdit,
  saveDraft,
  useComposerStore,
} from './composerStore.ts'
import { restoreKept } from './fileWords.ts'

// A box can close with new words before it sees the old draft. Keep the edit beside that draft until the next open.
// Remembering the exact merged value also makes recovery safe if the draft write succeeded but deleting the edit failed.
type ParkedEdit = { text: string; merged?: string }
const parkedKey = (threadId: string) => `unread:${threadId}`
const appendWords = (draft: string, edit: string) => (draft ? `${draft}\n\n${edit}` : edit)

async function restoreParkedEdit(storage: AppStorage, threadId: string, draft: string) {
  const key = parkedKey(threadId)
  const parked = await storage.get<ParkedEdit>('drafts', key).catch(() => undefined)
  if (!parked) return undefined
  const merged = draft === parked.merged ? draft : appendWords(draft, parked.text)
  try {
    if (merged !== draft) {
      await storage.put('drafts', key, { ...parked, merged })
      await saveDraft(storage, threadId, merged)
    }
    await storage.del('drafts', key)
  } catch {
    // The edit is still stored for the next open. Show the recovered text on this one too.
  }
  return merged
}

/** The stored draft, with the words kept aside for "Send as a text file" files put back in front of it (see restoreKept). */
function readDraft(storage: AppStorage, threadId: string, finish: (text: string, restored: boolean) => Promise<void>) {
  const live = new Set((ownValue(useComposerStore.getState().chips, threadId) ?? []).map((c) => c.key))
  return restoreKept(storage, threadId, {
    async finish(draft, restored) {
      const merged = await restoreParkedEdit(storage, threadId, draft)
      await finish(merged ?? draft, restored || merged !== undefined)
    },
    isLive: (chip) => live.has(chip),
    load: () => loadDraft(storage, threadId),
    save: (text) => saveDraft(storage, threadId, text),
  })
}

export function useComposerDraft(o: {
  storage: AppStorage
  threadId: string
  text: string
  setText: Dispatch<SetStateAction<string>>
  setError: Dispatch<SetStateAction<string | null>>
  taRef: RefObject<HTMLTextAreaElement | null>
}): boolean {
  const { storage, threadId, text, setText, setError, taRef } = o
  // Draft: restore per thread, save on change; prefill from other features.
  const latest = useRef('') // the text of the last render, for the save on leaving
  const lastText = useRef('') // the text before it: a change of text is an edit
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loaded = useRef(false)
  // The thread the box's text belongs to. When threadId changes without an unmount, the text is still the old thread's:
  // it is cleared before the new draft is read, and the save that this same commit would make (old text, new id) is skipped.
  const owner = useRef(threadId)
  const skipSave = useRef(false)
  // The thread whose stored draft has been read. A prefill waits for it, so it lands after the draft and cannot be
  // overwritten by it (or overwrite it by being saved first).
  const [draftFor, setDraftFor] = useState<string | null>(null)
  const draftRead = draftFor === threadId
  const prefill = useComposerStore((s) => ownValue(s.prefill, threadId))
  const consume = useComposerStore((s) => s.consumePrefill)
  // biome-ignore lint/correctness/useExhaustiveDependencies: setText is a state setter; the list is kept as it was
  useEffect(() => {
    // React clears the ref before unmount cleanup. Keep the element so we can read its value when leaving.
    const textarea = taRef.current
    const reset = composerResets()
    let departed = false
    let departingText = ''
    if (owner.current !== threadId) {
      owner.current = threadId
      loaded.current = false
      latest.current = ''
      lastText.current = '' // the box is emptied below: that is no edit of the new thread's draft
      skipSave.current = true
      setDraftFor(null) // no draft is read for this thread yet: a prefill (or a failed send's words) waits for it
      setText('')
    }
    noteBoxOpened(threadId)
    void readDraft(storage, threadId, async (d, restored) => {
      // Words typed before the read stay, after the draft; text that already holds the draft is left alone.
      // Whitespace typed before the read (a Return, a space) goes after the draft too: it must not stand for "nothing typed".
      const merge = (cur: string) =>
        cur && !cur.trim() && d
          ? `${d}${cur}`
          : cur.trim() && d && !cur.startsWith(d)
            ? `${d}\n\n${cur}`
            : restored && cur.trim()
              ? `${d}\n\n${cur}`
              : cur || d
      if (departed) {
        // Finish this edit under the draft read's lock, before a reopened box reads the same thread.
        if (!departingText || composerResets() !== reset) return
        try {
          if (d) await storage.put('drafts', parkedKey(threadId), { text: departingText })
          else await saveDraft(storage, threadId, departingText)
        } catch {
          // A wipe (a sign-out) that landed while the write was pending: the old owner's words are not given back.
          if (composerResets() !== reset) return
          // A failed write must not lose the words unseen: they wait in the store for this thread's box, with a note.
          useComposerStore
            .getState()
            .addSendFailure(threadId, departingText, "Couldn't save your draft. Copy the text before leaving.")
        }
        return
      }
      const typed = latest.current
      const changes = merge(typed) !== typed
      if (changes) {
        lastText.current = d // what the read puts in the box is no edit either
        // A save armed for the text typed before the read would write it without the draft, in the gap before the merged text renders;
        // the render after the merge arms the right one.
        if (timer.current) clearTimeout(timer.current)
        timer.current = null
      }
      setText(merge)
      loaded.current = true
      setDraftFor(threadId)
      // The box already holds the draft (or there was none): React renders nothing new, so no save is armed after this. One that
      // is still armed stays; one that came due before the read wrote nothing, and is made up for here (never after a sign-out's wipe).
      if (!changes && typed && !timer.current && draftUnsaved(threadId) && composerResets() === reset)
        void saveDraft(storage, threadId, typed)
    })
    return () => {
      departed = true
      noteBoxClosed(threadId)
      departingText = textarea?.value ?? latest.current
      // A pending read merges the edit above. Even the first input can reach the box before React records it.
      if (!loaded.current || composerResets() !== reset) return
      if (departingText !== latest.current) noteDraftEdit(threadId)
      if (draftUnsaved(threadId)) void saveDraft(storage, threadId, departingText)
    }
  }, [storage, threadId, taRef])
  // biome-ignore lint/correctness/useExhaustiveDependencies: setText and taRef are stable; the list is kept as it was
  useEffect(() => {
    if (prefill !== undefined && draftRead) {
      const v = consume(threadId)
      if (v !== undefined) {
        // Append keeps a draft the owner typed meanwhile; replace is for "Ask <agent>" and the like.
        if (v.mode === 'mention') setText((cur) => addMention(cur, v.text))
        else
          setText((cur) => {
            const own = cur.trim() && !v.instead?.some((t) => t.trim() === cur.trim())
            return v.mode === 'append' && own ? `${cur.replace(/\s+$/, '')}\n\n${v.text}` : v.text
          })
        // After the commit: focusing now fires onFocus -> syncFromDom, which reads the not-yet-updated DOM ('') and wipes the prefill
        setTimeout(() => taRef.current?.focus(), 0)
      }
    }
  }, [prefill, consume, threadId, draftRead])
  // Words from a send that failed after the owner left: they go in front of whatever the box holds now, after the draft
  // is read and after a prefill is applied (this effect comes after that one), so neither can overwrite them.
  const sendFailure = useComposerStore((s) => ownValue(s.sendFailure, threadId))
  // biome-ignore lint/correctness/useExhaustiveDependencies: setText and setError are state setters; the list is kept as it was
  useEffect(() => {
    if (sendFailure === undefined || !draftRead) return
    const f = useComposerStore.getState().takeSendFailure(threadId)
    if (!f) return
    const words = f.texts.join('\n\n')
    setText((cur) => (cur.trim() ? `${words}\n\n${cur}` : words))
    setError(f.message)
  }, [sendFailure, threadId, draftRead])
  // Saved 300 ms after the last keystroke; leaving the thread inside that window flushes it, so a draft typed just
  // before switching threads is not lost. Nothing is written before the stored draft has been read (the box would still be empty).
  useEffect(() => {
    if (skipSave.current) {
      skipSave.current = false
      return
    }
    latest.current = text
    if (text !== lastText.current) {
      lastText.current = text
      noteDraftEdit(threadId, text)
    }
    const t = setTimeout(() => {
      timer.current = null
      if (loaded.current && draftUnsaved(threadId)) void saveDraft(storage, threadId, text)
    }, 300)
    timer.current = t
    return () => clearTimeout(t)
  }, [storage, threadId, text])
  // The 300 ms is a debounce, not a promise: a reload, a tab close or a swipe-away inside it would lose the last edit. The page
  // being hidden writes the pending text now, with the same write the timer uses made synchronous (see saveDraft), and the
  // pending timer is cancelled. The box's own value is read, as Send does: state can lag it by a render. A tab that made
  // no edit since its last write has nothing to write, so it never puts what it loaded over another tab's newer draft.
  useEffect(() => {
    const flush = () => {
      if (!loaded.current || owner.current !== threadId || !draftUnsaved(threadId)) return
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      void saveDraft(storage, threadId, taRef.current?.value ?? '', true)
    }
    const onHidden = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('talos:save-drafts', flush)
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      window.removeEventListener('talos:save-drafts', flush)
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onHidden)
    }
  }, [storage, threadId, taRef])
  return draftRead // this thread's stored draft is in the box
}
