// Attachments: the + menu and its file inputs, files dropped on the chat, pasted images, and the over-the-cap text sent as
// a .txt file.

import { MAX_MESSAGE_ATTACHMENTS, ownValue } from '@talos-app/protocol'
import {
  type ChangeEvent,
  type ClipboardEvent,
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import type { TalosClient } from '../../lib/client.ts'
import { coarsePointer, hasKeyboardPlugin, isIosWeb, type NativePickedFile, nativePicker } from '../../lib/native.ts'
import type { Storage as AppStorage } from '../../lib/storage.ts'
import {
  type Chip,
  composerResets,
  EMPTY_CHIPS,
  newChipKey,
  removeChip,
  saveDraft,
  uploadChip,
  useComposerStore,
} from './composerStore.ts'
import { dropKept, keepWords } from './fileWords.ts'
import { COULDNT_SAVE_WORDS, isFileLimitWords, notAddedWords } from './uploadError.ts'

/** The first text file is message.txt, the next message-2.txt, and so on: the lowest name no chip has. */
function nextTextName(taken: string[]): string {
  if (!taken.includes('message.txt')) return 'message.txt'
  for (let n = 2; ; n++) if (!taken.includes(`message-${n}.txt`)) return `message-${n}.txt`
}

export function useComposerAttachments(o: {
  client: TalosClient
  storage: AppStorage
  threadId: string
  text: string
  taRef: RefObject<HTMLTextAreaElement | null>
  setText: Dispatch<SetStateAction<string>>
  setError: Dispatch<SetStateAction<string | null>>
}) {
  const { client, storage, threadId, text, taRef, setText, setError } = o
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
  // A chip of any state takes a slot: a failed one can be retried and come back ready.
  const attach = async (files: FileList | File[] | null) => {
    if (!files) return
    const resetsAtStart = composerResets()
    const list = Array.from(files)
    // Only what fits is uploaded; the rest is said, in numbers, before anything goes up.
    const room = Math.max(0, MAX_MESSAGE_ATTACHMENTS - chipsNow().length)
    const leftOut = Math.max(0, list.length - room)
    if (leftOut > 0) setError(notAddedWords(leftOut))
    let left = leftOut
    for (const file of list.slice(0, room)) {
      if (composerResets() !== resetsAtStart) return // a sign-out wiped the composer: the rest are not attached
      // Another attach may have taken the slots meanwhile. The check and the chip are made with no await between them.
      if (chipsNow().length >= MAX_MESSAGE_ATTACHMENTS) {
        left++
        continue
      }
      await uploadChip(client, threadId, file)
    }
    if (left > leftOut && threadNow.current === threadId) setError(notAddedWords(left)) // a slow attach tells its own thread only
  }
  const boxValue = () => taRef.current?.value ?? ''
  // A paste over the cap: the text goes up as a .txt attachment, the box keeps it until that has arrived and its words are kept.
  const sendAsFile = async () => {
    const body = taRef.current?.value ?? text
    // A text file left over from an earlier try (failed, or its words never left the box) is replaced, not added to: two
    // copies of the paste is never wanted. A file whose words HAVE left the box is the only copy of them and stays.
    for (const c of chipsNow().filter((x) => x.fromText !== undefined && !x.kept)) removeChip(threadId, c.key)
    if (chipsNow().length >= MAX_MESSAGE_ATTACHMENTS) {
      setError(notAddedWords(1)) // nothing uploads; the words stay in the box
      return
    }
    const name = nextTextName(chipsNow().map((c) => c.name))
    const key = newChipKey(name)
    const file = new File([body], name, { type: 'text/plain' })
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
   * Remove on a chip. A file whose words had left the box gives them back, from the chip's own copy, in front of what the
   * box holds, only while this thread's box is the one open. The draft is saved with them before the entry is dropped; if
   * the thread was left, or the save fails, the entry stays and the thread's next open puts the words back.
   */
  const removeFileChip = (c: Chip) => {
    removeChip(threadId, c.key)
    setError((e) => (e !== null && isFileLimitWords(e) ? null : e)) // a line about how many files fit is stale once one goes
    if (!c.kept || c.fromText === undefined || threadNow.current !== threadId) return
    const words = c.fromText
    const merged = boxValue().trim() ? `${words}\n\n${boxValue()}` : words
    setText((cur) => (cur.trim() ? `${words}\n\n${cur}` : words))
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
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    let imgs: File[] = []
    try {
      imgs = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/'))
    } catch {
      // A lazily rendered clipboard (dictation tools) can refuse the file list: it is plain text, let the box take it.
    }
    if (imgs.length > 0) {
      e.preventDefault()
      void attach(imgs)
      return
    }
    // Insert plain text ourselves, synchronously. Chrome's default paste re-reads the system clipboard and silently
    // drops the insert if it changed meanwhile, which dictation tools do (they restore the old clipboard right after).
    let pasted = ''
    try {
      pasted = e.clipboardData.getData('text/plain')
    } catch {
      // Unreadable clipboard: leave it to the browser's default paste.
    }
    if (pasted === '') return
    e.preventDefault()
    const ta = e.currentTarget
    ta.setRangeText(pasted, ta.selectionStart, ta.selectionEnd, 'end')
    setText(ta.value) // the auto-grow effect runs off `text`
  }
  // The picker is over (files chosen or dismissed): the menu is closed, and typing continues in the box.
  // biome-ignore lint/correctness/useExhaustiveDependencies: taRef is stable; the list is kept as it was
  const pickerDone = useCallback(() => {
    setMenuOpen(false)
    // In the shell the plugin resizes the view with the keyboard, so refocusing is measured safe. Elsewhere on touch
    // (Safari, Home Screen) the refocus is unmeasured and main does not do it: skip it. Desktop keeps it.
    if (hasKeyboardPlugin() || !coarsePointer()) taRef.current?.focus({ preventScroll: true })
  }, [])
  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    void attach(e.target.files)
    e.target.value = ''
    pickerDone()
  }
  // What + shows, per platform. 'native': the iPhone app, our one menu and each choice one native picker (TalosPicker, no
  // iOS sheet). 'ios-web': iPhone Safari, where iOS's own sheet on one plain file input is the single menu (Take Photo
  // lives in that sheet). 'menu': desktop and everything else, our popover over three inputs.
  const attachMode = (): 'native' | 'ios-web' | 'menu' => (nativePicker() ? 'native' : isIosWeb() ? 'ios-web' : 'menu')
  const fromNative = (f: NativePickedFile) => {
    const bin = atob(f.base64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new File([bytes], f.name, { type: f.mime })
  }
  const chooseNative = async (which: keyof typeof pickers) => {
    const plugin = nativePicker()
    if (!plugin) return
    try {
      const run = which === 'photos' ? plugin.pickPhotos : which === 'camera' ? plugin.takePhoto : plugin.pickFiles
      const { files } = await run.call(plugin)
      if (files.length > 0) void attach(files.map(fromNative))
    } catch (e) {
      const msg = (e as { message?: string } | null)?.message
      setError(msg ? `Couldn't attach: ${msg}` : "Couldn't attach that")
    } finally {
      pickerDone()
    }
  }
  const choosePicker = (which: keyof typeof pickers) => {
    choseOnce.current = true
    // The picker opens FIRST, inside the tap: closing the menu first can cost iOS the gesture, and the first tap did nothing.
    if (nativePicker()) void chooseNative(which)
    else pickers[which].current?.click()
    setMenuOpen(false)
  }
  /** iPhone Safari: the + button is the picker. One input, no accept, multiple: iOS's sheet offers photos, camera, files. */
  const openIosSheet = () => pickers.files.current?.click()
  // `cancel` fires on a dismissed picker (Safari 16.4+, Chromium); nothing else reports it. The inputs are unmounted
  // while a voice note is locked and come back new, so the listener goes on through the ref, every time one mounts.
  const pickerRef = (which: keyof typeof pickers) => (n: HTMLInputElement | null) => {
    pickers[which].current = n
    n?.addEventListener('cancel', pickerDone) // same function, same node: adding twice is a no-op
  }

  return {
    attachMode,
    openIosSheet,
    menuOpen,
    setMenuOpen,
    choseOnce,
    sendAsFile,
    keepAndClear,
    removeFileChip,
    onPaste,
    onPick,
    choosePicker,
    pickerRef,
  }
}
