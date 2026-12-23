// A pick from the iPhone app's own pickers. The picker sheet closes at once, but the plugin answers only when every photo has
// been read (one kept in iCloud is downloaded first). The call is on record in the store until then, under the thread it was
// made in: that thread's box says a photo is coming and holds Send. What answers a call no longer on record (the owner
// stopped waiting, or signed out) is dropped.
import { useRef } from 'react'
import { type NativePickedFile, nativePicker } from '../../lib/native.ts'
import { newChipKey, type PhonePick, useComposerStore } from './composerStore.ts'

const fromNative = (f: NativePickedFile) => {
  const bin = atob(f.base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new File([bytes], f.name, { type: f.mime })
}

/** The plugin's refusal of a second call (TalosPicker.swift). It can outlast "Stop waiting": the phone is still reading. */
const STILL_READING = 'a picker is already open'
const pickErrorWords = (e: unknown): string => {
  const msg = (e as { message?: string } | null)?.message
  if (msg === STILL_READING)
    return "Couldn't attach: your phone is still getting your last photo or file. Try again in a moment."
  return msg ? `Couldn't attach: ${msg}` : "Couldn't attach that"
}

export function useNativePick(o: {
  threadId: string
  /** Puts the files in this thread's box. The chip that holds Send next is made before it returns. */
  attach: (files: File[], photos: boolean) => void
  /** The picker is over: typing continues in the box. */
  pickerDone: () => void
}) {
  const { threadId, attach, pickerDone } = o
  const threadNow = useRef(threadId)
  threadNow.current = threadId
  const choose = async (which: 'photos' | 'camera' | 'files') => {
    const plugin = nativePicker()
    if (!plugin) return
    const { addPick, endPick, hasPick, setNotice } = useComposerStore.getState()
    const pick: PhonePick = { key: newChipKey(which), what: which === 'files' ? 'file' : 'photo' }
    addPick(threadId, pick)
    try {
      const run = which === 'photos' ? plugin.pickPhotos : which === 'camera' ? plugin.takePhoto : plugin.pickFiles
      const { files } = await run.call(plugin)
      if (!hasPick(threadId, pick.key)) return
      if (files.length > 0) attach(files.map(fromNative), which !== 'files')
    } catch (e) {
      if (!hasPick(threadId, pick.key)) return
      setNotice(threadId, pickErrorWords(e)) // this thread's box shows it, now or when it is next opened
    }
    endPick(threadId, pick.key)
    if (threadNow.current === threadId) pickerDone() // never the focus or the menu of another thread's box
  }
  const stopWaiting = () => {
    useComposerStore.getState().clearPicks(threadId)
    pickerDone()
  }
  return { choose, stopWaiting }
}
