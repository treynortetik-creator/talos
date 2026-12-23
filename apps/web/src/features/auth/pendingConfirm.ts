// #850: the pending pairing confirmation (the four words, the device id and the moment the wait ends) survives a reload of this
// tab, so the page can pick the wait back up instead of offering a second passkey for a device the computer is about to confirm.
// Kept per tab. The entry is tied to its setup code by a one-way digest, never the code itself: the code is the secret behind
// `code_auth`, so it is not written to storage. The digest is the id the relay and the Mac already hold for that code.
// #2209: a pasted code is never put in the address either. The relay has used it up by the time the page waits, so a reload needs
// only this entry: a bare address finds it by the history entry it was saved in.
import { deriveEnrollAuth, enrollAuthHash, enrollCodeId } from '@talos-app/protocol'
import { useEffect, useRef } from 'react'

const PENDING_KEY = 'talos.enroll.pending'

/**
 * How long the page waits for the computer's y/N before it says so (audit D56). One deadline for every screen, and never longer
 * than the Mac app offers the four words for (`PairingSession.defaultPinWait`, 55 s; the page's clock starts a little earlier than
 * the Mac's, so the page is the first to say so). A test holds the two together.
 */
export const CONFIRM_WAIT_MS = 50_000

/** The page's wait in flight, or the dead end after it. `deadline` is an absolute time (ms): a reload does not restart the wait. */
export type Pending =
  | { kind: 'confirm'; id: string; words: string[]; deviceId: string; deadline: number }
  | { kind: 'timeout'; id: string; words: string[]; deviceId: string }

/** Names the code a wait belongs to, without saying the code. */
export function pendingId(code: string): string {
  return enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
}

/** The router's key for the history entry on screen. A reload keeps it; opening the page again from inside the app makes a new one. */
function historyEntry(): string | null {
  const key = (history.state as { key?: unknown } | null)?.key
  return typeof key === 'string' ? key : null
}

/**
 * The saved wait for the code in the address, or null. With no code there, the wait this very history entry was showing (a pasted
 * link's, #2209). A timeout, or a deadline already past, comes back as the timeout card: the Mac has dropped it.
 */
export function readPending(code: string | null, now: number = Date.now()): Pending | null {
  try {
    const p = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? 'null')
    if (typeof p?.id !== 'string' || !Array.isArray(p.words) || typeof p.deviceId !== 'string') return null
    if (code ? p.id !== pendingId(code) : (p.entry ?? null) !== historyEntry()) return null
    if (p.kind === 'confirm' && typeof p.deadline === 'number' && now < p.deadline)
      // never later than one wait from now: a clock that went back, or a rewritten entry, must not outlast the Mac's own give-up
      return {
        kind: 'confirm',
        id: p.id,
        words: p.words,
        deviceId: p.deviceId,
        deadline: Math.min(p.deadline, now + CONFIRM_WAIT_MS),
      }
    return { kind: 'timeout', id: p.id, words: p.words, deviceId: p.deviceId }
  } catch {}
  return null
}

type Waiting = { kind: string; id?: string; words?: string[]; deviceId?: string; deadline?: number }

/** Keep the confirmation while the page waits; drop it once the wait is over. A restored page also reopens its socket. */
export function usePendingConfirm(step: Waiting, start: ((o: { pinned: boolean }) => Promise<unknown>) | undefined) {
  const restored = useRef(step.kind === 'confirm' || step.kind === 'timeout') // a page that opens already waiting came back from a reload
  useEffect(() => {
    try {
      if (step.kind === 'confirm' || step.kind === 'timeout')
        sessionStorage.setItem(
          PENDING_KEY,
          JSON.stringify({
            id: step.id,
            entry: historyEntry(),
            kind: step.kind,
            words: step.words,
            deviceId: step.deviceId,
            deadline: step.deadline,
          }),
        )
      else sessionStorage.removeItem(PENDING_KEY)
    } catch {}
  }, [step])
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the page comes back from a reload
  useEffect(() => {
    if (restored.current) void start?.({ pinned: false })
  }, [])
}

/**
 * The owner pasted a link while the address still holds another, older one: drop that one, or a reload would go back to it. Only the
 * fragment of this history entry changes; nothing is loaded and the pasted code is not written there.
 */
export function dropOlderLink(inAddress: string | null, pasted: string) {
  if (!inAddress || inAddress === pasted) return
  try {
    history.replaceState(history.state, '', `${location.pathname}${location.search}`)
  } catch {} // a browser that refuses: pairing goes on, only a reload would offer the older link
}
