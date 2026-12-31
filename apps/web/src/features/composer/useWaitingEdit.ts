// A waiting message is edited in the message box. Which one is kept per thread (waitingEditStore), so the words and the row's
// "Editing" stay together across a thread switch. While it lasts, Send changes the waiting message instead of sending a new one.
// The edit is also stored beside the draft (`editing:<thread>`; a thread id never holds a colon), so a reload or a closed app
// resumes it, and what the box held before comes back after Cancel or after the change is made.
import { type MessageRefT, ownValue, WAITING_EDIT_FEATURE, WAITING_WORDING } from '@talos-app/protocol'
import { type Dispatch, type RefObject, type SetStateAction, useEffect, useRef } from 'react'
import { announce } from '../../lib/announce.ts'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import type { Storage as AppStorage } from '../../lib/storage.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { titleNow } from '../memory/noteTitle.ts'
import { ALREADY_HAS_IT, useWaitingEditStore } from '../threads/waitingEditStore.ts'
import {
  attachNotes,
  type Chip,
  composerResets,
  loadDraft,
  noteChip,
  saveDraft,
  useComposerStore,
} from './composerStore.ts'

/** Said when a resumed edit finds its message no longer waiting. The words stay in the box and nothing is sent. */
export const GONE_WHILE_AWAY = 'That message is no longer waiting. Look in the chat before you send these words again.'

/** Said after an edit was sent while the box held files or notes. */
function stillHere(files: Chip[]): string {
  const notes = files.filter((c) => c.memory).length
  if (notes > 0 && notes < files.length) return 'Your notes and files are still here. Send them as a new message.'
  const photos = files.every((c) => (c.ref?.mime ?? c.file?.type ?? '').startsWith('image/'))
  const what = notes > 0 ? 'note' : photos ? 'photo' : 'file'
  return files.length === 1
    ? `The ${what} is still here. Send it as a new message.`
    : `The ${what}s are still here. Send them as a new message.`
}

/** As stored: an edit that is on, or one that is over and whose box is still to be put back. */
type Stored = { id: string; was: string; stashed?: string } | { over: true; stashed?: string; words: string }
const recordKey = (threadId: string) => `editing:${threadId}`
const store = () => useWaitingEditStore.getState()

export function useWaitingEdit(o: {
  storage: AppStorage
  threadId: string
  /** The thread's stored draft has been read into the box. */
  loaded: boolean
  taRef: RefObject<HTMLTextAreaElement | null>
  text: string
  setText: Dispatch<SetStateAction<string>>
  /** The box holds words, files or quotes of its own. */
  hasBox: boolean
  /** Saves what the box holds for later and says under which id; null when it could not, and then the box is left as it is. */
  stashBox: () => Promise<string | null>
  /** Puts a saved draft back into the box; false when it could not. */
  putBack: (id: string) => Promise<boolean>
  emptyBox: () => void
  /** Saves these words, and the notes that went with them, as a draft of their own. */
  keepForLater: (words: string, notes: Chip[]) => Promise<void>
  /** True when a message was accepted (useComposerSend). */
  send: (byItself?: boolean) => Promise<boolean | undefined>
}) {
  const { storage, threadId, loaded, taRef, setText } = o
  const client = useTalosClient()
  const host = useHost()
  const editing = useWaitingEditStore((s) => ownValue(s.edits, threadId))
  const ended = useWaitingEditStore((s) => ownValue(s.ended, threadId))
  const on = useFeature(WAITING_EDIT_FEATURE) === 'on' && client.waiting !== undefined
  const ready = useTalos((s) => s.readySeq ?? 0)
  const busy = useRef(false)
  const threadNow = useRef(threadId)
  threadNow.current = threadId
  const known = useRef<string | null>(null) // the thread whose stored edit has been read
  const reading = useRef<Promise<void> | undefined>(undefined)
  const forget = (thread: string) => storage.del('drafts', recordKey(thread)).catch(() => {})

  useEffect(() => {
    const resets = composerResets()
    reading.current = storage.get<Stored>('drafts', recordKey(threadId)).then(
      (r) => {
        known.current = threadId
        const s = store()
        // what this page holds in memory is newer than the stored copy
        if (!r || composerResets() !== resets || ownValue(s.edits, threadId) || ownValue(s.ended, threadId)) return
        if ('over' in r) s.setEnded(threadId, { stashed: r.stashed, words: r.words })
        else s.setEdit(threadId, { id: r.id, was: r.was, stashed: r.stashed, resumed: true })
      },
      () => {
        known.current = threadId // unreadable: Send goes on as if there were no edit
      },
    )
  }, [storage, threadId])

  // A resumed edit asks the Mac whether its message still waits. An unanswered question is asked again on the next connection;
  // until then Send asks for the change, and the Mac answers that it is gone.
  const resumed = editing?.resumed ? editing.id : undefined
  // biome-ignore lint/correctness/useExhaustiveDependencies: `ready` is a new connection, which asks again
  useEffect(() => {
    // the box must hold the stored words before they can be compared with the message
    if (!on || !loaded || resumed === undefined) return
    client.waiting?.list(threadId).then(
      (a) => {
        const edit = ownValue(store().edits, threadId)
        if (!edit?.resumed || edit.id !== resumed) return
        if (a.items.some((i) => i.messageId === resumed && i.editable)) return
        // another thread's words are in the box now: asked again when this one is back
        if (threadNow.current !== threadId) return
        const box = taRef.current?.value ?? ''
        const now = ownValue(client.store.getState().messages, threadId)?.find((m) => m.id === resumed)
        // changed to exactly these words before the answer got lost: the edit is done
        if (now?.edited_at && now.text === box) {
          end(box, edit.stashed)
          announce('Message changed.')
          return
        }
        store().setEdit(threadId, undefined)
        store().setProblem(threadId, GONE_WHILE_AWAY)
        void forget(threadId)
      },
      () => {},
    )
  }, [client, on, loaded, resumed, threadId, ready])

  // The edit is over: its words leave the box, and what the box held before comes back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the box's refs and setters are stable
  useEffect(() => {
    if (!ended || !loaded) return
    store().setEnded(threadId, undefined)
    // words typed since are kept: putting the saved draft back moves them to "saved for later"
    if ((taRef.current?.value ?? '') === ended.words) {
      o.emptyBox()
      setText('')
      void saveDraft(storage, threadId, '')
    }
    void (async () => {
      if (ended.stashed && !(await o.putBack(ended.stashed))) return // the next open tries again
      // not when another edit has begun meanwhile: the stored copy is that one's
      if (!ownValue(store().edits, threadId)) await forget(threadId)
    })()
  }, [ended, loaded, threadId])

  const start = async (id: string, words: string) => {
    if (busy.current) return
    busy.current = true
    try {
      store().setProblem(threadId, '')
      const resets = composerResets()
      let stashed: string | undefined
      if (o.hasBox) {
        const saved = await o.stashBox()
        if (saved === null) return
        stashed = saved
      }
      if (composerResets() !== resets) return
      try {
        // stored before the words reach the box, so they are never a saved draft without their edit
        await storage.put('drafts', recordKey(threadId), { id, was: words, stashed })
      } catch {
        store().setProblem(threadId, "Couldn't start editing. Try again.")
        if (stashed) await o.putBack(stashed)
        return
      }
      store().setEdit(threadId, { id, was: words, stashed })
      // the owner moved to another thread meanwhile: the words wait in this thread's draft
      if (threadNow.current !== threadId || !taRef.current) return void (await saveDraft(storage, threadId, words))
      setText(words)
      taRef.current.focus()
    } finally {
      busy.current = false
    }
  }
  /** `words`: what the box held for this edit. The box of its thread, now or at its next open, acts on it. */
  const end = (words: string, stashed: string | undefined) => {
    void storage.put('drafts', recordKey(threadId), { over: true, stashed, words }).catch(() => {})
    store().setEdit(threadId, undefined)
    store().setEnded(threadId, { stashed, words })
  }
  const cancel = () => {
    const edit = ownValue(store().edits, threadId)
    if (!edit) return
    store().setProblem(threadId, '')
    end(taRef.current?.value ?? '', edit.stashed)
  }
  /** Resolves true when the words went: as a new message, or as the waiting message's new words. */
  const submit = async (byItself?: boolean): Promise<boolean | undefined> => {
    // the box shows the stored draft but the stored edit is not read yet: it may be an edit's words, so wait
    if (loaded && known.current !== threadId) await reading.current
    if (loaded && ownValue(store().ended, threadId)) return // these words are already dealt with
    const edit = ownValue(store().edits, threadId)
    if (!edit) return o.send(byItself)
    const words = taRef.current?.value ?? o.text
    if (busy.current || !words.trim()) return
    busy.current = true
    try {
      const a = await client.waiting?.replace(threadId, edit.id, words)
      if (!a) return
      store().setAnswer(threadId, a)
      if (a.outcome === 'done') {
        // an edit changes the words only: a file added meanwhile stays in the box, and is said not to have gone
        const files = ownValue(useComposerStore.getState().chips, threadId) ?? []
        end(words, edit.stashed)
        announce('Message changed.')
        if (files.length > 0) store().setProblem(threadId, stillHere(files))
        return true
      } else {
        // the words stay in the box: Send now makes them a new message
        store().setEdit(threadId, undefined)
        void forget(threadId)
        store().setProblem(threadId, a.outcome === 'taken' ? ALREADY_HAS_IT : WAITING_WORDING.gone)
      }
    } catch (e) {
      store().setProblem(threadId, placeWords((e as Error).message || WAITING_WORDING.failed, host))
    } finally {
      busy.current = false
    }
  }
  /** A message was taken back: its words and notes return to the box, or are saved for later while the box holds an edit. */
  const takeBack = async (words: string, refs: readonly MessageRefT[] = []) => {
    const notes = refs.map((r) => noteChip(r, titleNow(client, r)))
    if (!words.trim() && notes.length === 0) return
    if (ownValue(store().edits, threadId)) return void (await o.keepForLater(words, notes))
    if (notes.length > 0) attachNotes(threadId, notes)
    if (!words.trim()) return
    const join = (cur: string) => (cur.trim() ? `${cur.replace(/\s+$/, '')}\n\n${words}` : words)
    // the owner moved to another thread meanwhile: the words wait in this thread's draft
    if (threadNow.current !== threadId || !taRef.current)
      return void (await saveDraft(storage, threadId, join(await loadDraft(storage, threadId))))
    setText(join)
    taRef.current.focus()
  }
  return { editing, start, cancel, submit, takeBack }
}
