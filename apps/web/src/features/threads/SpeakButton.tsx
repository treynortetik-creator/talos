import type { MessageT } from '@talos-app/protocol'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { usePlaceWords } from '../../lib/hostWords.ts'
import { cn } from '../../ui/cn.ts'
import { IconPause, IconPlay } from '../../ui/icons.tsx'
import { Link } from '../../ui/link.tsx'
import { AudioLine, useAudioLine } from './AudioLines.tsx'
import { audioPlayer, useAudio } from './audioPlayer.ts'
import { REVEAL } from './messageRow.ts'
import { useReadAlong } from './readMark.ts'
import { cancelSpeak, forgetNoVoice, prepareSpeak, speakKey, startSpeak, useSpeak } from './speak.ts'
import { DWELL_MS, stopPreparing } from './speakAhead.ts'

const SETTINGS_VOICE = '/settings/notifications-voice?section=voice'
const ACTION =
  'inline-flex min-h-11 items-center gap-1.5 rounded-pill px-2.5 font-sans text-xs text-text-2 hover:bg-surface-2 hover:text-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px]'

/**
 * The play button under an agent message: Listen -> Preparing… (from the tap until it sounds; a tap stops it) -> Pause/Resume in the
 * app-level player. A start that did not take offers Play again. A failure says so in
 * words under the message and the button turns into Try again; a Mac with no voice says that, and a link to Settings > Voice
 * takes the button's place until the row is left (then it is Listen again). The audio is made by the Mac's own voice command
 * (see speak.ts); nothing is spoken until this button is tapped.
 */
export function SpeakButton({ m }: { m: MessageT }) {
  const client = useTalosClient()
  const key = speakKey(m.id)
  const view = useSpeak(m.id)
  const place = usePlaceWords()
  // On the way in too: the answer may have come after the row was left. Before paint, so the old words never show.
  useLayoutEffect(() => {
    forgetNoVoice(m.id)
    return () => forgetNoVoice(m.id)
  }, [m.id])
  const mine = useAudio((s) => s.item?.key === key)
  const playing = useAudio((s) => s.item?.key === key && s.playing)
  const dockFailed = useAudio((s) => s.item?.key === key && s.failed)
  const starting = useAudio((s) => s.item?.key === key && s.starting)
  const unheard = useAudio((s) => s.item?.key === key && (s.refused || s.cur === 0))
  const audioLine = useAudioLine(key)
  const asking = view.status === 'loading'
  const loading = asking || starting
  const failed = view.status === 'failed' || dockFailed
  const along = useReadAlong()
  // once the button has stayed on screen for a moment, the audio is fetched so that a tap plays it at once
  const shownRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const el = shownRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    let timer: ReturnType<typeof setTimeout> | undefined
    const watch = new IntersectionObserver((seen) => {
      clearTimeout(timer)
      if (seen.at(-1)?.isIntersecting)
        timer = setTimeout(() => prepareSpeak(client, { id: m.id, thread_id: m.thread_id }), DWELL_MS)
      else stopPreparing(m.id) // off the screen: the Mac hears no more asks and leaves it unmade
    })
    watch.observe(el)
    return () => {
      clearTimeout(timer)
      watch.disconnect()
      stopPreparing(m.id)
    }
  }, [client, m.id, m.thread_id])
  const live = loading || (mine && !dockFailed)
  useEffect(() => (live ? () => along?.over(m.id) : undefined), [live, along, m.id])
  const label = loading
    ? 'Cancel preparing audio'
    : playing
      ? 'Pause'
      : mine && !dockFailed
        ? unheard
          ? 'Play'
          : 'Resume'
        : failed
          ? 'Try again'
          : 'Listen'
  const onClick = () => {
    if (asking) return cancelSpeak(m.id)
    if (starting) return audioPlayer.pause()
    if (mine && playing && !dockFailed) return audioPlayer.pause()
    along?.press(m.id)
    if (mine && !dockFailed) return audioPlayer.resume()
    startSpeak(client, m)
  }
  const setUp = Boolean(view.noVoice) && label === 'Try again'
  const shown = loading ? 'Preparing audio…' : label
  return (
    <>
      {setUp ? (
        <Link to={SETTINGS_VOICE} className={ACTION}>
          Set up a voice
        </Link>
      ) : (
        <button
          ref={shownRef}
          type="button"
          data-testid="speak"
          data-state={
            loading ? 'loading' : playing ? 'playing' : mine && !dockFailed ? 'paused' : failed ? 'failed' : 'idle'
          }
          aria-label={`${label}${label === 'Listen' || label === 'Try again' ? ' to this message' : ''}`}
          aria-busy={loading}
          onClick={onClick}
          className={cn(ACTION, REVEAL)}
        >
          {loading ? (
            <span
              aria-hidden="true"
              className="size-3.5 rounded-full border-2 border-line border-t-text-2 motion-safe:animate-spin"
            />
          ) : playing ? (
            <IconPause width={14} height={14} />
          ) : (
            <IconPlay width={14} height={14} />
          )}
          <span>{shown}</span>
        </button>
      )}
      <AudioLine
        line={starting && audioLine === 'buffering' ? null : audioLine}
        className="m-0 w-full font-sans text-sm text-text-2"
      />
      {(failed && (view.message || dockFailed)) || view.note || (view.hint && !playing) ? (
        <p
          data-testid="speak-status"
          role={failed ? 'alert' : 'status'}
          className={cn('m-0 w-full font-sans text-sm', failed ? 'text-danger' : 'text-text-2')}
        >
          {failed
            ? ((view.noVoice ? place(view.message ?? '') : view.message) ??
              "The audio couldn't be played. Tap to make it again.")
            : [view.note, playing ? undefined : view.hint].filter(Boolean).join(' ')}
        </p>
      ) : null}
    </>
  )
}
