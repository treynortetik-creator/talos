// Little Talos (spec 8.9), drawn as a tondo: the black-figure robot in a terracotta disc with a black ring, the medallion
// at the bottom of a kylix cup. Each state plays one of the animated clips from assets/mascot/web (copied to
// public/brand/mascot/): HEVC with alpha (.mov) on Apple WebKit, VP9 with alpha (.webm) everywhere else, and a
// transparent PNG still (a frame of the same clip) as the poster and the fallback.
//
// Motion rules: `prefers-reduced-motion: reduce` always shows the still; only ONE mascot on the page plays at a time
// (the largest visible one wins, ties go to the newest); a mascot that is offscreen or in a hidden tab shows its still.
// While nobody is at Talos (inUse.ts) the clip is paused where it is, and goes on from there.
// The state is always also given in words (`role="img"` + label, or `decorative` when the words are already next to it).
// No clip is put on the page before the page's load event: a <video> holds that event until its media is ready, which on a
// slow connection or a slow media stack held a whole page's load for seconds. Until then (and whenever it may not play) the
// still shows.
import { type CSSProperties, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { PHONE_QUERY, useMediaQuery } from '../features/settings/useMedia.ts'
import { detectShell } from '../lib/native/detect.ts'
import { cn } from './cn.ts'
import { useInUse } from './inUse.ts'
import { gazeSheets, type MascotState, pickClip, statePose } from './mascotClips.ts'
import { useMascotGaze } from './useMascotGaze.ts'
import { useLocalDate, useMascotPose, useSeasonalActive } from './useMascotLook.ts'

export type { MascotState } from './mascotClips.ts'

const LABEL: Record<MascotState, string> = {
  sleeping: 'is sleeping',
  pleased: 'is ready',
  working: 'is working',
  beaming: 'is delighted',
  worried: 'is worried',
  listening: 'is listening',
  speaking: 'is speaking',
}

const ONCE = new Set(['beaming', 'worried', 'lie_down', 'get_up'])
const BASE = '/brand/mascot/talos'

/** Apple WebKit (Safari, every iOS browser) plays HEVC with alpha but not VP9 alpha; everyone else the reverse. */
function appleWebKit(): boolean {
  try {
    return typeof navigator !== 'undefined' && /Apple/.test(navigator.vendor ?? '')
  } catch {
    return false
  }
}
function clipSource(clip: string, apple = appleWebKit()) {
  return apple
    ? { src: `${BASE}-${clip}.mov`, type: 'video/quicktime' }
    : { src: `${BASE}-${clip}.webm`, type: 'video/webm' }
}

function prefersReducedMotion(): boolean {
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function onMotionChange(update: () => void) {
  const query = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)')
  if (!query) return () => {}
  query.addEventListener?.('change', update)
  return () => query.removeEventListener?.('change', update)
}

// ---- not before the page has loaded --------------------------------------------------------------------------------
let pageLoaded = typeof document === 'undefined' || document.readyState === 'complete'
const loadListeners = new Set<() => void>()
if (!pageLoaded && typeof window !== 'undefined')
  window.addEventListener(
    'load',
    () => {
      pageLoaded = true
      for (const l of loadListeners) l()
    },
    { once: true },
  )
const onLoad = (l: () => void) => {
  loadListeners.add(l)
  return () => loadListeners.delete(l)
}
const loadedNow = () => pageLoaded
/** True once the page's load event has fired (a clip mounted earlier would hold it). */
const usePageLoaded = (): boolean => useSyncExternalStore(onLoad, loadedNow, loadedNow)

// ---- one clip at a time -------------------------------------------------------------------------------------------
type Entry = { id: number; size: number; visible: boolean }
const entries = new Map<number, Entry>()
const listeners = new Set<() => void>()
let playing: number | null = null
let nextId = 1

function elect() {
  const hidden = typeof document !== 'undefined' && document.hidden
  let best: Entry | null = null
  if (!hidden)
    for (const e of entries.values())
      if (e.visible && (!best || e.size > best.size || (e.size === best.size && e.id > best.id))) best = e
  const winner = best?.id ?? null
  if (winner === playing) return
  playing = winner
  for (const l of listeners) l()
}
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', elect)

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}
const current = () => playing

/** True while this mascot holds the page's single "play" slot. */
function useClipTurn(size: number, wants: boolean, el: React.RefObject<HTMLElement | null>): boolean {
  const [id] = useState(() => nextId++)
  useEffect(() => {
    if (!wants) return
    const entry: Entry = { id, size, visible: true }
    entries.set(id, entry)
    let io: IntersectionObserver | null = null
    if (typeof IntersectionObserver === 'function' && el.current) {
      io = new IntersectionObserver((list) => {
        for (const x of list) entry.visible = x.isIntersecting
        elect()
      })
      io.observe(el.current)
    }
    elect()
    return () => {
      io?.disconnect()
      entries.delete(id)
      elect()
    }
  }, [id, size, wants, el])
  return useSyncExternalStore(subscribe, current, current) === id && wants
}

export function Mascot({
  state = 'pleased',
  size = 32,
  name = 'Talos',
  level,
  className,
  decorative,
  animate = true,
  seasonal = true,
}: {
  state?: MascotState
  size?: number
  /** Agent name for the accessible label. */
  name?: string
  /** 0..1 output loudness for `speaking`. */
  level?: number
  className?: string
  /** The state is already stated in words next to it. */
  decorative?: boolean
  /** false: always the still (banners, rows). */
  animate?: boolean
  /** false: never a seasonal look (the sidebar's Talos logo is the plain figure all year). */
  seasonal?: boolean
}) {
  const root = useRef<HTMLSpanElement | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const reduced = useSyncExternalStore(onMotionChange, prefersReducedMotion, () => true)
  // The mascot lives only in the Mac app's window (owner, 2026-12-13): not in a plain browser, and (owner, 2026-12-08) never on
  // the phone. Outside the Mac app, or at phone width, nothing is drawn: no still, no clip, no gaze.
  const phone = useMediaQuery(PHONE_QUERY)
  const hidden = phone || detectShell() !== 'desktop'
  // The resting pose keeps its turn even when its clip failed to load: the gaze sheet is a still, not a clip.
  const wants = !hidden && animate && !reduced && (statePose[state] === 'idle' || failed !== state)
  const loaded = usePageLoaded()
  const turn = useClipTurn(size, wants, root) && loaded
  const still = !useInUse()
  const { pose, ended } = useMascotPose(state, turn, still)
  const seasonalOn = useSeasonalActive()
  const clip = pickClip(pose, useLocalDate(), seasonal && seasonalOn)
  // The head follows the cursor only over a clip whose head a gaze sheet draws: the plain idle, and the Christmas idle with its hat.
  const sheet = gazeSheets.get(clip.name)
  const frame = useMascotGaze(root, turn && sheet !== undefined)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a clip put on the page while nobody is here waits too
  useEffect(() => {
    const video = root.current?.querySelector('video')
    if (still) video?.pause()
    else if (video?.paused && !video.ended) video.play()?.catch(() => {}) // refused: it stays the picture it is
  }, [still, clip.name, turn, frame === null])
  if (hidden) return null
  const poster = `${BASE}-${clip.asset}.png`
  const style: CSSProperties & Record<string, string | number> = { width: size, height: size }
  if (state === 'speaking' && level !== undefined) style['--mascot-level'] = Math.max(0, Math.min(1, level))
  const a11y = decorative
    ? ({ 'aria-hidden': true } as const)
    : ({ role: 'img', 'aria-label': `${name} ${LABEL[state]}` } as const)
  const source = clipSource(clip.asset)
  return (
    <span
      ref={root}
      className={cn('mascot', size >= 64 && 'mascot-lg', `mascot-${state}`, className)}
      data-state={state}
      data-clip={turn ? clip.asset : undefined}
      data-pose={clip.name}
      data-season={clip.season}
      style={style}
      {...a11y}
    >
      {frame !== null ? (
        <span
          aria-hidden="true"
          className="mascot-gaze"
          data-sheet={sheet}
          style={{ backgroundPosition: `${((frame % 7) * 100) / 6}% ${Math.floor(frame / 7) * 50}%` }}
        />
      ) : turn && failed !== state ? (
        <video
          key={clip.name}
          poster={poster}
          width={size}
          height={size}
          autoPlay
          loop={!ONCE.has(pose)}
          onEnded={ended}
          muted
          playsInline
          preload="auto"
          disablePictureInPicture
          onError={() => setFailed(state)}
        >
          <source src={source.src} type={source.type} onError={() => setFailed(state)} />
        </video>
      ) : (
        <img src={poster} alt="" width={size} height={size} draggable={false} />
      )}
      {clip.accessory && <img src={`/brand/mascot/${clip.accessory}.svg`} alt="" draggable={false} />}
    </span>
  )
}
