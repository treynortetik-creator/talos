// Attachments in the timeline: images (with a viewer), inline video, audio and voice notes (speed + transcript), sandboxed
// HTML pages and file chips. `/media/*` responses carry their own sandbox CSP (5.4); HTML pages only ever load in an opaque-origin
// iframe: sandbox="allow-scripts" and never allow-same-origin.

import { type AttachmentRefT, type MessageAttachmentT, type MessageT, PAGE_LIMITS } from '@talos-app/protocol'
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { formatBytes, formatDuration } from '../../lib/format.ts'
import { cn } from '../../ui/cn.ts'
import { IconFile, IconPause, IconPlay } from '../../ui/icons.tsx'
import { fileTarget, PinButton } from '../files/pins.tsx'
import { HtmlFrameCard } from '../pages/HtmlFrameCard.tsx'
import { PageLinkButton } from '../pages/PageLinks.tsx'
import { AudioLine, useAudioLine } from './AudioLines.tsx'
import { type AudioItem, audioPlayer, savedPosition, useAudio } from './audioPlayer.ts'
import { CopyFile, fileDrag } from './CopyFile.tsx'
import { rememberOpener } from './ImageViewer.tsx'
import { MarkdownFileCard } from './MarkdownFileCard.tsx'
import { MediaStatus } from './MediaStatus.tsx'
import { isMarkdownAtt, isTextAtt } from './markdownDoc.ts'
import {
  mediaHref,
  mediaPageUrl,
  mediaUrl,
  NearContext,
  removedAfterDays,
  savingData,
  useMediaGate,
  useMediaSrc,
} from './media.ts'
import { PdfPreview } from './PdfPreview.tsx'
import { pictureSize, rememberPicture } from './pictureSizes.ts'
import { pictureKeys } from './pictures.ts'
import { DeliveryNoteView, ShareButton } from './ShareButton.tsx'
import { formatSpeed, nextSpeed } from './speed.ts'
import { TextFileCard } from './TextFileCard.tsx'
import { useDelivery } from './useDelivery.ts'
import { releaseMedia, VideoAttachment } from './VideoAttachment.tsx'

// ---- voice-note playback order (consecutive notes auto-play) ---------------------------------------------------
/**
 * `ids` are the voice-note messages in order; `items` is what the player needs to play each one while its row is scrolled out
 * (its media id and title). The player captures the notes after the one he taps when playback starts.
 */
export type VoiceOrder = { ids: string[]; items?: Map<string, AudioItem> }
export const VoiceOrderContext = createContext<VoiceOrder>({ ids: [], items: new Map() })

const SNIPPET = 60
type AudioFile = Pick<AttachmentRefT, 'name' | 'media_id' | 'mime' | 'size' | 'duration_ms' | 'waveform'>

/** The lock-screen title: a voice note reads as its first words once transcribed, a file as its name. */
function titleFor(att: AudioFile, variant: 'voice_note' | 'audio', transcript?: MessageT['transcript']): string {
  if (variant === 'audio') return att.name
  const text = transcript?.status === 'failed' ? '' : (transcript?.text ?? '').trim().replace(/\s+/g, ' ')
  if (!text) return 'Voice note'
  return text.length > SNIPPET ? `${text.slice(0, SNIPPET).trimEnd()}…` : text
}

export function useVoiceOrder(messages: MessageT[]): VoiceOrder {
  const voice = useMemo(
    () => messages.filter((m) => m.kind === 'voice_note' || (m.attachments ?? []).some((a) => a.kind === 'voice_note')),
    [messages],
  )
  const ids = useMemo(() => voice.map((m) => m.id), [voice])
  const items = useMemo(() => {
    const out = new Map<string, AudioItem>()
    for (const m of voice) {
      const att = (m.attachments ?? []).find((a) => a.kind === 'voice_note')
      if (!att) continue
      out.set(m.id, {
        key: m.id,
        mediaId: att.media_id,
        title: titleFor(att, 'voice_note', m.transcript),
        mime: att.mime,
        size: att.size,
        ...(att.duration_ms ? { durationMs: att.duration_ms } : {}),
      })
    }
    return out
  }, [voice])
  return useMemo(() => ({ ids, items }), [ids, items])
}

// ---- image ---------------------------------------------------------------------------------------------------------
/** The box a picture of this size will have (max-h-72 and max-w-full, its own shape kept), held until it has loaded. */
function placeOf(att: AttachmentRefT): CSSProperties | undefined {
  const size = pictureSize(att)
  if (!size) return undefined
  const [w, h] = size
  return { width: `min(${w}px, ${(18 * w) / h}rem)`, aspectRatio: `${w} / ${h}` }
}

export function ImageAttachment({ att, onOpen }: { att: MessageAttachmentT; onOpen: (att: AttachmentRefT) => void }) {
  const { src, onError, state, relayFull, retry } = useMediaSrc(att)
  const [place, setPlace] = useState(() => placeOf(att))
  // A preview can expire independently. Only the original has a copy on the Mac and goes through media.fetch.
  const [miss, setMiss] = useState<string>()
  const thumb = att.thumbnail_id !== miss ? att.thumbnail_id : undefined
  if (state !== 'ok')
    return (
      // biome-ignore lint/a11y/useSemanticElements: the arrow keys stop here too, on their way through the pictures
      <div
        role="group"
        aria-label={att.name}
        tabIndex={-1}
        data-picture={att.media_id}
        onKeyDown={pictureKeys}
        className="block max-w-full rounded-card border border-line bg-surface-2 p-4 text-sm text-text-2"
      >
        <MediaStatus
          relayFull={relayFull}
          removedDays={removedAfterDays(att.media_id)}
          state={state}
          what={att.name}
          onRetry={retry}
        />
      </div>
    )
  return (
    <button
      type="button"
      onClick={(e) => {
        rememberOpener(e.currentTarget)
        onOpen(att)
      }}
      data-picture={att.media_id}
      onKeyDown={pictureKeys}
      aria-label={`Open image ${att.name}`}
      className="block max-w-full overflow-hidden rounded-card border border-line bg-surface-2"
    >
      {savingData() && !thumb && src.startsWith('/media/') ? (
        <span className="block min-h-11 px-3 py-3 text-sm text-accent-text">
          Open image {att.name} · {formatBytes(att.size)}
        </span>
      ) : (
        <img
          src={thumb ? mediaHref(mediaUrl(thumb)) : src}
          alt={att.name}
          onError={thumb ? () => setMiss(thumb) : onError}
          onLoad={({ currentTarget: img }) => {
            rememberPicture(att, img.naturalWidth, img.naturalHeight)
            setPlace(undefined)
          }}
          style={place}
          className="max-h-72 max-w-full object-contain"
          loading="lazy"
        />
      )}
    </button>
  )
}

// ---- audio -----------------------------------------------------------------------------------------------------------
const MAX_BARS = 40
const SEEK_STEP_S = 5

function peaks(b64?: string): number[] {
  if (!b64) return Array.from({ length: 48 }, (_, i) => 30 + ((i * 37) % 50))
  try {
    return Array.from(atob(b64), (c) => c.charCodeAt(0))
  } catch {
    return Array.from({ length: 48 }, () => 40)
  }
}

/** Downsamples (max of each bucket) so the bars fit a phone-width bubble. */
function fitBars(all: number[]): number[] {
  if (all.length <= MAX_BARS) return all
  const out: number[] = []
  for (let i = 0; i < MAX_BARS; i++) {
    const a = Math.floor((i * all.length) / MAX_BARS)
    const b = Math.max(a + 1, Math.floor(((i + 1) * all.length) / MAX_BARS))
    out.push(Math.max(...all.slice(a, b)))
  }
  return out
}

/**
 * A row's view of the app-level player (`audioPlayer.ts`): playing, position and duration for this clip, and the actions.
 * While some other clip is loaded the row shows its own saved spot. Chrome's MediaRecorder WebM has no duration, so the
 * attachment's `duration_ms` stands in until the player knows the real one.
 */
export function useAudioPlayer(att: AudioFile, key: string, probeS = 0) {
  const mine = useAudio((s) => s.item?.key === key)
  const playing = useAudio((s) => s.item?.key === key && s.playing)
  const cur = useAudio((s) => (s.item?.key === key ? s.cur : savedPosition(att.media_id)))
  const real = useAudio((s) => (s.item?.key === key ? s.duration : 0))
  const fallback = att.duration_ms ? att.duration_ms / 1000 : probeS
  const duration = real > 0 ? real : fallback
  return { mine, playing, cur, duration }
}

function Waveform({
  recording,
  bars,
  progress,
  duration,
  cur,
  onSeek,
}: {
  recording: string
  bars: number[]
  progress: number
  duration: number
  cur: number
  onSeek: (t: number) => void
}) {
  const dragging = useRef(false)
  const at = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return Math.max(0, Math.min(1, (e.clientX - r.left) / (r.width || 1))) * duration
  }
  return (
    <>
      {/* Seek control: sits over the bars (same grid cell), transparent, 44 px tall. */}
      <div
        role="slider"
        tabIndex={0}
        aria-label={`Seek in ${recording}`}
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(cur)}
        aria-valuetext={`${formatDuration(cur * 1000)} of ${formatDuration(duration * 1000)}`}
        className="relative col-start-2 row-start-1 h-11 min-w-0 cursor-pointer touch-none"
        onPointerDown={(e) => {
          if (!duration) return
          dragging.current = true
          e.currentTarget.setPointerCapture?.(e.pointerId)
          onSeek(at(e))
        }}
        onPointerMove={(e) => dragging.current && onSeek(at(e))}
        onPointerUp={() => {
          dragging.current = false
        }}
        onPointerCancel={() => {
          dragging.current = false
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') onSeek(cur - SEEK_STEP_S)
          else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') onSeek(cur + SEEK_STEP_S)
          else if (e.key === 'Home') onSeek(0)
          else if (e.key === 'End') onSeek(duration)
          else return
          e.preventDefault()
        }}
      />
      <div
        className="col-start-2 row-start-1 flex h-8 min-w-0 flex-1 items-center gap-px self-center overflow-hidden"
        aria-hidden="true"
      >
        {bars.map((v, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: static bars
            key={i}
            className={cn(
              'min-w-[2px] max-w-1 flex-1 rounded-sm',
              i / bars.length < progress ? 'bg-accent-text' : 'bg-wave',
            )}
            style={{ height: `${Math.max(12, (v / 255) * 100)}%` }}
          />
        ))}
      </div>
    </>
  )
}

export function AudioPlayer({
  att,
  messageId,
  variant,
  transcript,
}: {
  att: AttachmentRefT
  messageId: string
  variant: 'voice_note' | 'audio'
  transcript?: MessageT['transcript']
}) {
  const media = useMediaSrc(att)
  return <AudioRow att={att} messageId={messageId} variant={variant} transcript={transcript} media={media} />
}

export function DraftAudio({ file, src, onError }: { file: File; src: string; onError: () => void }) {
  const key = useId()
  useEffect(
    () => () => {
      if (audioPlayer.state().item?.key === key) audioPlayer.stop()
      audioPlayer.seekSaved(key, 0)
    },
    [key],
  )
  return (
    <AudioRow
      att={{ name: file.name, size: file.size, mime: file.type, media_id: key }}
      messageId={key}
      variant="audio"
      media={{ src, onError, state: 'ok', relayFull: false, retry: onError }}
      onProbeError={onError}
    />
  )
}

function AudioRow({
  att,
  messageId,
  variant,
  transcript,
  media,
  onProbeError,
}: {
  att: AudioFile
  messageId: string
  variant: 'voice_note' | 'audio'
  transcript?: MessageT['transcript']
  media: Pick<ReturnType<typeof useMediaSrc>, 'src' | 'onError' | 'state' | 'relayFull' | 'retry'>
  /** A draft's own file: one that will not load says so before anyone taps play. */
  onProbeError?: () => void
}) {
  const { src, onError, state: mediaState, relayFull, retry: retryMedia } = media
  const order = useContext(VoiceOrderContext)
  // Recorded notes often share one file name. Use their place in the conversation instead.
  const position = useMemo(() => order.ids.indexOf(messageId), [order.ids, messageId])
  const recording = variant === 'audio' || position < 0 ? att.name : `voice note ${position + 1}`
  const { seen } = useContext(NearContext)
  // Agent audio has no `duration_ms` (the bridge never sends one): the probe element's own metadata supplies the length.
  const [probeS, setProbeS] = useState(0)
  const [probed, setProbed] = useState('')
  const { mine, playing, cur, duration } = useAudioPlayer(att, messageId, probeS)
  const speed = useAudio((s) => s.speed)
  const line = useAudioLine(messageId)
  const [open, setOpen] = useState(false)
  const bars = useMemo(() => fitBars(peaks(att.waveform)), [att.waveform])
  const progress = duration ? Math.min(1, cur / duration) : 0
  const title = titleFor(att, variant, transcript)
  const item = useMemo<AudioItem>(
    () => ({
      key: messageId,
      mediaId: att.media_id,
      title,
      mime: att.mime,
      size: att.size,
      ...(att.duration_ms ? { durationMs: att.duration_ms } : probeS > 0 ? { durationMs: probeS * 1000 } : {}),
    }),
    [messageId, att.media_id, att.duration_ms, att.mime, att.size, probeS, title],
  )
  /** The voice notes after this one, captured now: the player keeps going with them when this row has scrolled out of view. */
  const following = useCallback((): AudioItem[] => {
    if (position < 0) return []
    return order.ids.slice(position + 1).flatMap((id) => order.items?.get(id) ?? [])
  }, [order, position])

  // The player reaches back to this row for a load error (the rehydrate) and takes the new URL when the Mac sends the file.
  const live = useRef({ src, onError })
  live.current = { src, onError }
  useEffect(() => {
    audioPlayer.ensure()
    return audioPlayer.registerRow(messageId, () => live.current)
  }, [messageId])
  // Only a URL that changed while this row was mounted (the Mac sent the file, or Retry) reloads the player. A row mounting
  // with its own fresh state (gen 0) onto a clip playing from a rehydrated URL must not.
  const seenSrc = useRef<{ id: string; src: string } | null>(null)
  useEffect(() => {
    const seen = seenSrc.current
    seenSrc.current = { id: messageId, src }
    if (seen && seen.id === messageId && seen.src !== src) audioPlayer.rowSrcChanged(messageId, src)
  }, [messageId, src])

  const play = useCallback(
    () => audioPlayer.open(item, live.current.src, following(), { play: true }),
    [item, following],
  )
  const seek = useCallback(
    (t: number) => {
      if (mine) audioPlayer.seek(t)
      else if (duration) audioPlayer.seekSaved(att.media_id, Math.max(0, Math.min(duration, t)))
    },
    [mine, duration, att.media_id],
  )
  const cycle = () => audioPlayer.setSpeed(nextSpeed(speed))
  const dur = att.duration_ms ?? (duration ? duration * 1000 : 0)
  const text = transcript?.text ?? ''
  return (
    <div className="flex max-w-full flex-col gap-1" data-testid={variant === 'voice_note' ? 'voice-note' : 'audio'}>
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 rounded-bubble border border-line bg-surface px-2.5 py-2">
        {/* Only playback asks the Mac for a missing clip. A failed duration probe just leaves the time blank. */}
        {/* The probe lives only until it has answered (metadata or an error) and then lets go of the file: a thread of voice
            notes would otherwise hold one media element each, and iOS runs out of them. A new URL (the Mac sent the file)
            probes again. */}
        {seen && probed !== src && (!src.startsWith('/media/') || !savingData()) && (
          // biome-ignore lint/a11y/useMediaCaption: a hidden probe that is never played
          <audio
            data-probe=""
            src={src}
            preload="metadata"
            onError={(e) => {
              releaseMedia(e.currentTarget)
              setProbed(src)
              onProbeError?.()
            }}
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration
              if (Number.isFinite(d) && d > 0) setProbeS(d)
              releaseMedia(e.currentTarget)
              setProbed(src)
            }}
            hidden
          />
        )}
        <button
          type="button"
          aria-label={`${playing ? 'Pause' : 'Play'} ${recording}`}
          onClick={() => (playing ? audioPlayer.pause() : play())}
          className="col-start-1 row-start-1 grid size-11 shrink-0 place-items-center rounded-pill bg-accent text-on-accent shadow-[inset_0_0_0_1.5px_var(--talos-black)]"
        >
          {playing ? <IconPause /> : <IconPlay />}
        </button>
        <Waveform recording={recording} bars={bars} progress={progress} duration={duration} cur={cur} onSeek={seek} />
        <span className="col-start-3 row-start-1 font-mono text-xs text-text-2">{dur ? formatDuration(dur) : ''}</span>
        <button
          type="button"
          onClick={cycle}
          aria-label={`Playback speed ${formatSpeed(speed)} for ${recording}`}
          className="col-start-4 row-start-1 min-h-11 min-w-11 rounded-pill border border-line px-2 font-mono text-xs"
        >
          {String(speed)}×
        </button>
      </div>
      <AudioLine line={line} className="px-1 text-sm text-text-2" />
      {mediaState !== 'ok' && (
        <div className="px-1 text-sm text-text-2">
          <MediaStatus
            relayFull={relayFull}
            removedDays={removedAfterDays(att.media_id)}
            state={mediaState}
            what={att.name}
            onRetry={retryMedia}
          />
        </div>
      )}
      {variant === 'voice_note' && (
        <div className="px-1 text-sm text-text-2">
          {transcript?.status === 'failed' ? (
            'Transcript unavailable.'
          ) : !transcript || transcript.status === 'pending' ? (
            'Transcribing…'
          ) : (
            <>
              <p className={cn('whitespace-pre-wrap', !open && 'line-clamp-3')}>{text}</p>
              {text.split('\n').length > 3 || text.length > 160 ? (
                <button
                  type="button"
                  className="min-h-11 text-accent-text underline"
                  onClick={() => setOpen((o) => !o)}
                >
                  {open ? 'Show less' : 'Show more'}
                </button>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  )
}

// ---- HTML page card ------------------------------------------------------------------------------------------------
// The card itself (preview, Open in new tab, Download, Expand) is features/pages/HtmlFrameCard.tsx, shared with the org page card.
export function HtmlPageCard({ att }: { att: AttachmentRefT }) {
  const { state, relayFull, retry, load, url } = useMediaGate(att, mediaPageUrl(att.media_id))
  return (
    <HtmlFrameCard
      name={att.name}
      drag={fileDrag(att)}
      action={<CopyFile att={att} />}
      pin={fileTarget(att)}
      frameSrc={url}
      // top-level safe, as in the overlay: the relay serves the page with `sandbox allow-scripts`, an opaque origin
      newTabHref={url}
      downloadHref={mediaHref(mediaUrl(att.media_id))} // the raw file: the relay serves it as an inert attachment
      ready={state === 'ready'}
      placeholder={
        <div className="grid h-40 place-items-center bg-surface p-4 text-sm text-text-2">
          {state !== 'ready' && state !== 'checking' ? (
            <MediaStatus
              relayFull={relayFull}
              removedDays={removedAfterDays(att.media_id)}
              state={state}
              what={att.name}
              onRetry={retry}
              onLoad={load}
            />
          ) : (
            <span role="status">Loading…</span>
          )}
        </div>
      }
    />
  )
}

// ---- file chip ----------------------------------------------------------------------------------------------------
export function FileChip({ att, preview }: { att: AttachmentRefT; preview?: (url: string) => ReactNode }) {
  const { state, relayFull, retry, load, url } = useMediaGate(att, mediaUrl(att.media_id))
  const d = useDelivery(att, state)
  const look =
    'inline-flex min-h-11 max-w-full items-center gap-2 rounded-pill border border-line bg-surface px-3 text-sm'
  if (state !== 'ready' && state !== 'checking')
    return (
      <span className={cn(look, 'flex-wrap py-1 text-text-2')} data-testid="file-chip-unavailable">
        <IconFile width={18} height={18} />
        <span className="truncate">{att.name}</span>
        <MediaStatus
          relayFull={relayFull}
          removedDays={removedAfterDays(att.media_id)}
          state={state}
          what={att.name}
          onRetry={retry}
          onLoad={load}
        />
      </span>
    )
  // No download link until the probe says the file is there: a tap in that window would land on the relay's 410.
  if (state === 'checking')
    return (
      <span className={cn(look, 'text-text-2')} data-testid="file-chip-checking" aria-busy="true">
        <IconFile width={18} height={18} />
        <span className="truncate">{att.name}</span>
        <span className="shrink-0">{formatBytes(att.size)}</span>
      </span>
    )
  // The chip is the attachment's one Share / Download control.
  return (
    <>
      {preview?.(url)}
      <a
        {...fileDrag(att)}
        href={url}
        download={d.download}
        onClick={d.onClick}
        onPointerDown={d.onPointerDown}
        onPointerCancel={d.onPointerCancel}
        aria-label={`${d.verb} ${att.name}`}
        aria-busy={d.preparing}
        data-testid="attachment-share"
        data-prepared={d.fileReady ? 'true' : 'false'}
        className={look}
      >
        <IconFile width={18} height={18} />
        <span className="truncate">{att.name}</span>
        <span className="shrink-0 text-text-2">{formatBytes(att.size)}</span>
        <span className="shrink-0 text-text-2">· {d.busyLabel ? 'Preparing…' : d.verb}</span>
      </a>
      {/* a card with its own preview (the PDF's) already has the button */}
      {!preview && (
        <div className="flex flex-wrap self-start">
          <PinButton target={fileTarget(att)} />
        </div>
      )}
      <CopyFile att={att} />
      <DeliveryNoteView note={d.note} att={att} />
    </>
  )
}

function AttachmentBody({
  att,
  message,
  onOpenImage,
}: {
  att: MessageAttachmentT
  message: MessageT
  onOpenImage: (a: AttachmentRefT) => void
}) {
  switch (att.kind) {
    case 'image':
      return <ImageAttachment att={att} onOpen={onOpenImage} />
    case 'voice_note':
      return <AudioPlayer att={att} messageId={message.id} variant="voice_note" transcript={message.transcript} />
    case 'audio':
      return <AudioPlayer att={att} messageId={`${message.id}:${att.media_id}`} variant="audio" />
    case 'html':
      return (
        <>
          <HtmlPageCard att={att} />
          <PageLinkButton target={linkTarget(att, message)} />
        </>
      )
    case 'video':
      return <VideoAttachment att={att} message={message} />
    default:
      if (isMarkdownAtt(att)) return <MarkdownFileCard att={att} siblings={message.attachments} />
      return isTextAtt(att) ? <TextFileCard att={att} fallback={<FileChip att={att} />} /> : <FileChip att={att} />
  }
}

const linkTarget = (att: AttachmentRefT, message: MessageT) => ({
  id: att.media_id,
  title: att.name,
  version: att.sha256,
  thread: message.thread_id,
  attachment: att,
})

/** A file chip is itself the Share / Download control, so it gets no second one. */
const hasOwnControl = (att: AttachmentRefT) =>
  !['image', 'voice_note', 'audio', 'html', 'video'].includes(att.kind) && !isMarkdownAtt(att) && !isTextAtt(att)

/** Every attachment, with a Share / Download action under it (the viewer has its own). An HTML or text card has its own Download, so it keeps only Share (phone). */
export function AttachmentView(props: {
  att: MessageAttachmentT
  message: MessageT
  onOpenImage: (a: AttachmentRefT) => void
}) {
  const { att } = props
  // a page has its own Share link (AttachmentBody); a file the server would refuse as too big gets none
  const share = att.kind === 'file' && att.size <= PAGE_LIMITS.versionBytes && (
    <PageLinkButton target={linkTarget(att, props.message)} />
  )
  if (att.mime === 'application/pdf')
    return (
      <>
        <FileChip
          att={att}
          preview={(url) => <PdfPreview url={url} id={att.media_id} name={att.name} size={att.size} />}
        />
        {share}
      </>
    )
  return (
    <>
      <AttachmentBody {...props} />
      {hasOwnControl(props.att) ? null : (
        <ShareButton att={props.att} shareOnly={props.att.kind === 'html' || isTextAtt(props.att)} />
      )}
      {share}
    </>
  )
}
