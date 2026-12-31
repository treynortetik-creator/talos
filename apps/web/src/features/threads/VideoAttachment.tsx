import { type AttachmentRefT, type MessageT, withoutMentions } from '@talos-app/protocol'
import { type CSSProperties, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { formatBytes } from '../../lib/format.ts'
import { IconFile } from '../../ui/icons.tsx'
import { prefillComposer } from '../composer/composerStore.ts'
import { audioPlayer, useAudio } from './audioPlayer.ts'
import { MediaStatus } from './MediaStatus.tsx'
import { mediaUrl, NearContext, removedAfterDays, savingData, useMediaGate } from './media.ts'
import { safeFileName } from './shareAttachment.ts'

/** Lets go of the file and the decoder an element holds; taking it out of the page alone does not, not at once. */
export function releaseMedia(a: HTMLMediaElement): void {
  try {
    a.removeAttribute('src')
    a.load()
  } catch {
    /* jsdom */
  }
}

// The video that is playing now. A second one, or the audio player, takes the sound: two sounds at once is never wanted.
let playingVideo: HTMLVideoElement | null = null

/** Width by height of each video seen on this page, so its box has the right height before it loads again. */
const shapes = new Map<string, number>()

const BOX = 'block max-h-[70vh] w-full max-w-md rounded-card border border-line'

/** Out of the page's flow (picture in picture, the phone's own full screen): the owner still has it on screen. */
const shownElsewhere = (v: HTMLVideoElement): boolean =>
  document.pictureInPictureElement === v ||
  ((v as { webkitPresentationMode?: string }).webkitPresentationMode ?? 'inline') !== 'inline'

/** How the owner left a video: the place in seconds, the sound and the speed. */
type Left = { at: number; muted: boolean; volume: number; rate: number }

export function VideoPlayer({
  att,
  src,
  left,
  onHeld,
  onShape,
  onFail,
}: {
  att: Pick<AttachmentRefT, 'name'>
  src: string
  /** Kept while the element is away, and given to the next one. */
  left: { current: Left }
  /** It plays, so it stays loaded wherever the thread is scrolled to. */
  onHeld?: (held: boolean) => void
  onShape?: (shape: number) => void
  onFail: (code: number | undefined) => void
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [from] = useState(() => Math.max(0.001, left.current.at))
  const playerPlaying = useAudio((d) => d.playing)
  // The player started (a row's Play, the lock screen's Play): the video gives way. Only a video whose own 'play' event has been
  // heard (`playingVideo`) is older than the player's start. `paused` flips the moment play() is called, but the events arrive
  // in the order the calls were made, so a video told to play just after the player still has its event to come: it is the
  // newer one, and its onPlay pauses the player. Pausing it here would leave both silent. The effect also runs a beat after the
  // render that saw the player playing, so it asks the player element itself: if the video has already paused the player, stand down.
  useEffect(() => {
    const v = video.current
    if (playerPlaying && v && playingVideo === v && !v.paused && !audioPlayer.element().paused) v.pause()
  }, [playerPlaying])
  useLayoutEffect(() => {
    const v = video.current
    if (!v) return
    const { muted, volume, rate } = left.current
    v.muted = muted
    v.volume = volume
    v.defaultPlaybackRate = rate // the speed goes back to this one when the file loads
    v.playbackRate = rate
    return () => {
      if (playingVideo === v) playingVideo = null
      releaseMedia(v)
    }
  }, [left])
  return (
    // biome-ignore lint/a11y/useMediaCaption: agent output carries no caption track
    <video
      ref={video}
      src={`${src}#t=${from}`}
      controls
      playsInline
      preload={savingData() ? 'none' : 'metadata'}
      aria-label={att.name}
      data-testid="inline-video"
      onLoadedMetadata={(e) => {
        const { videoWidth, videoHeight } = e.currentTarget
        if (videoWidth > 0 && videoHeight > 0) onShape?.(videoWidth / videoHeight)
      }}
      onTimeUpdate={(e) => {
        left.current.at = e.currentTarget.currentTime
      }}
      onVolumeChange={(e) => {
        left.current.muted = e.currentTarget.muted
        left.current.volume = e.currentTarget.volume
      }}
      onRateChange={(e) => {
        left.current.rate = e.currentTarget.playbackRate
      }}
      onPlay={(e) => {
        const me = e.currentTarget
        if (playingVideo && playingVideo !== me && !playingVideo.paused) playingVideo.pause()
        playingVideo = me
        if (audioPlayer.active()) audioPlayer.pause()
        onHeld?.(true)
      }}
      onPause={(e) => {
        if (playingVideo === e.currentTarget) playingVideo = null
        onHeld?.(shownElsewhere(e.currentTarget))
      }}
      onError={(e) => onFail(e.currentTarget.error?.code)}
      className="block size-full rounded-[inherit]"
    />
  )
}

/**
 * Inline video (audit L15). Loads like a file chip (the same probe, so a file that left the relay comes back from the Mac or
 * says so with Retry), plays inside the page (`playsInline`) and fetches only its header until he taps play. There is no
 * poster; `#t=0.001` makes iOS draw the first frame. It is loaded only near the view, or while it plays: a phone has a handful of
 * decoders, and a thread can hold ninety videos.
 */
export function VideoAttachment({ att, message }: { att: AttachmentRefT; message: MessageT }) {
  const { state, relayFull, retry, load, url } = useMediaGate(att, mediaUrl(att.media_id))
  const { near } = useContext(NearContext)
  // 'net': the fetch failed (the Mac may be offline), Retry can help. 'codec': twice now this device could not play it.
  const [broken, setBroken] = useState<null | 'net' | 'codec'>(null)
  const [tries, setTries] = useState(0)
  const [held, setHeld] = useState(false)
  const left = useRef<Left>({ at: 0, muted: false, volume: 1, rate: 1 })
  const [shape, setShape] = useState(
    () => shapes.get(att.media_id) ?? (att.width && att.height ? att.width / att.height : 16 / 9),
  )
  const again = () => {
    setBroken(null)
    setHeld(false)
    setTries((n) => n + 1)
    retry()
  }
  if (broken === 'codec') {
    const fromAgent = message.author === 'agent'
    const ask = `Please send me "${withoutMentions(att.name)}" again as a video that plays on an iPhone.`
    return (
      <div
        className="block max-w-full rounded-card border border-line bg-surface-2 p-4 text-sm text-text-2"
        data-testid="video-undecodable"
      >
        <p>{`This device can't play ${att.name}. ${fromAgent ? 'Your agent can send a copy that plays here.' : 'The file itself is fine.'}`}</p>
        <div className="mt-2 flex flex-wrap items-center gap-x-4">
          {fromAgent && (
            <button
              type="button"
              onClick={() => prefillComposer(message.thread_id, ask, 'append', [ask])}
              className="min-h-11 text-text underline"
            >
              Ask for a copy
            </button>
          )}
          <button type="button" onClick={again} className="min-h-11 text-text underline">
            Try again
          </button>
          <a
            href={url}
            download={safeFileName(att.name, att.mime)}
            className="inline-flex min-h-11 items-center gap-2 text-text underline"
          >
            <IconFile width={18} height={18} />
            <span>Download {att.name}</span>
            <span className="text-text-2">{formatBytes(att.size)}</span>
          </a>
        </div>
      </div>
    )
  }
  const shown = broken ? 'failed' : state
  if (shown !== 'ready' && shown !== 'checking')
    return (
      <div
        className="block max-w-full rounded-card border border-line bg-surface-2 p-4 text-sm text-text-2"
        data-testid="video-unavailable"
      >
        <MediaStatus
          relayFull={relayFull}
          removedDays={removedAfterDays(att.media_id)}
          state={shown}
          what={att.name}
          onRetry={again}
          onLoad={load}
        />
      </div>
    )
  const box: CSSProperties = { aspectRatio: String(shape) }
  if (shown === 'checking')
    return (
      <div
        className={`${BOX} bg-surface-2 text-sm text-text-2`}
        style={box}
        data-testid="video-checking"
        aria-busy="true"
      >
        <span role="status" className="grid size-full place-items-center p-4">
          Loading {att.name}…
        </span>
      </div>
    )
  return (
    <div className={`${BOX} bg-black`} style={box} data-testid="video-box">
      {(near || held) && (
        <VideoPlayer
          key={tries}
          att={att}
          src={tries > 0 ? `${url}&r=${tries}` : url}
          left={left}
          onHeld={setHeld}
          onShape={(s) => {
            shapes.set(att.media_id, s)
            setShape(s)
          }}
          onFail={(code) => {
            // Browsers say "not supported" (4) for a dropped connection or a busy server too, not only for a format they cannot
            // play, and "decode" (3) when they have run out of decoders. So the first time is tried again, with a new element.
            if (code !== 3 && code !== 4) setBroken('net')
            else if (tries === 0) again()
            else setBroken('codec')
          }}
        />
      )}
    </div>
  )
}
