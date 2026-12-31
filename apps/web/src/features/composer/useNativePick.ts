// The iPhone picker sheet closes at once, but each photo may need to download from iCloud. Keep the selection on
// record in the store until the last answer, under the thread it was
// made in: that thread's box says a photo is coming and holds Send. What answers a call no longer on record (the owner
// stopped waiting, or signed out) is dropped.
import { MAX_MESSAGE_ATTACHMENTS } from '@talos-app/protocol'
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
  if (msg === 'Reconnect to your Mac and try again.') return msg
  if (msg === STILL_READING)
    return "Couldn't attach: your phone is still getting your last photo or file. Try again in a moment."
  if (msg === 'This device has no camera.') return 'No camera is available. Choose a saved photo.'
  if (msg === 'Pick the remaining photos again.') return msg
  if (typeof msg === 'string' && msg.endsWith(' is too large to attach'))
    return 'That file is too large. Choose a smaller file.'
  return "Couldn't read that item. Pick it again."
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
  const choose = async (which: 'photos' | 'camera' | 'files', limit = MAX_MESSAGE_ATTACHMENTS) => {
    const plugin = nativePicker()
    if (!plugin) return
    const { addPick, endPick, hasPick, setNotice, setHeldSend } = useComposerStore.getState()
    const pick: PhonePick = { key: newChipKey(which), what: which === 'files' ? 'file' : 'photo' }
    addPick(threadId, pick)
    const files: File[] = []
    let failed = 0
    let notice: string | undefined
    try {
      // Older apps return the whole selection. New ones hand over one picture and a ticket for the next.
      let next: string | undefined
      for (let part = 0; part < limit; part++) {
        const result =
          which === 'photos'
            ? await plugin.pickPhotos(next ? { next } : { limit })
            : which === 'camera'
              ? await plugin.takePhoto()
              : await plugin.pickFiles()
        if (!hasPick(threadId, pick.key)) return
        failed += result.failed?.length ?? 0
        for (const file of result.files) {
          // An older picker ignores the limit. Skip decoding the excess.
          if (which === 'photos' && files.length >= limit) {
            failed++
            continue
          }
          try {
            files.push(fromNative(file))
          } catch (e) {
            if (which !== 'photos') throw e
            failed++
          }
        }
        next = result.next
        if (which !== 'photos' || !next || files.length + failed >= limit) break
      }
      if (failed)
        notice =
          failed === 1
            ? 'Couldn’t add 1 photo. Pick it again.'
            : `Couldn’t add ${failed} photos. Pick those photos again.`
    } catch (e) {
      if (!hasPick(threadId, pick.key)) return
      notice = pickErrorWords(e)
    }
    if (files.length > 0) attach(files, which !== 'files')
    if (notice) {
      setNotice(threadId, notice)
      setHeldSend(threadId, undefined) // a message waiting for its photos does not go without the missing one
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
