// Work in flight that a reload for a new build must not interrupt: a message or Run being signed and saved or written to the
// socket and not yet acked, a card answer or setting change waiting for its ack. The socket client holds while it works;
// UpdateReady (features/pwa) waits for none. Kept apart from appUpdate.ts: the socket layer imports this, and appUpdate reads
// the build's own version (import.meta.env).
import { createStore } from 'zustand/vanilla'

/** A hold older than this lets go by itself: a hung device store must not block the very reload that would cure it. */
export const HOLD_CAP_MS = 30_000

export const reloadHolds = createStore<{ holds: number }>(() => ({ holds: 0 }))

/**
 * Marks work in flight until the returned function is called, or HOLD_CAP_MS passes; no reload happens meanwhile. Calling the
 * returned function twice releases once.
 */
export function holdReload(): () => void {
  let done = false
  const release = () => {
    if (done) return
    done = true
    clearTimeout(cap)
    reloadHolds.setState((s) => ({ holds: Math.max(0, s.holds - 1) }))
  }
  const cap = setTimeout(release, HOLD_CAP_MS)
  reloadHolds.setState((s) => ({ holds: s.holds + 1 }))
  return release
}

// A message written to the socket is in flight until its ack, one hold per message (the same id again takes over the hold).
const ackHolds = new Map<string, () => void>()
export function holdUntilAck(key: string): void {
  ackHolds.get(key)?.()
  ackHolds.set(key, holdReload())
}
export function releaseAck(key: string): void {
  ackHolds.get(key)?.()
  ackHolds.delete(key)
}
/** The socket is gone (or the session ended): nothing written to it is awaiting an ack on it any more. */
export function releaseAllAcks(): void {
  for (const release of ackHolds.values()) release()
  ackHolds.clear()
}

// Edits not saved yet that only a mounted screen holds, some behind another tab of it, where no text field shows them. Unlike
// holdReload there is no cap: they wait for the owner, however long that takes, and only an automatic reload waits for them.
const unsaved = new Set<symbol>()
/** Marks unsaved edits until the returned function is called (saved, dropped, or the screen is gone). */
export function holdUnsaved(): () => void {
  const key = Symbol('unsaved')
  unsaved.add(key)
  return () => void unsaved.delete(key)
}
/** A mounted screen holds edits the owner has not saved. */
export const unsavedEdits = (): boolean => unsaved.size > 0

// Media that plays aloud (the message player's element, Drive's): a reply being listened to is not idle, however long the owner
// has not touched the screen, and a reload would cut it off and iOS would not start it again without a tap.
const media = new Set<HTMLMediaElement>()
/** Registers a page-lifetime audio/video element (never a per-message one: the set keeps it for good); a reload waits while it plays. */
export function trackMedia(el: HTMLMediaElement): void {
  media.add(el)
}
// The phone voice (speechSynthesis) is not a media element: Drive registers its bounded "speaking" probe here.
const speaking = new Set<() => boolean>()
/** Registers a probe for the phone voice; a reload waits while it says true. */
export function trackSpeaking(probe: () => boolean): void {
  speaking.add(probe)
}
// Drive reading replies to a driver: between two clips nothing plays, yet a reload would end the audio session.
const reading = new Set<() => boolean>()
/** Registers a probe for "this device is reading replies aloud"; the idle-timer reload waits while it says true. */
export function trackReading(probe: () => boolean): void {
  reading.add(probe)
}
/** This device is reading replies aloud (Drive on), even between two clips. */
export function readingAloud(): boolean {
  for (const f of reading) if (f()) return true
  return false
}
/** Something is playing aloud: a tracked or in-page element, or the phone voice. */
export function mediaPlaying(doc: Document | undefined = globalThis.document): boolean {
  for (const f of speaking) if (f()) return true
  const playing = (m: HTMLMediaElement) => !m.paused && !m.ended
  for (const m of media) if (playing(m)) return true
  // A muted or volume-0 element makes no sound: the looping mascot clip is "playing" for as long as it is on screen.
  for (const m of doc?.querySelectorAll<HTMLMediaElement>('audio, video') ?? [])
    if (playing(m) && !m.muted && m.volume > 0) return true
  return false
}

/** Tests only. */
export function resetReloadHolds(): void {
  media.clear()
  speaking.clear()
  reading.clear()
  unsaved.clear()
  releaseAllAcks()
  reloadHolds.setState({ holds: 0 })
}
