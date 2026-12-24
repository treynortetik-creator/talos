// Small steps on the message player's <audio> element and page that need none of the player's state (audioPlayer.ts).
import { mediaUrl } from './media.ts'

/** `load()` of the element; jsdom has none. */
export function reloadElement(a: HTMLAudioElement): void {
  try {
    a.load?.()
  } catch {
    /* jsdom */
  }
}

/** The speed on both of the element's rates: a load starts again at the default one. */
export function setRate(a: HTMLAudioElement, speed: number): void {
  a.preservesPitch = true
  if (a.defaultPlaybackRate !== speed) a.defaultPlaybackRate = speed
  if (a.playbackRate !== speed) a.playbackRate = speed
}

/** Same cache-buster `useMediaSrc` puts on every media URL (a bare 410 is cached forever by old Chromium). */
export const fallbackSrc = (mediaId: string): string => `${mediaUrl(mediaId)}?c=2`

export const pageVisible = (): boolean => typeof document === 'undefined' || document.visibilityState === 'visible'
