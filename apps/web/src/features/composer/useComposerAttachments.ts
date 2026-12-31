// Attachments: the + menu and its file inputs, files dropped on the chat, pasted files, and the over-the-cap text sent as
// a .txt file.

import { MAX_MESSAGE_ATTACHMENTS, messageFilesFit, ownValue } from '@talos-app/protocol'
import {
  type ChangeEvent,
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import type { TalosClient } from '../../lib/client.ts'
import { coarsePointer, hasKeyboardPlugin, isIosWeb, nativePicker } from '../../lib/native.ts'
import { originalPhotos } from '../../lib/originalPhotos.ts'
import { MAX_MESSAGE_CHARS, MAX_UPLOAD_BYTES } from '../../lib/socketClient.ts'
import type { Storage as AppStorage } from '../../lib/storage.ts'
import { fileKey, messageFileLimit } from '../../lib/waitingFiles.ts'
import {
  type Chip,
  EMPTY_CHIPS,
  newChipKey,
  removeChip,
  saveDraft,
  takesSlot,
  uploadChip,
  uploadChips,
  useComposerStore,
} from './composerStore.ts'
import { replaceSelection } from './editText.ts'
import { dropKept, keepWords } from './fileWords.ts'
import { composeWithQuotes, type TerminalQuote } from './terminalQuote.ts'
import {
  COULDNT_SAVE_WORDS,
  droppedFiles,
  FILE_BUDGET,
  FOLDER_PASTE_WORDS,
  FOLDER_WORDS,
  fileBudgetNote,
  isFilesLine,
  notAddedWords,
  onlyFileNames,
  pastedFolderNote,
  tooBigNote,
} from './uploadError.ts'
import { useNativePick } from './useNativePick.ts'
import type { ComposerPaste } from './usePageInput.ts'

/** The first text file is message.txt, the next message-2.txt, and so on: the lowest name no chip has. */
function nextTextName(taken: string[]): string {
  if (!taken.includes('message.txt')) return 'message.txt'
  for (let n = 2; ; n++) if (!taken.includes(`message-${n}.txt`)) return `message-${n}.txt`
}

const LONG_PASTE = 8_000
const fileInfo = (file: File) => ({ size: file.size, mime: file.type, kind: 'file' })

function restoredText(c: Chip, cur: string) {
  const words = c.fromText ?? ''
  const at = c.paste
  if (at && cur === at.draft) return cur.slice(0, at.start) + words + cur.slice(at.start)
  return cur ? [words, cur].join('\n\n') : words
}

export function useComposerAttachments(o: {
  client: TalosClient
  storage: AppStorage
  threadId: string
  text: string
  quotes?: TerminalQuote[]
  taRef: RefObject<HTMLTextAreaElement | null>
  setText: Dispatch<SetStateAction<string>>
  setError: Dispatch<SetStateAction<string | null>>
  /** Takes a paste that holds a well-known key, which then does not go into the box (PastedKeyLine.tsx). */
  holdKey: (pasted: string) => boolean
}) {
  const { client, storage, threadId, text, quotes = [], taRef, setText, setError, holdKey } = o
  // The + menu. Its three file inputs live OUTSIDE the popover (always mounted): the menu closes the moment a choice is
  // made, and an input unmounted with it would never deliver the picked files (iOS returns from the picker later).
  const [menuOpen, setMenuOpen] = useState(false)
  const pickers = {
    photos: useRef<HTMLInputElement>(null),
    camera: useRef<HTMLInputElement>(null),
    files: useRef<HTMLInputElement>(null),
  }
  const choseOnce = useRef(false) // a choice closed the menu: Radix must not hand focus back to the + button

  // The thread the box shows now: what an async step finds out after an await belongs to the thread it started in.
  const threadNow = useRef(threadId)
  threadNow.current = threadId
  const chipsNow = () => ownValue(useComposerStore.getState().chips, threadId) ?? EMPTY_CHIPS
  const limit = () => messageFileLimit(client.store.getState())
  // A failed chip takes a slot too. A lost file cannot be retried and takes none.
  const slotsTaken = () => chipsNow().filter(takesSlot).length
  const reserved = () =>
    chipsNow()
      .filter(takesSlot)
      .flatMap((c) => c.ref ?? c.local?.ref ?? (c.file ? fileInfo(c.file) : []))
  const fits = (file: File) => messageFilesFit([...reserved(), fileInfo(file)])
  // `photos`: picked with the camera or from the photo library, so made smaller first unless the owner turned that off.
  const attach = async (files: FileList | File[] | null, photos = false) => {
    if (!files) return
    const shrink = photos && !originalPhotos()
    const list = Array.from(files)
    // The line about an earlier folder is stale once files are added; a folder in this same drop is said right after.
    if (list.length > 0) setError((e) => (e === FOLDER_WORDS || e === FOLDER_PASTE_WORDS ? null : e))
    // Only what fits is uploaded; the rest is said, in numbers, before anything goes up. The count and the chips are made with
    // no await between them, so another attach can not take the same slots.
    const max = limit()
    const room = Math.max(0, max - slotsTaken())
    const picked: File[] = []
    const filesHere = reserved()
    let overBudget: string | undefined
    for (const file of list) {
      if (picked.length >= room) break
      if (file.size <= MAX_UPLOAD_BYTES) {
        const info = fileInfo(file)
        const reason = fileBudgetNote([...filesHere, info])
        if (reason) {
          overBudget ??= reason
          continue
        }
        filesHere.push(info)
      }
      picked.push(file)
    }
    const leftOut = list.length - picked.length
    if (leftOut > 0) {
      const note = overBudget
        ? `${overBudget} ${leftOut}${leftOut === 1 ? ' file was left out.' : ' files were left out.'}`
        : notAddedWords(leftOut, max)
      useComposerStore.getState().setNotice(threadId, note)
      // a message waiting for its files does not go without these: the owner sees the line and presses Send again
      useComposerStore.getState().setHeldSend(threadId, undefined)
    }
    await uploadChips(client, threadId, picked, shrink)
  }
  // The line about a folder or how many files fit is about this thread's files: it does not go along to the next thread.
  // biome-ignore lint/correctness/useExhaustiveDependencies: threadId is the trigger; setError is a state setter
  useEffect(() => () => setError((e) => (e !== null && isFilesLine(e) ? null : e)), [threadId])
  const boxValue = () => taRef.current?.value ?? ''
  // Only an explicit request can turn the entire draft into a file.
  const sendAsFile = async () => {
    const body = taRef.current?.value ?? text
    // A text file left over from an earlier try (failed, or its words never left the box) is replaced, not added to: two
    // copies of the paste is never wanted. A file whose words HAVE left the box is the only copy of them and stays.
    for (const c of chipsNow().filter((x) => x.fromText !== undefined && !x.kept)) removeChip(threadId, c.key)
    if (slotsTaken() >= limit()) {
      setError(notAddedWords(1, limit())) // nothing uploads; the words stay in the box
      return
    }
    const name = nextTextName(chipsNow().map((c) => c.name))
    const key = newChipKey(name)
    const file = new File([body], name, { type: 'text/plain' })
    if (file.size <= MAX_UPLOAD_BYTES && !fits(file)) return setError(FILE_BUDGET)
    if (await uploadChip(client, threadId, file, undefined, body, key)) await keepAndClear(key, body)
  }
  /**
   * The text went up as a file: keep its words aside FIRST, then empty the box, unless the owner has changed the words since.
   * If the words cannot be kept, nothing moves: the box keeps them and the file goes. If the owner typed while they were
   * being kept, or the file or the thread is gone, the words are still in the box, so the entry is dropped (it would only
   * duplicate them on a Remove or a reload).
   */
  const keepAndClear = async (key: string, body: string) => {
    if (boxValue() !== body) return
    try {
      await keepWords(storage, threadId, key, body)
    } catch {
      removeChip(threadId, key)
      if (threadNow.current === threadId) setError(COULDNT_SAVE_WORDS)
      return
    }
    const stillHere = threadNow.current === threadId && boxValue() === body && chipsNow().some((c) => c.key === key)
    if (!stillHere) {
      await dropKept(storage, threadId, [key]).catch(() => {})
      return
    }
    useComposerStore.getState().setChips(threadId, (cur) => cur.map((c) => (c.key === key ? { ...c, kept: true } : c)))
    setText('')
    void saveDraft(storage, threadId, '')
  }
  /**
   * Remove discards a pasted attachment. Undo and recovery put the words back before dropping the saved copy.
   * Removing a file made from the whole draft still restores that draft.
   */
  const removeFileChip = (c: Chip, discardPaste = false) => {
    removeChip(threadId, c.key)
    if (c.local) void storage.del('drafts', fileKey(threadId, c.key)).catch(() => {})
    setError((e) => (e !== null && isFilesLine(e) ? null : e)) // a line about how many files fit is stale once one goes
    if (!c.kept || c.fromText === undefined || threadNow.current !== threadId) return
    if (discardPaste && c.paste) {
      void dropKept(storage, threadId, [c.key]).catch(() => {})
      return
    }
    const restore = (cur: string) => restoredText(c, cur)
    const merged = restore(boxValue())
    setText(restore)
    void saveDraft(storage, threadId, merged)
      .then(() => dropKept(storage, threadId, [c.key]))
      .catch(() => {})
  }
  // Files dropped anywhere on the chat (see DropZone) come in through the same flow as the + button.
  const dropped = useComposerStore((s) => ownValue(s.dropped, threadId))
  const takeDropped = useComposerStore((s) => s.takeDropped)
  // biome-ignore lint/correctness/useExhaustiveDependencies: attach reads fresh state through setChips only
  useEffect(() => {
    if (!dropped || dropped.length === 0) return
    const focus = useComposerStore.getState().takeDropFocus(threadId)
    void attach(takeDropped(threadId))
    if (focus) setTimeout(() => taRef.current?.focus(), 0) // a screenshot from the Mac app: ready for a line of text
  }, [dropped, takeDropped, threadId])
  // Reserve the slot immediately. Keep the paste separately from the draft so typing can continue during the upload.
  const attachPaste = async (file: File, words: string, paste: NonNullable<Chip['paste']>) => {
    const key = newChipKey(file.name)
    const chip: Chip = { key, file, name: file.name, state: 'uploading', fromText: words, kept: true, paste }
    useComposerStore.getState().setChips(threadId, (cur) => [...cur, chip])
    try {
      await keepWords(storage, threadId, key, words)
    } catch {
      if (!chipsNow().some((c) => c.key === key)) return
      if (threadNow.current === threadId && taRef.current) {
        removeFileChip(chip)
        setError(COULDNT_SAVE_WORDS)
      } else {
        useComposerStore
          .getState()
          .setChips(threadId, (cur) =>
            cur.map((c) => (c.key === key ? { ...c, file: undefined, state: 'error', note: COULDNT_SAVE_WORDS } : c)),
          )
      }
      return
    }
    if (chipsNow().some((c) => c.key === key)) await uploadChip(client, threadId, file, key, words)
  }
  const onPaste = (e: ComposerPaste) => {
    let copied: File[] = [] // folders among them, by name only
    try {
      copied = Array.from(e.clipboardData.files)
      if (copied.length > 0) {
        const { files, folders } = droppedFiles(e.clipboardData)
        e.preventDefault() // else the browser pastes the files' names
        void attach(files)
        if (folders > 0) useComposerStore.getState().setNotice(threadId, pastedFolderNote())
      }
    } catch {
      // A lazily rendered clipboard (dictation tools) can refuse the file list: it is plain text, let the box take it.
    }
    // Insert plain text ourselves, synchronously. Chrome's default paste re-reads the system clipboard and silently
    // drops the insert if it changed meanwhile, which dictation tools do (they restore the old clipboard right after).
    let pasted = ''
    try {
      pasted = e.clipboardData.getData('text/plain')
    } catch {
      // Unreadable clipboard: leave it to the browser's default paste.
    }
    if (pasted === '' || (copied.length > 0 && onlyFileNames(pasted, copied))) return
    e.preventDefault()
    if (holdKey(pasted)) return
    const ta = e.currentTarget
    const { value: draft, selectionStart: start, selectionEnd: end } = ta
    const words = pasted.replace(/\r\n?/g, '\n')
    const next = draft.slice(0, start) + words + draft.slice(end)
    if (words.length > LONG_PASTE || !composeWithQuotes(next, quotes).ok) {
      const file = new File([pasted], nextTextName(chipsNow().map((c) => c.name)), { type: 'text/plain' })
      if (slotsTaken() >= limit()) setError(notAddedWords(1, limit()))
      else if (file.size > MAX_UPLOAD_BYTES) setError(tooBigNote())
      else if (!fits(file)) setError(FILE_BUDGET)
      else {
        void attachPaste(file, words, { draft, start })
        return
      }
    }
    insert(ta, pasted)
  }
  const insert = (ta: HTMLTextAreaElement, words: string) => {
    replaceSelection(ta, words)
    setText(ta.value) // the auto-grow effect runs off `text`
  }
  /** "Paste anyway" on a held paste: into the box where the caret was, as the paste would have gone. */
  const pasteHeld = (words: string) => {
    const ta = taRef.current
    if (!ta) return
    ta.focus({ preventScroll: true }) // the editing command writes into the focused box; it keeps its caret and selection
    insert(ta, words)
  }
  // The picker is over (files chosen or dismissed): the menu is closed, and typing continues in the box.
  // biome-ignore lint/correctness/useExhaustiveDependencies: taRef is stable; the list is kept as it was
  const pickerDone = useCallback(() => {
    setMenuOpen(false)
    // In the shell the plugin resizes the view with the keyboard, so refocusing is measured safe. Elsewhere on touch
    // (Safari, Home Screen) the refocus is unmeasured and main does not do it: skip it. Desktop keeps it.
    if (hasKeyboardPlugin() || !coarsePointer()) taRef.current?.focus({ preventScroll: true })
  }, [])
  // Safari opens its combined photo, camera and file sheet from the plain files input, and does not say which was used.
  const iosWeb = !nativePicker() && isIosWeb()
  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    void attach(e.target.files, iosWeb || e.target !== pickers.files.current)
    e.target.value = ''
    pickerDone()
  }
  const native = useNativePick({ threadId, attach: (files, photos) => void attach(files, photos), pickerDone })
  const choosePicker = (which: keyof typeof pickers) => {
    choseOnce.current = menuOpen
    // The picker opens FIRST, inside the tap: closing the menu first can cost iOS the gesture, and the first tap did nothing.
    if (!nativePicker()) pickers[which].current?.click()
    else if (which === 'photos') {
      const free = limit() - slotsTaken()
      const pictures = reserved().filter((f) => f.kind === 'image' || f.mime.toLowerCase().startsWith('image/')).length
      const room = Math.min(free, MAX_MESSAGE_ATTACHMENTS - pictures)
      if (room > 0) void native.choose(which, room)
      else {
        setError(
          free <= 0
            ? `Only ${limit()} files fit in one message.`
            : `Only ${MAX_MESSAGE_ATTACHMENTS} pictures fit in one message.`,
        )
        pickerDone()
      }
    } else void native.choose(which)
    setMenuOpen(false)
  }
  // `cancel` fires on a dismissed picker (Safari 16.4+, Chromium); nothing else reports it. The listener goes on
  // through the ref, every time an input mounts.
  const pickerRef = (which: keyof typeof pickers) => (n: HTMLInputElement | null) => {
    pickers[which].current = n
    n?.addEventListener('cancel', pickerDone) // same function, same node: adding twice is a no-op
  }

  return {
    iosWeb,
    menuOpen,
    setMenuOpen,
    choseOnce,
    sendAsFile,
    keepAndClear,
    removeFileChip,
    canRestore: (chip: Chip) =>
      (chip.fromText?.length ?? 0) <= MAX_MESSAGE_CHARS && composeWithQuotes(restoredText(chip, text), quotes).ok,
    onPaste,
    pasteHeld,
    onPick,
    choosePicker,
    stopWaiting: native.stopWaiting,
    pickerRef,
  }
}
