import type { AttachmentRefT } from '@talos-app/protocol'
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isNativeShell } from '../../lib/native.ts'
import type { GateState } from './media.ts'
import {
  DeliveryError,
  type DeliveryMode,
  deliveryMode,
  fetchAttachmentFile,
  nativeShareMedia,
  prepareTimeoutFor,
  SHARE_MEDIA_DONE_EVENT,
  safeFileName,
  shareFileNow,
} from './shareAttachment.ts'

export const MANUAL_SHARE_HELP = "Open the file, then use Safari's share button."
const EXPIRED = 'This file has expired; ask your agent to send it again.'

// One native share runs at a time (the shell ignores a second request too), so the busy flag is shared by every attachment.
// What ends it lives here with it, not in a mounted hook: the shell's answer, or the download budget running out. Leaving the
// thread before the shell answers must not leave the flag set, or every later Share does nothing until the app restarts.
let nativePending = false
function startNativeShare(att: AttachmentRefT, done: (note: DeliveryNote) => void) {
  const finish = (note: DeliveryNote) => {
    window.removeEventListener(SHARE_MEDIA_DONE_EVENT, settle)
    clearTimeout(timer)
    nativePending = false
    done(note)
  }
  const settle = (event: Event) =>
    finish(
      (event as CustomEvent).detail === 'unverified'
        ? { kind: 'error', text: 'Reconnect to your Mac and try again.' }
        : null,
    )
  nativePending = true
  window.addEventListener(SHARE_MEDIA_DONE_EVENT, settle)
  const timer = setTimeout(() => finish(null), prepareTimeoutFor(att.size) + 10_000) // an older shell never answers
  if (!nativeShareMedia(att)) finish({ kind: 'error', text: "Couldn't open the share sheet. Update the app." })
}

export type DeliveryNote = { kind: 'info' | 'error'; text: string; manual?: boolean } | null

/**
 * Everything one attachment's Share / Download control needs. One control per attachment: the thread view puts it under the
 * attachment, a file chip becomes it. `onClick` is meant for an `<a href download>`: the plain download is the anchor's own
 * default, taken only in 'link' mode; the other modes cancel it and do their own thing.
 *
 * Start preparing on pointer-down. Safari needs the File synchronously inside the click. If it is still on the way,
 * the owner taps again once it arrives.
 */
export function useDelivery(att: AttachmentRefT, gateState: GateState) {
  const mode: DeliveryMode = useMemo(() => deliveryMode(), [])
  const [file, setFile] = useState<File | null>(null)
  const [preparing, setPreparing] = useState(false)
  const [note, setNote] = useState<DeliveryNote>(null)
  const [nativeBusy, setNativeBusy] = useState(false)
  const ac = useRef<AbortController | null>(null)
  const ready = gateState === 'ready'
  const fileRef = useRef<File | null>(null)

  const prepare = useCallback(async () => {
    if (ac.current || fileRef.current) return
    const mine = new AbortController()
    ac.current = mine
    setPreparing(true)
    try {
      const f = await fetchAttachmentFile(att, { signal: mine.signal })
      if (mine.signal.aborted) return
      fileRef.current = f // a click can arrive before React commits the ready state
      setFile(f)
    } catch (e) {
      if (mine.signal.aborted) return
      const code = e instanceof DeliveryError ? e.code : 'failed'
      setNote({
        kind: 'error',
        text:
          code === 'expired'
            ? EXPIRED
            : code === 'timeout'
              ? `${att.name} took too long to load. Try again.`
              : `Couldn't get ${att.name}. Try again.`,
      })
    } finally {
      if (ac.current === mine) ac.current = null
      setPreparing(false)
    }
  }, [att])

  // The file goes away with the gate (a retry, a re-probe) and with the component.
  useEffect(() => {
    if (!ready) {
      ac.current?.abort()
      fileRef.current = null
      setFile(null)
    }
  }, [ready])
  useEffect(
    () => () => {
      ac.current?.abort()
      ac.current = null
    },
    [],
  )

  // A "tap again" note turns into "ready" the moment the file is there.
  useEffect(() => {
    if (file) setNote((n) => (n?.kind === 'info' ? { kind: 'info', text: 'Ready. Tap Share.' } : n))
  }, [file])

  const onPointerDown = useCallback(() => {
    if (mode === 'share' && ready) void prepare()
  }, [mode, ready, prepare])

  // A swipe may start on Share. Cancel the download unless an earlier tap is already waiting for it.
  const onPointerCancel = () => {
    if (note?.kind !== 'info') ac.current?.abort()
  }

  const onClick = useCallback(
    (e: MouseEvent) => {
      if (!ready) {
        e.preventDefault()
        return
      }
      if (mode === 'link') return
      e.preventDefault()
      setNote(null)
      if (mode === 'native') {
        if (nativePending) return
        setNativeBusy(true)
        startNativeShare(att, (note) => {
          setNativeBusy(false)
          if (note) setNote(note)
        })
        return
      }
      const f = fileRef.current
      if (!f) {
        void prepare()
        setNote({ kind: 'info', text: 'Getting the file ready. Tap Share again in a moment.' })
        return
      }
      // Synchronous on purpose: nothing may be awaited between the tap and this call.
      shareFileNow(f).then(
        () => {},
        () => setNote({ kind: 'error', text: `Couldn't open the share sheet. ${MANUAL_SHARE_HELP}`, manual: true }),
      )
    },
    [ready, mode, att, prepare],
  )

  const verb = mode === 'link' ? (isNativeShell() ? 'Open' : 'Download') : 'Share'
  return {
    verb,
    download: safeFileName(att.name, att.mime),
    preparing: preparing || nativeBusy,
    busyLabel: nativeBusy,
    fileReady: file !== null,
    note,
    onClick,
    onPointerDown,
    onPointerCancel,
  }
}
