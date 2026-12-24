// The message audio player's store types (audioPlayer.ts re-exports them): the clip a row asks to play, and what every row reads back.
import type { Speed } from './speed.ts'

/** One file of a clip in pieces (audioPieces.ts). */
export type AudioPart = { mediaId: string; src: string; durationMs?: number }

export type AudioItem = {
  /** The row key: a message id (voice notes) or `<message id>:<media id>` (audio files). */
  key: string
  mediaId: string
  title: string
  durationMs?: number
  /** The file's MIME type and size: only for the audio trace (a bucket and a type, never a name). */
  mime?: string
  size?: number
  /**
   * One clip in several files, played back to back in the same element (read aloud of a long message, made piece by piece).
   * Positions, the length and seeking are over the whole clip; `mediaId` (the first piece) keys its saved spot. More pieces may
   * be added while it plays (`appendParts`) until `partsDone`.
   */
  parts?: AudioPart[]
  partsDone?: boolean
}

export type AudioState = {
  item: AudioItem | null
  src: string
  playing: boolean
  /** Seconds. */
  cur: number
  /** Seconds, 0 until the browser knows (Chrome's recorder WebM reports Infinity: the attachment's duration stands in). */
  duration: number
  /** The file would not load. A mounted row hears it through `useMediaSrc.onError` and starts the rehydrate. */
  failed: boolean
  /** The browser refused to start playing (iOS refuses play() that did not start from a tap) or the start never took: the row says so. */
  refused: boolean
  /** The clip is wanted but not moving yet (waiting for data, a jump, a fix, or a start being helped along): the row says so, and the lock-screen clock stands still. */
  buffering: boolean
  /** Started by a tap and no sound yet: the row's button shows that it loads, and a tap on it stops the start. */
  starting: boolean
  speed: Speed
  /** Bumped when a saved position changes, so rows showing a saved position redraw. */
  rev: number
}
