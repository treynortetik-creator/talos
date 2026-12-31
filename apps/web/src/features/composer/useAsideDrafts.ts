// Ported from t3code apps/web/src/components/chat/useComposerStash.ts, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Drafts set aside: the box's words, files, quotes and reply are stored on this device, the box is emptied for another message,
// and each one can be put back or deleted later.
//
// The list lives in the drafts store under `aside:<thread>` (a thread id never holds a colon), newest first, and goes with the
// rest of the device's drafts at a session end. As in T3, words are stored BEFORE the box is emptied, a draft put back goes
// after what the box holds, and a file still uploading or failed is never set aside half. Ours: a draft belongs to its thread;
// every change is made to the list as stored, under the lock the thread's draft read holds, so two windows cannot undo each
// other; and a draft leaves the list only once the box's own stored draft holds its words.
import { AttachmentRef, type AttachmentRefT, ownValue, ShareContent } from '@talos-app/protocol'
import { type Dispatch, type MutableRefObject, type RefObject, type SetStateAction, useEffect, useRef } from 'react'
import { announce } from '../../lib/announce.ts'
import { ANNOUNCE, SOURCE } from '../../lib/announceText.ts'
import type { Storage as AppStorage } from '../../lib/storage.ts'
import {
  attachNotes,
  type Chip,
  clearDraftAfterSend,
  composerResets,
  EMPTY_CHIPS,
  EMPTY_PICKS,
  EMPTY_QUOTES,
  newChipKey,
  type ReplyTarget,
  saveDraft,
  useComposerStore,
} from './composerStore.ts'
import { dropKept, exclusive } from './fileWords.ts'
import type { TerminalQuote } from './terminalQuote.ts'
import { expireChips, fileTimes, mediaWindowDays, notesOfChips, readNotes } from './useChipRefs.ts'
import { type Note, PICK_WAIT } from './useComposerSend.ts'
import { readReply } from './useReplyQuote.ts'

export type AsideDraft = {
  id: string
  at: number
  text: string
  /** `at`: when the file was uploaded, so that putting it back never makes an old file look new. */
  files: { ref: AttachmentRefT; at: number; page?: Chip['page'] }[]
  /** Notes from Memory. */
  notes?: Chip[]
  quotes: TerminalQuote[]
  reply?: ReplyTarget
}

const asideKey = (threadId: string) => `aside:${threadId}`
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

function readAside(v: unknown): AsideDraft[] {
  if (!isObject(v) || typeof v.id !== 'string' || typeof v.text !== 'string') return []
  const files = (Array.isArray(v.files) ? v.files : []).flatMap((f): AsideDraft['files'] => {
    const ref = AttachmentRef.safeParse(isObject(f) ? f.ref : undefined)
    return ref.success
      ? [{ ref: ref.data, page: ShareContent.safeParse(f.page).data, at: typeof f.at === 'number' ? f.at : Date.now() }]
      : []
  })
  const quotes = (Array.isArray(v.quotes) ? v.quotes : []).filter(
    (q): q is TerminalQuote =>
      isObject(q) && typeof q.id === 'string' && typeof q.label === 'string' && typeof q.text === 'string',
  )
  const reply = readReply(v.reply)
  const notes = readNotes(v.notes)
  const at = typeof v.at === 'number' ? v.at : 0
  return [
    { id: v.id, at, text: v.text, files, quotes, ...(notes.length > 0 ? { notes } : {}), ...(reply ? { reply } : {}) },
  ]
}

/** The list as stored. A failed read throws: it must never pass for an empty list and be written back as one. */
async function readList(storage: AppStorage, threadId: string): Promise<unknown[]> {
  const v = await storage.get<unknown>('drafts', asideKey(threadId))
  return Array.isArray(v) ? v : []
}
const show = (threadId: string, list: unknown[]) =>
  useComposerStore.getState().setAsides(threadId, list.flatMap(readAside))

/** Changes the stored list and shows the result. Call it inside `exclusive`. A sign-out since `resets` stops it. */
async function change(storage: AppStorage, threadId: string, resets: number, next: (list: unknown[]) => unknown[]) {
  const list = next(await readList(storage, threadId))
  if (composerResets() !== resets) return
  if (list.length > 0) await storage.put('drafts', asideKey(threadId), list)
  else await storage.del('drafts', asideKey(threadId))
  if (composerResets() === resets) show(threadId, list)
}
const without = (id: string) => (list: unknown[]) => list.filter((e) => !(isObject(e) && e.id === id))

export function useAsideDrafts(o: {
  storage: AppStorage
  threadId: string
  taRef: RefObject<HTMLTextAreaElement | null>
  setText: Dispatch<SetStateAction<string>>
  setError: Dispatch<SetStateAction<string | null>>
  setNote: Dispatch<SetStateAction<Note | null>>
  /** Set with a note about failed files: it goes once none is left (useChipUpkeep). */
  leftNote: MutableRefObject<boolean>
  emptyBox: () => void
  keepFocus: (blurOnPhone?: boolean) => void
}) {
  const { storage, threadId, taRef, setText, setError, setNote, leftNote, emptyBox, keepFocus } = o
  const threadNow = useRef(threadId)
  threadNow.current = threadId
  const busy = useRef(false)
  const boxValue = () => taRef.current?.value ?? ''

  // Read on opening and again when this window comes to the front: another window may have changed the list. The lock is the
  // one the box's own draft is read under, so by the time a draft can be put back, that one is in the box.
  useEffect(() => {
    let gone = false
    const read = () => {
      const resets = composerResets()
      void exclusive(threadId, async () => {
        const list = await readList(storage, threadId)
        if (!gone && composerResets() === resets) show(threadId, list)
      }).catch(() => {}) // unreadable now: the next look tries again
    }
    read()
    window.addEventListener('focus', read)
    return () => {
      gone = true
      window.removeEventListener('focus', read)
      useComposerStore.getState().setAsides(threadId, []) // the next open shows them once its own draft is read
    }
  }, [storage, threadId])

  /** One at a time: a second tap while the first is still being stored does nothing. */
  const once = async (job: () => Promise<void>) => {
    if (busy.current) return
    busy.current = true
    try {
      await job()
    } finally {
      busy.current = false
    }
  }

  const inBox = () => {
    const s = useComposerStore.getState()
    return {
      text: boxValue(),
      chips: ownValue(s.chips, threadId) ?? EMPTY_CHIPS,
      quotes: ownValue(s.quotes, threadId) ?? EMPTY_QUOTES,
      reply: ownValue(s.replyTo, threadId),
    }
  }

  /** Stores what the box holds and empties it. Null when it did not: nothing there, or it could not be stored. */
  const stash = async (): Promise<{ id: string; cleared: Promise<void> } | null> => {
    const resets = composerResets()
    const was = inBox()
    if (!was.text.trim() && was.chips.length === 0 && was.quotes.length === 0) return null
    const picking = (ownValue(useComposerStore.getState().picks, threadId) ?? EMPTY_PICKS)[0]?.what
    const then = 'Then you can save it for later.'
    if (picking) {
      setNote({ kind: 'pending', text: `${PICK_WAIT} ${picking}. ${then}` })
      return null
    }
    if (was.chips.some((c) => c.local)) {
      setError('Send or remove the waiting file before saving this draft for later.')
      return null
    }
    if (was.chips.some((c) => c.state === 'uploading')) {
      setNote({ kind: 'pending', text: `Waiting for the upload to finish. ${then}` })
      return null
    }
    if (was.chips.some((c) => c.state === 'error')) {
      leftNote.current = true
      setNote({
        kind: 'error',
        text: "A file didn't upload. Remove it or add it again, then save it for later.",
      })
      return null
    }
    // A "Send as a text file" file is its words: they go back in front of the text, as they do on a reload.
    const words = was.chips.flatMap((c) => (c.kept && c.fromText !== undefined ? [c.fromText] : []))
    const id = newChipKey('aside')
    try {
      const times = await fileTimes(storage, threadId)
      const notes = notesOfChips(was.chips)
      const draft = {
        id,
        at: Date.now(),
        text: [...words, ...(was.text.trim() || words.length === 0 ? [was.text] : [])].join('\n\n'),
        files: was.chips.flatMap((c) =>
          c.ref && c.fromText === undefined
            ? [{ ref: c.ref, page: c.page, at: c.at ?? ownValue(times, c.ref.media_id) ?? Date.now() }]
            : [],
        ),
        quotes: was.quotes,
        ...(notes.length > 0 ? { notes } : {}),
        ...(was.reply ? { reply: was.reply } : {}),
      }
      await exclusive(threadId, () => change(storage, threadId, resets, (list) => [draft, ...list]))
    } catch {
      if (composerResets() === resets && threadNow.current === threadId) {
        setError("Couldn't save this for later. It is still in the box. Try again.")
      }
      return null
    }
    if (composerResets() !== resets) return null
    const now = inBox()
    // A closed box has no text to compare and can no longer clear its stored files: that counts as left.
    const same =
      taRef.current !== null &&
      threadNow.current === threadId &&
      now.text === was.text &&
      now.chips === was.chips &&
      now.quotes === was.quotes &&
      now.reply === was.reply
    if (!same) {
      // Typed on, sent or left meanwhile: the box (or the message) has it all, so the copy goes.
      await exclusive(threadId, () => change(storage, threadId, resets, without(id))).catch(() => {})
      return null
    }
    const s = useComposerStore.getState()
    emptyBox()
    setText('')
    setError(null)
    setNote(null)
    s.setChips(threadId, [])
    s.clearQuotes(threadId)
    s.setReplyTo(threadId, undefined)
    const cleared = clearDraftAfterSend(storage, threadId) // as Send does: a newer draft another window saved stays
    void dropKept(
      storage,
      threadId,
      was.chips.map((c) => c.key),
    ).catch(() => {})
    announce(ANNOUNCE.draftSetAside, SOURCE.aside)
    keepFocus(false)
    return { id, cleared }
  }

  const setAside = () => once(async () => void (await stash()))
  /** The box's contents saved for later, as a step before something else takes the box. Null when nothing was saved. */
  const stashBox = async (): Promise<string | null> => {
    let saved: string | null = null
    await once(async () => {
      const left = await stash()
      if (!left) return
      await left.cleared
      saved = left.id
    })
    return saved
  }

  /** True once the draft is in the box (or is no longer saved at all). */
  const putBack = async (id: string): Promise<boolean> => {
    let done = false
    await once(async () => {
      const resets = composerResets()
      try {
        // Words in the box and words coming back change places: the box's go to the saved list first, so neither is lost.
        const coming = (await readList(storage, threadId)).flatMap(readAside).find((d) => d.id === id)
        if (coming?.text.trim() && boxValue().trim()) {
          const left = await stash()
          if (!left) return
          await left.cleared
        }
        await exclusive(threadId, async () => {
          const list = await readList(storage, threadId)
          if (composerResets() !== resets || threadNow.current !== threadId || !taRef.current) return
          const draft = list.flatMap(readAside).find((d) => d.id === id)
          if (!draft) {
            done = true // another window put it back or deleted it
            return show(threadId, list)
          }
          const join = (cur: string) =>
            !draft.text.trim() ? cur : cur.trim() ? `${cur.replace(/\s+$/, '')}\n\n${draft.text}` : draft.text
          const merged = join(boxValue())
          const s = useComposerStore.getState()
          const have = new Set((ownValue(s.chips, threadId) ?? EMPTY_CHIPS).map((c) => c.ref?.media_id))
          const back = draft.files
            .filter((f) => !have.has(f.ref.media_id))
            .map((f) => ({
              key: newChipKey(f.ref.name),
              name: f.ref.name,
              state: 'ready' as const,
              ref: f.ref,
              page: f.page,
              at: f.at,
              progress: 1,
            }))
          setText(join)
          setError(null)
          // More files than one message carries: all come back, and Send says how many to remove.
          if (back.length > 0) s.setChips(threadId, (cur) => [...cur, ...back])
          if (draft.notes) attachNotes(threadId, draft.notes)
          s.addQuotes(threadId, draft.quotes)
          if (draft.reply && !ownValue(s.replyTo, threadId)) s.setReplyTo(threadId, draft.reply)
          const keys = new Set(back.map((c) => c.key))
          if (keys.size > 0) {
            void mediaWindowDays().then((days) => {
              if (days !== undefined && composerResets() === resets) {
                expireChips(threadId, days, (c) => (keys.has(c.key) ? c.at : undefined))
              }
            })
          }
          // No words came back: the box's text is no newer than it was, and must not replace another window's draft.
          if (draft.text.trim()) await saveDraft(storage, threadId, merged)
          await change(storage, threadId, resets, without(id))
          done = true
        })
      } catch {
        if (composerResets() === resets && threadNow.current === threadId) {
          setError('A copy is still saved for later. Check the message box before adding it again.')
        }
      }
      setTimeout(() => keepFocus(false), 0) // after the words are drawn, so the caret is at their end
    })
    return done
  }

  const remove = (id: string) =>
    once(async () => {
      const resets = composerResets()
      try {
        await exclusive(threadId, () => change(storage, threadId, resets, without(id)))
      } catch {
        if (threadNow.current === threadId) setError("Couldn't delete this draft. Try again.")
      }
      keepFocus(false)
    })

  /** Saves words and notes that are not in the box as a draft of their own (a message taken back while another is being edited). */
  const keep = async (words: string, notes: Chip[]): Promise<void> => {
    const resets = composerResets()
    const own = notes.length > 0 ? { notes: notesOfChips(notes) } : {}
    const draft = { id: newChipKey('aside'), at: Date.now(), text: words, files: [], quotes: [], ...own }
    try {
      await exclusive(threadId, () => change(storage, threadId, resets, (list) => [...list, draft]))
      announce(ANNOUNCE.draftSetAside)
    } catch {
      if (threadNow.current === threadId)
        setError('Talos couldn’t save those words for later. Check the message box before leaving.')
    }
  }

  return { setAside, stashBox, putBack, remove, keep }
}
