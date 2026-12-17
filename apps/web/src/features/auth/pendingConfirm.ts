// #850: the pending pairing confirmation (the four words, the device id and the moment the wait ends) survives a reload of this
// tab, so the page can pick the wait back up instead of offering a second passkey for a device the computer is about to confirm.
// Kept per tab. The entry is tied to its setup code by a one-way digest, never the code itself: the code is the secret behind
// `code_auth`, so it is not written to storage. The digest is the id the relay and the Mac already hold for that code.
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
  | { kind: 'confirm'; words: string[]; deviceId: string; deadline: number }
  | { kind: 'timeout'; words: string[]; deviceId: string }

function digest(code: string): string {
  return enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
}

/** The saved wait for this code, or null. A timeout, or a deadline already past, comes back as the timeout card: the Mac has dropped it. */
export function readPending(code: string | null, now: number = Date.now()): Pending | null {
  if (!code) return null
  try {
    const p = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? 'null')
    if (p?.id !== digest(code) || !Array.isArray(p.words) || typeof p.deviceId !== 'string') return null
    if (p.kind === 'confirm' && typeof p.deadline === 'number' && now < p.deadline)
      // never later than one wait from now: a clock that went back, or a rewritten entry, must not outlast the Mac's own give-up
      return {
        kind: 'confirm',
        words: p.words,
        deviceId: p.deviceId,
        deadline: Math.min(p.deadline, now + CONFIRM_WAIT_MS),
      }
    return { kind: 'timeout', words: p.words, deviceId: p.deviceId }
  } catch {}
  return null
}

type Waiting = { kind: string; words?: string[]; deviceId?: string; deadline?: number }

/** Keep the confirmation while the page waits; drop it once the wait is over. A restored page also reopens its socket. */
export function usePendingConfirm(
  step: Waiting,
  code: string | null,
  start: ((o: { pinned: boolean }) => Promise<unknown>) | undefined,
) {
  const restored = useRef(step.kind === 'confirm' || step.kind === 'timeout') // a page that opens already waiting came back from a reload
  useEffect(() => {
    try {
      if ((step.kind === 'confirm' || step.kind === 'timeout') && code)
        sessionStorage.setItem(
          PENDING_KEY,
          JSON.stringify({
            id: digest(code),
            kind: step.kind,
            words: step.words,
            deviceId: step.deviceId,
            deadline: step.deadline,
          }),
        )
      else sessionStorage.removeItem(PENDING_KEY)
    } catch {}
  }, [step, code])
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the page comes back from a reload
  useEffect(() => {
    if (restored.current) void start?.({ pinned: false })
  }, [])
}
