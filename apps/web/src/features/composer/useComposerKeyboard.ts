// Keys in the box: the `/` picker takes its keys first; Enter sends on a desktop keyboard (Shift+Enter is a newline, and
// on a phone Enter is always a newline).

import { ownValue } from '@talos-app/protocol'
import { type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction, useRef } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import type { Storage as AppStorage } from '../../lib/storage.ts'
import type { PickerItem, useSlashPicker } from '../session/SlashPicker.tsx'
import { loadDraft, saveDraft } from './composerStore.ts'
import type { Note } from './useComposerSend.ts'

export function useComposerKeyboard(o: {
  picker: ReturnType<typeof useSlashPicker>
  storage: AppStorage
  threadId: string
  taRef: RefObject<HTMLTextAreaElement | null>
  setText: Dispatch<SetStateAction<string>>
  setNote: Dispatch<SetStateAction<Note | null>>
  send: () => Promise<void>
}) {
  const { picker, storage, threadId, taRef, setText, setNote, send } = o
  // The thread the box shows now. A picked command can take minutes at the Mac; by then the box may be another thread's.
  const threadNow = useRef(threadId)
  threadNow.current = threadId
  const choose = async (item: PickerItem) => {
    const before = taRef.current?.value ?? ''
    const r = await picker.pick(item)
    // What the pick does to the box applies only to the words it was picked from. Anything written while it ran stays,
    // and so does its draft.
    const sameBox = threadNow.current === threadId && taRef.current !== null
    const untouched = sameBox && taRef.current?.value === before
    if (r.fillText !== undefined) {
      if (untouched) {
        setText(r.fillText)
        taRef.current?.focus()
      }
    } else if (r.clearText) {
      if (untouched) {
        setText('')
        void saveDraft(storage, threadId, '')
      } else if (!sameBox) {
        // The owner left this thread while it ran: its box is gone, so only a stored draft that is still the picked
        // words is cleared.
        const stored = await loadDraft(storage, threadId).catch(() => null)
        if (stored === before) void saveDraft(storage, threadId, '')
      }
    }
    // The answer belongs to the thread it was picked in; it is not shown in another thread's box.
    if (!sameBox) return
    // A sent message shows in the timeline; only controls and refusals need a line here.
    setNote(r.note && r.note.text !== 'Sent.' ? r.note : null)
  }

  // Prompt history (T3 Code's composer history): Up from an empty box recalls the owner's own sent text in this thread,
  // newest first; Down walks back to the empty draft. `at` is the place in the list (-1 = not walking) and `shown` the
  // words put in the box: any difference from the box means it was edited, which leaves history.
  const store = useTalosClient().store
  const walk = useRef<{ at: number; shown: string; thread: string }>({ at: -1, shown: '', thread: threadId })
  const sentPrompts = () =>
    (ownValue(store.getState().messages, threadNow.current) ?? [])
      .filter((m) => m.author === 'owner' && m.via !== 'share' && m.kind === 'text' && !!m.text)
      .map((m) => m.text as string)
  const recall = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return false
    const up = e.key === 'ArrowUp'
    if (!up && e.key !== 'ArrowDown') return false
    const ta = e.currentTarget
    const w = walk.current
    if (w.thread !== threadNow.current) walk.current = { at: -1, shown: '', thread: threadNow.current }
    if (w.at >= 0 && ta.value !== w.shown) w.at = -1 // edited: out of history
    if (w.at < 0 && (!up || ta.value !== '')) return false
    // Inside a recalled multi-line prompt the arrows move the caret until it is on the first (Up) or last (Down) line
    if (w.at >= 0 && ta.selectionStart !== ta.selectionEnd) return false
    if (w.at >= 0 && up && ta.value.slice(0, ta.selectionStart).includes('\n')) return false
    if (w.at >= 0 && !up && ta.value.slice(ta.selectionEnd).includes('\n')) return false
    const list = sentPrompts()
    if (up && list.length === 0) return false
    let next: number
    if (up) next = w.at < 0 ? list.length - 1 : Math.max(w.at - 1, 0)
    else next = w.at + 1 >= list.length ? -1 : w.at + 1
    const words = next < 0 ? '' : (list[next] ?? '')
    w.at = next
    w.shown = words
    ta.value = words
    setText(words)
    ta.setSelectionRange(words.length, words.length)
    return true
  }

  const fill = (text: string) => {
    setText(text)
    taRef.current?.focus()
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    // Tab completes the highlighted row into the box (Shift+Tab leaves the box, as it always did)
    const complete = e.shiftKey ? undefined : (it: PickerItem) => fill(`/${it.cmd.name} `)
    // A VM or remote desktop can report a coarse primary pointer on a computer with a mouse; a fine pointer anywhere
    // means a hardware keyboard is at hand, so Enter sends (#1319).
    const coarse =
      window.matchMedia?.('(pointer: coarse)').matches === true &&
      window.matchMedia?.('(any-pointer: fine)').matches !== true
    // Shift+Enter, and Enter on a soft keyboard, is a newline even with the Commands list open: the list never takes it
    const newline = e.key === 'Enter' && (e.shiftKey || coarse)
    if (!newline && picker.onKey(e.key, (it) => void choose(it), complete)) {
      e.preventDefault()
      return
    }
    if (recall(e)) {
      e.preventDefault()
      return
    }
    if (e.key !== 'Enter' || e.shiftKey) return
    if (coarse) return // soft keyboards: Enter is a newline
    e.preventDefault()
    void send()
  }
  return { choose, onKeyDown }
}
