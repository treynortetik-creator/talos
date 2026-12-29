// The pickers take their keys first. Return continues a list. Elsewhere it sends on desktop unless the owner chose
// Command+Return. Shift+Return and a phone's Return start a new line.

import { ownValue } from '@talos-app/protocol'
import { type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction, useEffect, useRef } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { composerRequiresModifier, getSendShortcut } from '../../lib/sendShortcut.ts'
import type { Storage as AppStorage } from '../../lib/storage.ts'
import { reactEscapeIntent } from '../../ui/keys.ts'
import type { PickerItem, useSlashPicker } from '../session/SlashPicker.tsx'
import { scrollTimeline, timelinePageKey, useTimelineScroller } from '../threads/timelineScroll.tsx'
import { loadDraft, saveDraft } from './composerStore.ts'
import { editList } from './listItem.ts'
import type { ThreadMentionPickerState } from './ThreadMentionPicker.tsx'
import type { Note } from './useComposerSend.ts'
import type { ComposerStop } from './useComposerStop.ts'

const MAX_RECALL_PAGES = 5

/**
 * A touch keyboard only. A VM or remote desktop can report a coarse primary pointer on a computer with a mouse; a fine
 * pointer anywhere means a hardware keyboard is at hand, so Enter can send (#1319).
 */
export const touchKeyboardOnly = () =>
  window.matchMedia?.('(pointer: coarse)').matches === true &&
  window.matchMedia?.('(any-pointer: fine)').matches !== true

export function useComposerKeyboard(o: {
  picker: ReturnType<typeof useSlashPicker>
  /** The `@` list of threads: open, it takes its keys first. */
  mentions: ThreadMentionPickerState
  storage: AppStorage
  threadId: string
  taRef: RefObject<HTMLTextAreaElement | null>
  setText: Dispatch<SetStateAction<string>>
  setNote: Dispatch<SetStateAction<Note | null>>
  setError: Dispatch<SetStateAction<string | null>>
  /** True when a message was accepted (sent or queued); not when it was refused or had to wait. */
  send: () => Promise<boolean | undefined>
  /** The box holds something only a message takes along (a file, a quote, a reply): a picked skill goes out through Send. */
  carries: boolean
  /** Says that a file which failed to upload was left behind; false when there is none. */
  noteNotUploaded: () => boolean
  /** Command+S (Ctrl+S): what the box holds is saved for later. */
  saveForLater: () => void
  /** Set while a waiting message is edited: Esc ends the edit, and the agent goes on. */
  cancelEdit?: (() => void) | undefined
  /** Esc stops the turn the thread's session is on, when a stop would be sent. */
  stop: ComposerStop
}) {
  const scroller = useTimelineScroller()
  const { picker, storage, threadId, taRef, setText, setNote, setError, send, carries, noteNotUploaded, stop } = o
  const { mentions, saveForLater, cancelEdit } = o
  // The thread the box shows now. A picked command can take minutes at the Mac; by then the box may be another thread's.
  const threadNow = useRef(threadId)
  threadNow.current = threadId
  // A pick that has not answered yet: a second Enter (or a click) on the same row must not run the command again.
  const picking = useRef(false)
  const choose = async (item: PickerItem) => {
    if (picking.current) return
    const skill = !item.disabled && item.cmd.source !== 'builtin'
    // while a waiting message is edited, a picked skill is that message's new words, never a second message
    if (skill && (carries || cancelEdit) && taRef.current) {
      // The same message the Send button makes of this draft. Until it is accepted the pick is held: when Send has to wait,
      // refuses, or gives the words back, the next Enter or Send runs this row, not another one its name also fits.
      const words = `/${item.cmd.name}`
      taRef.current.value = words
      setText(words)
      picker.hold(item, words)
      setNote(null)
      if (await send()) picker.release(item)
      return
    }
    picking.current = true
    try {
      await chooseNow(item)
    } finally {
      picking.current = false
    }
  }
  const chooseNow = async (item: PickerItem) => {
    const before = taRef.current?.value ?? ''
    setError(null) // before it runs, as Send does: a send that fails while it runs keeps its line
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
      picker.release(item)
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
    if (r.note?.kind === 'ok' && item.cmd.source !== 'builtin' && noteNotUploaded()) return
    // A sent message shows in the timeline; only controls and refusals need a line here.
    setNote(r.note && r.note.text !== 'Sent.' ? r.note : null)
  }

  // Prompt history (T3 Code's composer history): Up from an empty box recalls the owner's own sent text in this thread,
  // newest first; Down walks back to the empty draft. `at` is the place in the list (-1 = not walking) and `shown` the
  // words put in the box: any difference from the box means it was edited, which leaves history.
  const client = useTalosClient()
  const store = client.store
  const walk = useRef<{ at: number; shown: string; thread: string }>({ at: -1, shown: '', thread: threadId })
  const sentPrompts = (thread: string = threadNow.current) =>
    (ownValue(store.getState().messages, thread) ?? [])
      .filter((m) => m.author === 'owner' && m.via !== 'share' && m.kind === 'text' && !!m.text)
      .map((m) => m.text as string)
  // This device holds only a thread's newest rows (a busy thread's last prompt can lie beyond them; a new device holds
  // none), so an Up with no prompt at hand asks for older rows, a few pages at most, and recalls the newest prompt found.
  const looking = useRef(false)
  const recallOlder = async (thread: string) => {
    if (looking.current) return
    looking.current = true
    try {
      for (let page = 0; page < MAX_RECALL_PAGES && sentPrompts(thread).length === 0; page++) {
        const held = ownValue(store.getState().messages, thread) ?? []
        const first = held.reduce<number | undefined>(
          (n, m) => (m.seq === undefined ? n : n === undefined ? m.seq : Math.min(n, m.seq)),
          undefined,
        )
        const res = await client.loadHistory(thread, first)
        if (!res.hasMore || res.stale || res.unavailable) break
      }
    } catch {
      // no older rows to be had: the box stays as it is
    } finally {
      looking.current = false
    }
    // Words typed, or another thread opened, while the rows loaded: leave the box alone
    const ta = taRef.current
    const newest = sentPrompts(thread).at(-1)
    if (!ta || newest === undefined || threadNow.current !== thread || ta.value !== '' || walk.current.at >= 0) return
    const list = sentPrompts(thread)
    walk.current = { at: list.length - 1, shown: newest, thread }
    ta.value = newest
    setText(newest)
    ta.setSelectionRange(newest.length, newest.length)
  }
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
    if (up && list.length === 0) {
      void recallOlder(threadNow.current)
      return true
    }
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

  /** Enter on a name that is only close to what was typed puts it in the box to be seen; the next Enter runs that row. */
  const fillGuess = (item: PickerItem) => {
    const words = `/${item.cmd.name}`
    picker.hold(item, words)
    fill(words)
  }

  /** Enter or the Send button: a pick still waiting in the box runs as that pick, anything else goes as it reads. */
  const submit = () => void (picker.held ? choose(picker.held) : send())

  // Some phone keyboards give only a native beforeinput for Return. Never infer a key from changed text
  // (dictation, replacements and pastes), or edit a word the keyboard is still composing.
  const composing = useRef(false)
  const listReturn = useRef(false)
  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    const start = () => {
      composing.current = true
    }
    const end = () => {
      composing.current = false
    }
    const before = (e: InputEvent) => {
      if (e.inputType !== 'insertLineBreak' && e.inputType !== 'insertParagraph') return
      if (e.isComposing || composing.current || !e.cancelable || e.defaultPrevented || !touchKeyboardOnly()) return
      if (editList(ta, 'continue')) {
        e.preventDefault()
        setText(ta.value)
      }
    }
    ta.addEventListener('compositionstart', start)
    ta.addEventListener('compositionend', end)
    ta.addEventListener('blur', end)
    ta.addEventListener('beforeinput', before)
    return () => {
      ta.removeEventListener('compositionstart', start)
      ta.removeEventListener('compositionend', end)
      ta.removeEventListener('blur', end)
      ta.removeEventListener('beforeinput', before)
    }
  }, [taRef, setText])

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    // Holding Return through the end of a list must never send the draft.
    if (e.key === 'Enter' && e.repeat && listReturn.current) return e.preventDefault()
    listReturn.current = false
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault() // never the browser's "save page"
      if (!e.repeat) saveForLater()
      return
    }
    // Tab completes the highlighted row into the box (Shift+Tab leaves the box, as it always did)
    const complete = e.shiftKey ? undefined : (it: PickerItem) => fill(`/${it.cmd.name} `)
    const coarse = touchKeyboardOnly()
    // Shift+Enter, and Enter on a soft keyboard, is a newline even with the Commands list open: the list never takes it
    const newline = e.key === 'Enter' && (e.shiftKey || coarse)
    if (!newline && mentions.onKey(e)) {
      e.preventDefault()
      return
    }
    // A held Enter repeats keydown: only the first press picks a row
    if (e.key === 'Enter' && e.repeat && (picker.held || (picker.open && picker.items.length > 0))) {
      e.preventDefault()
      return
    }
    if (!newline && picker.onKey(e.key, picker.guessing ? fillGuess : (it) => void choose(it), complete)) {
      e.preventDefault()
      return
    }
    if (!e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'Enter' || e.key === 'Tab')) {
      const action = e.key === 'Enter' ? 'continue' : e.shiftKey ? 'outdent' : 'indent'
      if (editList(e.currentTarget, action)) {
        listReturn.current = e.key === 'Enter'
        e.preventDefault()
        setText(e.currentTarget.value)
        return
      }
    }
    // a modified or held Esc never acts (ui/keys.ts)
    const esc = cancelEdit || stop.can ? reactEscapeIntent(e, '') : 'ignore'
    if (esc !== 'ignore') {
      e.preventDefault()
      if (esc === 'close') (cancelEdit ?? stop.stop)()
      return
    }
    // Page Up/Down (and Home/End at the box's edges) scroll the conversation so the reply can be re-read while typing;
    // with the Commands list open they are left alone (the list does not use them)
    const page = scroller?.current && !picker.open ? timelinePageKey(e, e.currentTarget) : null
    if (page && scroller?.current) {
      e.preventDefault()
      scrollTimeline(scroller.current, page)
      return
    }
    if (recall(e)) {
      e.preventDefault()
      return
    }
    if (e.key !== 'Enter' || e.shiftKey) return
    if (coarse) return // soft keyboards: Enter is a newline
    // The owner chose Command+Enter for this text: Enter alone is a newline
    if (!e.metaKey && !e.ctrlKey && composerRequiresModifier(getSendShortcut(), e.currentTarget.value)) return
    e.preventDefault()
    submit()
  }
  return { choose, submit, onKeyDown }
}
