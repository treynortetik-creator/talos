// The message audio player. One <audio> element lives in this module, shared by every message's own player: a row is a view
// of this store (it asks to play and reads back playing / position), and only one clip plays at a time. One element on purpose:
// iOS lets an element that has played from a tap start its next source without another tap (the next voice note, a follow-up
// reply), which a fresh element per message would not. There is no floating player: audio starts and stops from the message's
// own button. Leaving the screen stops it only where nothing else could (no system controls: AudioOnLeave); with lock-screen,
// Control Center or media-key controls it plays on. The store also owns the saved position, the lock-screen
// session and the queue of voice notes that follows the one playing (captured at play time, so it survives a scrolled-away row).
import { useSyncExternalStore } from 'react'
import { getPlatform } from '../../lib/platform.ts'
import {
  type AudioTraceCode,
  type AudioTraceInput,
  infoAudioTrace,
  ORDER_CODES,
  playerTrace,
  recordAudioTrace,
} from '../problems/audioTrace.ts'
import { claimDecodeRetry, resetDecodeRetry } from './audioDecodeRetry.ts'
import { fallbackSrc, pageVisible, reloadElement, setRate } from './audioElement.ts'
import { createInterruptionTracker, interruptionHandler, SUSPENDED_MS, watchAudioSession } from './audioInterruption.ts'
import { LockScreen, mediaControlsAvailable } from './audioLockScreen.ts'
import { Pieces } from './audioPieces.ts'
import {
  __resetPositionsForTests,
  clearSavedPositions,
  NEAR_END_S,
  onPositionsChanged,
  resumeAt,
  storePosition,
} from './audioPositions.ts'
import {
  beginRouteWait,
  cancelRouteWait,
  finishRouteWait,
  markCapped,
  markPlayed,
  markRoute,
  orderNow,
  pendingWait,
  type RouteWait,
} from './audioRouteWait.ts'
import type { AudioItem, AudioPart, AudioState } from './audioTypes.ts'
import { createWaitTrace } from './audioWaitTrace.ts'
import { loadSpeed, onSpeedStored, type Speed, saveSpeed } from './speed.ts'

export type { AudioItem, AudioPart, AudioState } from './audioTypes.ts'

type RowHandle = { src: string; onError: () => void }

export { mediaControlsAvailable } from './audioLockScreen.ts'
export { isTransientPath, screenOf } from './audioPaths.ts'

export const SAVE_EVERY_MS = 5000
export const SEEK_STEP_S = 10
export { ROUTE_WAIT_MS } from './audioRouteWait.ts'
export const AUDIO_ELEMENT_ID = 'talos-audio'
export { clearSavedPositions, MAX_SAVED, NEAR_END_S, POSITIONS_KEY, savedPosition } from './audioPositions.ts'

onPositionsChanged(() => set({ rev: state.rev + 1 }))

// ---- the store -----------------------------------------------------------------------------------------------------------
let state: AudioState = {
  item: null,
  src: '',
  playing: false,
  cur: 0,
  duration: 0,
  failed: false,
  refused: false,
  buffering: false,
  starting: false,
  speed: 1,
  rev: 0,
}
const listeners = new Set<() => void>()
let speedLoaded = false

function set(patch: Partial<AudioState>): void {
  state = { ...state, ...patch }
  if (!wanted) state.starting = false // whatever ended the start
  for (const l of [...listeners]) l()
}

if (typeof window !== 'undefined') onSpeedStored((speed) => setSpeed(speed, false)) // another tab, or a restore

export function getAudioState(): AudioState {
  if (!speedLoaded) {
    speedLoaded = true
    state = { ...state, speed: loadSpeed() }
  }
  return state
}
export function subscribeAudio(l: () => void): () => void {
  listeners.add(l)
  return () => void listeners.delete(l)
}
/** Selectors must return primitives or stable references (they run on every store change). */
export function useAudio<T>(select: (s: AudioState) => T): T {
  return useSyncExternalStore(subscribeAudio, () => select(getAudioState()))
}

// ---- the element ---------------------------------------------------------------------------------------------------------
let el: HTMLAudioElement | null = null
/** The queue after the current clip: captured when playback starts, so it works after the thread is gone. */
let queue: AudioItem[] = []
/** Where to jump once the browser has the metadata (a seek before that is ignored, notably on iOS). */
let pendingSeek: number | null = null
/** Chrome's recorder WebM has no duration: seeking to the end makes the browser compute it. */
let fixing = false
let lastSave = 0
/** Set when a clip ends: the element then reads its own end, which must not be saved as a spot to resume. */
let finished = false
/** A `stalled` or `waiting` that lasts is traced (audioWaitTrace.ts). */
const slowWait = createWaitTrace({
  element: () => el,
  playing: () => Boolean(state.item && state.playing),
  moved: (a, at) => Math.abs(a.currentTime - at) > MOVED_S,
  trace: (event) => trace('stalled-long', { detail: event }),
})
/** A clip that was playing when the unsized-WebM fix paused it: play it again once the fix is done. */
let fixResume = false
const rows = new Map<string, () => RowHandle>()
/** The clip a call paused, for the end of the call (item 6b). */
const calls = createInterruptionTracker()

// ---- a clip in pieces (audioPieces.ts) -------------------------------------------------------------------------------------
const pieces = new Pieces({
  item: () => state.item,
  setItem: (item) => set({ item }),
  setDuration: (duration) => set({ duration }),
  load: (src, local, cur, play, gapless) => {
    if (!el) return
    finished = false
    if (play && gapless) return advanceGapless(el, src, local, cur)
    loadSource(el, src, local, { cur, buffering: false, duration: pieces.total() })
    if (play) startPlayback(true)
  },
  local: () => pendingSeek ?? (el && Number.isFinite(el.currentTime) ? el.currentTime : 0),
  current: () => ({ src: state.src, failed: state.failed }),
  restart: (was) => void ((was || (wanted && !watchOverdue())) && startPlayback()),
  wanted: () => wanted,
  finish: () => {
    if (state.item) storePosition(state.item.mediaId, null) // heard to the end
    finished = true
    stop()
  },
})
/** The next piece of a listen (or a skip within one): element, route and playing state kept, play() in this tick, no route call. */
function advanceGapless(a: HTMLAudioElement, src: string, local: number, cur: number): void {
  cancelRouteWait()
  endedBySleep = false
  nudges = 0
  loadSource(a, src, local, { cur, buffering: false, playing: true, duration: pieces.total() })
  wanted = true
  armStallWatch(true)
  playNow(a, startGen) // a refusal still ends in Resume
}

const whole = (local: number): number => pieces.whole(local)
/** Where the clip is now (the lock screen can ask between two timeupdate events: read the element, not the last stored value). */
function spotNow(): number {
  const a = el
  if (pieces.awaiting) return state.cur // waiting for the next piece: where it stopped
  if (pendingSeek !== null) return whole(pendingSeek)
  return a && a.readyState > 0 && Number.isFinite(a.currentTime) ? whole(a.currentTime) : state.cur
}
export const appendParts = (key: string, list: AudioPart[], done: boolean): void => pieces.append(key, list, done)
export const endParts = (key: string): void => pieces.end(key)
export const partSrcChanged = (key: string, mediaId: string, src: string): void => pieces.srcChanged(key, mediaId, src)
export const currentPartId = (): string | undefined => pieces.currentId()

/** Loads `src` into the element at `at` seconds, paused (the store says so too: a play() that then does nothing is no system pause). */
function loadSource(a: HTMLAudioElement, src: string, at: number, patch: Partial<AudioState>): void {
  startGen++
  pendingSeek = at > 0 ? at : null
  moved = false // nothing of this source was heard yet: a pause before its first sound is a start that did not take
  fixing = false
  fixResume = false
  set({ src, failed: false, playing: false, ...patch })
  a.src = src
  a.dataset.piece = pieces.currentId() ?? '' // which piece, for the specs: the src may be a blob URL
  applySpeed()
  reloadElement(a)
}

function audio(): HTMLAudioElement {
  if (el) return el
  const a = new Audio()
  a.id = AUDIO_ELEMENT_ID
  a.preload = 'metadata'
  a.hidden = true
  a.addEventListener('play', () => {
    nudgePausePending = false // a restart's pause event has come and gone
    askedPause = false
    // It started on waking with no tap behind it (a play() swallowed before the sleep): stopped again, not followed.
    if (watchOverdue() || endedBySleep) return endAfterSuspension(a)
    const rw = pendingWait(startGen)
    if (rw && !a.paused) rw.still = false // it started by itself in the wait: a pause now is its own
    if (!a.paused) wanted = true // it plays: the intent follows the element
    set({ playing: true, refused: false })
    applySpeed() // WebKit can fall back to 1x when a paused clip starts again
    pushPosition()
  })
  a.addEventListener('playing', () => {
    applySpeed()
    slowWait.clear() // whatever it was waiting for has come
    set({ buffering: false, starting: false })
    pushPosition() // the clock runs again
    armStallWatch()
  })
  a.addEventListener('pause', () => {
    const asked = askedPause
    askedPause = false
    // a piece's end pauses the element just before 'ended' (WebKit): the listen goes on, so that is no stop (a shell "began" is no pause)
    if (a.ended && !asked && wanted && pieces.continues()) return void calls.paused(state.item?.key)
    if (nudgePausePending) {
      nudgePausePending = false
      return // the one pause our own restart caused, not a stop
    }
    if (pendingWait(startGen)?.still && !fixing) {
      // The event of an earlier pause of ours (Pause, then Play at once) lands during the wait: the start stands, the row catches up.
      set({ playing: false, buffering: false })
      savePosition()
      pushPosition(false)
      return
    }
    // The element goes on saying it plays (a pause that was meant for an earlier play, or WebKit's media session interrupted):
    // follow the element, not the event. The clip is still wanted, so the watch checks that it really moves.
    if (!a.paused && wanted && state.item && !fixing) {
      if (!asked) trace('interrupted', { detail: 'stale' })
      armStallWatch()
      return
    }
    // WebKit answers a play() it cannot begin yet (the phone's audio is still changing hands) with a pause, before any sound. The tap
    // stands: the watch starts it again, within its tries, and a start that never takes ends in the line.
    if (!asked && !a.ended && wanted && !moved && state.item && !fixing && pageVisible()) {
      calls.paused(state.item.key) // if it was a call after all, its end may still start the clip
      set({ playing: false, buffering: false, starting: true })
      pushPosition(false)
      return armStallWatch(true, START_RETRY_MS)
    }
    // A pause nobody asked for while a clip was playing: a call, Siri or another app took the audio route.
    if (!asked && !a.ended && !fixing && state.item && state.playing) {
      calls.hold(held(traceInput('interrupted')))
      calls.paused(state.item.key)
    }
    if (fixing)
      armStallWatch() // the fix's own pause: a fix seek that never lands must still end in a line
    else {
      wanted = false
      disarmStallWatch()
    }
    set({ playing: false, buffering: false })
    savePosition()
    pushPosition()
    if (!fixing) releaseRoute(false, !asked) // a pause nobody asked for: iOS has the route, no call to the shell
  })
  a.addEventListener('loadedmetadata', onMetadata)
  a.addEventListener('durationchange', () => {
    if (Number.isFinite(a.duration) && a.duration > 0 && state.item) {
      set({ duration: lengthFrom(a.duration) })
      pushPosition()
    }
  })
  a.addEventListener('timeupdate', onTime)
  a.addEventListener('stalled', () => slowWait.arm('stalled'))
  a.addEventListener('waiting', () => slowWait.arm('waiting'))
  a.addEventListener('ended', onEnded)
  a.addEventListener('error', onError)
  try {
    document.body.appendChild(a)
  } catch {
    /* no document (a unit test of the store) */
  }
  if (typeof window !== 'undefined') {
    // The page can be gone before a timer fires: keep the spot when it goes to the background or closes.
    window.addEventListener('pagehide', savePosition)
    document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && savePosition())
  }
  watchAudioSession(() => (state.playing || calls.holding()) && interrupted('interrupted'), calls.cancelReport)
  el = a
  applySpeed()
  return a
}

/** The element itself, for the Playwright specs and unit tests. */
export const audioElement = (): HTMLAudioElement => audio()
/** Row mount: makes sure the element (and its speed) exists, without loading anything. */
export const ensureAudio = (): void => void audio()

const applySpeed = (): void => void (el && setRate(el, getAudioState().speed))

/** The element knows its length: the clip's length (in pieces: this piece's, and the sum of all known). */
function lengthFrom(d: number): number {
  if (!pieces.parts) return d
  pieces.setLength(d)
  return pieces.total()
}

function applyPending(a: HTMLAudioElement): void {
  if (pendingSeek === null || !Number.isFinite(a.duration) || !(a.duration > 0)) return
  const t = Math.max(0, Math.min(pendingSeek, a.duration))
  pendingSeek = null
  try {
    a.currentTime = t
  } catch {
    /* not seekable yet */
  }
  set({ cur: whole(t) })
  armStallWatch() // the jump is not movement: look again from here
}

function onMetadata(): void {
  const a = el
  if (!a || !state.item) return
  if (Number.isFinite(a.duration) && a.duration > 0) {
    set({ duration: lengthFrom(a.duration) })
    applyPending(a)
  } else if (a.duration === Number.POSITIVE_INFINITY) {
    // Seeking to the end of a playing element ends it (and would wipe the saved spot, or skip to the next note): do the
    // fix paused, then carry on playing.
    fixing = true
    fixResume = state.playing || pendingWait(startGen) !== null // a start waiting for the route plays after the fix
    cancelRouteWait()
    if (fixResume) {
      try {
        askedPause = true
        a.pause()
      } catch {
        /* ignore */
      }
    }
    a.currentTime = 1e101
  }
  applySpeed()
}

function onTime(): void {
  const a = el
  if (!a || !state.item) return
  if (fixing) {
    fixing = false
    if (Number.isFinite(a.duration) && a.duration > 0) set({ duration: a.duration })
    const back = pendingSeek ?? 0
    pendingSeek = null
    a.currentTime = back
    set({ cur: back })
    armStallWatch() // the jump is not movement: look again from here
    if (fixResume) {
      fixResume = false
      if (!watchOverdue()) startPlayback(true) // resuming after the fix is not a tap; after a sleep the overdue tick ends it
    }
    return
  }
  if (pendingSeek !== null) return // the jump has not landed yet: the element still reads 0
  if (Math.abs(whole(a.currentTime) - state.cur) > MOVED_S) {
    nudges = 0
    moved = true
    slowWait.clear() // it is moving: a `waiting` that came before is over
    if (state.buffering || state.starting) {
      set({ buffering: false, starting: false })
      pushPosition() // the clock runs again
    }
  }
  set({ cur: whole(a.currentTime) })
  if (Date.now() - lastSave >= SAVE_EVERY_MS) {
    savePosition()
    pushPosition() // the lock screen's clock follows the same 5 s tick as the saved spot
  }
}

function onError(): void {
  const it = state.item
  if (!it || state.failed) return // a stop() cleared the source, or this failure was told already (a rejected play(), then the element's own event)
  const code = el?.error?.code ?? 0
  trace('media-error', { mediaError: code })
  if (el && claimDecodeRetry(`${it.key} ${state.src}`, code)) {
    // A decode error on bytes that are fine: the same source once more at this spot, and on if he was listening. Once per clip.
    const listening = wanted // what he wants now: a Pause still in flight (its event not here yet) is not undone
    reloadSource(el, 'decode', listening)
    if (listening) startPlayback(true)
    return
  }
  wanted = false
  disarmStallWatch()
  savePosition()
  // A row says it through its rehydrate line; a clip with no row registered (the Files sheet) says it as a refusal.
  set({ failed: true, playing: false, refused: !rows.has(it.key), buffering: false })
  pushPosition(false) // no 'pause' event follows a failed load: the lock screen's clock must stop here
  // A mounted row owns the rehydrate (`useMediaSrc` asks the Mac and bumps the URL); a gone row leaves the failed state until a row mounts (`registerRow`).
  rows.get(it.key)?.().onError()
}

function onEnded(): void {
  const done = state.item
  if (!done || fixing) return // a fix's seek to the end is not the clip ending
  if (pieces.next()) {
    // the next piece plays in the same element, or is still being made: wait here, wanted, and go on when it is added
    if (!pieces.awaiting || !wanted) return
    disarmStallWatch()
    set({ playing: true, buffering: true, starting: false, cur: pieces.total() })
    pushPosition(false)
    return
  }
  storePosition(done.mediaId, null) // heard to the end: the next play starts from the top
  finished = true
  const next = queue.shift()
  if (next) {
    open(next, rows.get(next.key)?.().src ?? fallbackSrc(next.mediaId), queue, { play: true })
    return
  }
  stop()
}

/** Saves where he is. Near the end the entry is dropped instead (the clip counts as heard). */
function savePosition(): void {
  const it = state.item
  const a = el
  if (!it || !a || finished || pendingSeek !== null || fixing || state.failed) return
  lastSave = Date.now()
  const t = whole(a.currentTime)
  const dur = state.duration || (it.durationMs ?? 0) / 1000
  if (!(t > 1)) return
  // a clip still being made is not near its end just because it is near the end of what is made so far
  if (dur > 0 && dur - t < NEAR_END_S && (!pieces.parts || it.partsDone)) storePosition(it.mediaId, null)
  else storePosition(it.mediaId, t)
}

// ---- lock screen / audio route (audioLockScreen.ts) ---------------------------------------------------------------------------
const lock = new LockScreen({
  item: () => state.item,
  // where the element is in the whole clip; waiting for the next piece: where it stopped
  position: () => ({
    duration: state.duration || (state.item?.durationMs ?? 0) / 1000,
    position: spotNow(),
  }),
  rate: (playing) => (playing && !state.buffering ? state.speed : 0),
  controls: {
    play: () => resume(),
    pause: () => pause(),
    seekbackward: () => seekBy(-SEEK_STEP_S),
    seekforward: () => seekBy(SEEK_STEP_S),
    seekto: (t) => seek(t),
  },
  // a call's start and end (item 6b): the end of one starts again the clip the system paused
  onInterruption: interruptionHandler(calls, {
    key: () => state.item?.key,
    playing: () => state.playing,
    startable: () => !wanted && !state.failed,
    interrupted: () => interrupted('native'),
    routeLost: () => (wanted ? pause() : void pauseRequests++), // idle: a Listen still being made stays silent
    trace: (code) => infoAudioTrace(traceInput(code, { detail: 'native' })),
    resume: () => resume(), // the same start as the lock screen's Play: a refused play() shows on the row, as any refusal does
  }),
})
const applySession = (route: boolean): Promise<void> | undefined => lock.apply(route)
const pushPosition = (playing: boolean = state.playing): void => lock.push(playing)
const releaseRoute = (handOver = false, bySystem = false): void => lock.releaseRoute(handOver, bySystem)
const releaseSession = (): void => lock.release()

/** True while a loaded clip has live system controls, so he can stop it without the screen it started on. */
export const controlsActive = (): boolean => lock.held && mediaControlsAvailable()

/**
 * Drive takes the audio route for itself and gives it back with `mediaSession.clear()` / `'auto'`. If a clip is
 * still loaded, put its session back so those exits cannot wipe the lock-screen controls of a live clip.
 */
export function reclaimSession(): void {
  if (state.item) applySession(state.playing)
}

// ---- transport -----------------------------------------------------------------------------------------------------------
// ---- a start that does not move ----------------------------------------------------------------------------------------
// WebKit (Safari and the iPhone shell) can start a clip, take a pause in the first instants and then start again, and sit
// there: not paused, enough data, the position stuck at the start, for good. Only a fresh pause and play gets it going (found
// with Playwright's WebKit: play, pause, play again stalled about one run in five). It can also answer play() with nothing at
// all (no event, a promise that never settles) while its media session counts as interrupted. So a start the owner asked for
// (`wanted`) that has not moved after a moment is helped, within MAX_NUDGES tries: a pause and play, and last the source loaded
// again at the same spot with the audio route taken anew. Then it stops, and the row says so. The watch never helps a clip the
// system paused once it had moved (a call), and never after the page was suspended: it only completes what a tap asked for.
export const STALL_MS = 1500
/** After a pause that took the start back: long enough for the audio to have changed hands. */
const START_RETRY_MS = 400
const MAX_NUDGES = 2
const MOVED_S = 0.1 // less than this much movement in STALL_MS is not playing
let stallTimer: ReturnType<typeof setTimeout> | null = null
/** When the watch was armed; kept across a re-arm of a watch that is overdue, so a suspension is not forgotten by an event on waking. */
let watchArmedAt = 0
let nudges = 0
/** Our own restart is about to cause exactly one 'pause' event: that one is not a stop. */
let nudgePausePending = false
/** We asked the element to pause: its next 'pause' event is ours, not an interruption by the system. */
let askedPause = false
/**
 * The owner wants the clip to play: set by `startPlayback`; cleared by a pause, `stop`, a real pause event (the element is
 * paused and it is not our own), the end, a refusal, an error and the give-up. The element and the store follow it, not the other
 * way round: a stale event cannot unset it.
 */
let wanted = false
/** The clip has moved since its last tap or load: a pause from now on is a stop, not a start that did not take. */
let moved = false
/** Bumped by every start, open and stop: a refusal from an older start (its promise settles late) does nothing. */
let startGen = 0
/** A start the page slept through ended with the line: until the next start, open or stop, an element that starts by itself is stopped. */
let endedBySleep = false

function clearStallTimer(): void {
  if (stallTimer) clearTimeout(stallTimer)
  stallTimer = null
}

/** Both timers (the stall restart and the slow-wait trace), and a start still waiting for the route. */
function disarmStallWatch(): void {
  cancelRouteWait()
  clearStallTimer()
  slowWait.clear()
}

/** The input of one audio trace (codes and numbers; see problems/audioTrace.ts): the element's state and the loaded clip's type and size. */
function traceInput(code: AudioTraceCode, extra: Pick<AudioTraceInput, 'detail' | 'mediaError'> = {}): AudioTraceInput {
  const order = ORDER_CODES.has(code) ? { order: orderNow() } : {}
  return playerTrace({ code, ...extra, restarts: nudges, ...order }, el, state.item)
}
const trace = (...a: Parameters<typeof traceInput>) => recordAudioTrace(traceInput(...a))
// A held trace: its input is fixed now, the sink is chosen when the pairing window closes.
const held = (i: AudioTraceInput) => (quiet: boolean) => (quiet ? infoAudioTrace : recordAudioTrace)(i)
/** The system interrupted the audio: a console line now, a Problem only if it has not ended in INTERRUPTION_REPORT_MS. */
function interrupted(detail: string): void {
  if (!state.item || calls.pending()) return // WebKit and the shell both say so: one line, one timer
  infoAudioTrace(traceInput('session-interrupted', { detail }))
  calls.report(() => void (!state.playing && trace('session-interrupted', { detail })))
}

/** A watch whose tick should have come long ago: the page was suspended. */
const watchOverdue = (): boolean => stallTimer !== null && Date.now() - watchArmedAt > SUSPENDED_MS

/** `fresh`: a tap starts its own clock, whatever the old watch was owed. */
function armStallWatch(fresh = false, ms = STALL_MS): void {
  const overdue = !fresh && watchOverdue()
  clearStallTimer()
  const a = el
  if (!a || !state.item || !wanted) return
  const at = a.currentTime
  if (!overdue) watchArmedAt = Date.now()
  const armedAt = watchArmedAt
  stallTimer = setTimeout(() => {
    stallTimer = null
    const b = el
    if (!b || !state.item || !wanted) return
    // The page was suspended since the watch was armed (a locked phone, a call): the element has moved on without us. Whatever the
    // element does by itself now is not what the owner asked for a moment ago, so a clip that is not moving is stopped (a start still
    // pending ends in the line, and its play() is aborted so it cannot come alive late). One that has moved is playing: left alone.
    if (Date.now() - armedAt > SUSPENDED_MS && (b.paused || Math.abs(b.currentTime - at) <= MOVED_S))
      return endAfterSuspension(b)
    // A start still waiting for the route (cap and answer both late: a page whose timers were held back) has not called play(): let it through.
    const rw = pendingWait(startGen)
    if (rw) {
      endRouteWait(rw, 'watch')
      if (rw.rearm || !wanted) return // it re-armed the watch; a joining tap's wait does not own it: judge the try as usual
    }
    // Waiting for the file, a jump or the fix to land is slow, not stuck: say so, and look again later.
    if (fixing || b.seeking || pendingSeek !== null || (!b.paused && b.readyState < 3)) {
      if (!state.buffering) {
        set({ buffering: true })
        pushPosition(false)
      }
      return armStallWatch()
    }
    // The system paused the element and its 'pause' event has not come yet (a call): that is a stop, not a start to help along.
    if (b.paused && state.playing && nudges === 0) return pausedBySystem()
    if (!b.paused && Math.abs(b.currentTime - at) > MOVED_S) {
      // moving (a stuck clip creeps by microseconds)
      if (state.buffering) set({ buffering: false })
      return pushPosition()
    }
    if (nudges >= MAX_NUDGES) {
      // Nothing helped: stop here and say so, so the screen matches the element (Play is there to try again).
      wanted = false
      nudgePausePending = false
      trace('give-up', { detail: b.paused ? 'silent' : 'frozen' })
      pauseElement(b)
      set({ playing: false, refused: true, buffering: false })
      pushPosition(false)
      releaseRoute()
      nudges = 0 // a new tap on Play gets its own tries
      return
    }
    nudges++
    set({ buffering: true }) // being helped: not playing yet, so the clock stands still
    pushPosition(false)
    if (nudges < MAX_NUDGES) {
      trace('restart')
      nudgePausePending = !b.paused
      pauseElement(b)
    } else reloadSource(b)
    startPlayback(true)
  }, ms)
}

/** A start that the page slept through, with nothing moving: nobody asked for what the element does now. It is stopped (with the refused line when it was still pending), and so is a wait for the route. */
function endAfterSuspension(a: HTMLAudioElement): void {
  const pending = !state.playing || state.buffering
  clearStallTimer()
  cancelRouteWait()
  if (!a.paused || pending) pauseElement(a)
  pausedBySystem()
  if (pending) {
    set({ refused: true })
    endedBySleep = true // a play() the page swallowed may still come alive: that is stopped too, until the next start
  }
}

/** The element is paused and the store still says playing: the same as a real 'pause' event, which will come (or has been lost). */
function pausedBySystem(): void {
  calls.hold(held(traceInput('interrupted', { detail: 'tick' })))
  calls.paused(state.item?.key)
  wanted = false
  savePosition()
  set({ playing: false, buffering: false })
  pushPosition(false)
  releaseRoute(false, true)
}

function pauseElement(a: HTMLAudioElement): void {
  try {
    askedPause = true
    a.pause()
  } catch {
    /* ignore */
  }
}

/**
 * The last try: the source again at the same spot (as `rowSrcChanged` does). The audio route is given back and taken anew, but
 * only on a page that can be seen: a hidden page cannot take it back, so it keeps what it has. `takeRoute` false (a clip that is
 * not wanted playing) leaves the route as it is.
 */
function reloadSource(a: HTMLAudioElement, detail?: string, takeRoute = true): void {
  trace('reload', detail ? { detail } : {})
  const at = Number.isFinite(a.currentTime) ? a.currentTime : state.cur - whole(0)
  nudgePausePending = !a.paused
  pauseElement(a)
  pendingSeek = at > 0 ? at : null
  if (takeRoute && pageVisible()) {
    getPlatform().audioSession.set('auto')
    lock.route = 'none'
  }
  a.src = state.src
  reloadElement(a)
  applySpeed() // a load can start the element over at 1x: put the speed back before play()
}

function startPlayback(recovery = false): void {
  const a = audio()
  // A tap while an earlier start is still waiting for the route joins it: one route call, one play(), the timer goes on.
  const waiting = wanted && !recovery ? pendingWait(startGen, SUSPENDED_MS) : null
  if (waiting) {
    waiting.at = Date.now() // the owner tapped just now
    return
  }
  cancelRouteWait() // an older wait (a source change, a restart) is replaced by this start
  endedBySleep = false
  // A tap while an earlier one is still being tried joins it: its tries and timer go on, so tapping again and again cannot keep a
  // start from ending in sound or in the line. The tap still calls play().
  const joins = !recovery && wanted && stallTimer !== null && !state.playing && !watchOverdue()
  const gen = ++startGen
  if (!recovery) calls.forget(true) // Play settles the held pause and leaves nothing for the end of a call to restart
  if (!recovery && !joins) {
    nudges = 0 // a tap's own tries
    if (state.refused) set({ refused: false })
  }
  const tapAt = Date.now()
  markRoute(tapAt)
  const answered = applySession(true)
  lastSave = Date.now()
  wanted = true
  if (!recovery) moved = false
  if (!recovery && !state.playing) set({ starting: true })
  if (!joins) armStallWatch(!recovery)
  if (!answered) {
    playNow(a, gen) // a browser: inside the tap
    return
  }
  beginRouteWait(
    { gen, at: tapAt, rearm: !joins, still: a.paused, pos: a.currentTime },
    answered,
    () => gen === startGen,
    endRouteWait,
  )
}

/** The wait ends once (the shell's answer, the cap, or the watch's tick on a page whose timers are held back); play() follows unless the start was cancelled. */
function endRouteWait(rw: RouteWait, how: 'answer' | 'cap' | 'watch'): void {
  if (!finishRouteWait(rw) || rw.gen !== startGen || !wanted || !state.item) return // already over, or cancelled meanwhile
  const a = audio()
  // Slept through (nobody tapped a moment ago), unless the element has moved since: that one is playing.
  if (Date.now() - rw.at > SUSPENDED_MS && (a.paused || Math.abs(a.currentTime - rw.pos) <= MOVED_S)) {
    endAfterSuspension(a)
    return
  }
  markCapped(how !== 'answer')
  playNow(a, rw.gen)
  if (rw.rearm) armStallWatch(true) // the watch counts from play(), not from the tap (a tap that renewed the wait is a fresh one)
}

/** Calls play() for the start `gen`: a refusal is told, an older start's answer is ignored. */
function playNow(a: HTMLAudioElement, gen: number): void {
  markPlayed()
  let p: Promise<void> | undefined
  try {
    p = a.play()
  } catch (e) {
    refuse((e as { name?: string } | null)?.name ?? 'threw')
    return
  }
  p?.catch((e: unknown) => {
    const name = (e as { name?: string } | null)?.name
    if (gen !== startGen) return // a newer start, a load or a stop came since: this answer is old
    if (name === 'AbortError') return // the browser aborted it (a pause, a load): the watch sees to the rest
    refuse(name ?? 'unknown')
    // A file this client cannot decode is a load failure: the row's rehydrate line says it (the element's own 'error' may not have come).
    if (name === 'NotSupportedError') onError()
  })
}

/** play() failed outright: never silent, the row shows the refusal, and the route is not held for a clip that is not playing. */
function refuse(name: string): void {
  wanted = false
  disarmStallWatch()
  trace('play-rejected', { detail: name })
  // A load failure the element already told (its error event came first, with no row to say it) keeps the line it set.
  set({ playing: false, refused: name !== 'NotSupportedError' || (state.failed && state.refused), buffering: false })
  pushPosition(false)
  releaseRoute()
}

/**
 * Loads a clip into the player (and plays it). `rest` is the queue that follows it, captured now. A clip already loaded is
 * not reloaded, so tapping a row's play on what is already loaded just continues it.
 */
export function open(
  item: AudioItem,
  src: string,
  rest: AudioItem[] = [],
  opts: { play: boolean; at?: number } = { play: true },
): void {
  const a = audio()
  getAudioState()
  const cur = state.item
  queue = [...rest]
  // the same clip in pieces, asked for again (a new tap on Listen): keep the spot, take any new pieces
  const samePieces = Boolean(cur?.key === item.key && pieces.parts && item.parts?.length && !state.failed)
  if (samePieces || (cur && cur.key === item.key && state.src === src && !state.failed)) {
    if (samePieces) appendParts(item.key, item.parts as AudioPart[], item.partsDone === true)
    if (opts.at !== undefined) seek(opts.at)
    if (opts.play && !(pieces.awaiting && wanted)) {
      if (pieces.awaiting) resume()
      else startPlayback()
    }
    return
  }
  if (cur) savePosition() // flush the clip he is leaving
  calls.forget()
  resetDecodeRetry()
  disarmStallWatch()
  endedBySleep = false
  startGen++
  nudges = 0
  nudgePausePending = false
  wanted = false
  finished = false
  const at =
    opts.at ??
    (cur && cur.key === item.key && state.failed ? state.cur : resumeAt(item.mediaId, (item.durationMs ?? 0) / 1000))
  fixing = false
  fixResume = false
  pieces.reset()
  set({ item, src, playing: false, cur: at, duration: 0, failed: false, refused: false, buffering: false })
  // in pieces: a saved spot in a later piece starts that piece there
  const spot = pieces.parts ? pieces.startAt(at) : { idx: 0, local: at }
  pieces.part = spot.idx
  pendingSeek = spot.local > 0 ? spot.local : null
  const load = pieces.parts?.[spot.idx]?.src ?? src
  if (pieces.parts) set({ src: load, cur: pieces.offset(spot.idx) + spot.local, duration: pieces.total() })
  a.src = load
  a.dataset.piece = pieces.currentId() ?? ''
  applySpeed()
  reloadElement(a)
  if (opts.play) startPlayback()
  else if (state.item) applySession(false)
  if (pieces.parts) pieces.prefetch(spot.idx + 1) // the next piece comes while this one plays
}

export function resume(): void {
  if (!state.item) return
  if (!pieces.awaiting && !state.failed) return void startPlayback()
  calls.forget(true)
  if (pieces.awaiting) {
    // waiting for the next piece: it plays when it comes
    wanted = true
    set({ playing: true, buffering: true })
    return
  }
  rows.get(state.item.key)?.().onError() // the row rehydrates the failed clip; a later mount hears the failure too
}

/**
 * Counts every request to pause, even one with nothing loaded. Drive asks the player to step aside
 * as it starts, so a caller that began waiting earlier can tell the route was taken from under it (see speak.ts).
 */
let pauseRequests = 0
export const pauseRequestCount = (): number => pauseRequests

/** Pauses the clip. `handOver`: the caller (Drive) takes the audio route next, so it is given back, not held. */
export function pause(opts: { handOver?: boolean } = {}): void {
  pauseRequests++
  calls.forget() // his pause stands, whatever the end of a call says
  const a = el
  if (!a || !state.item) return
  wanted = false
  // paused while waiting for the next piece: it loads when it comes, and waits for Play
  if (pieces.awaiting) set({ playing: false, buffering: false })
  else {
    fixResume = false // a pause during the unsized-WebM fix is not undone when the fix lands
    disarmStallWatch()
    nudgePausePending = false // this pause is a real one, even right after a restart
    const still = a.paused // already paused (a restart's wait): no pause event will come to say so
    pauseElement(a)
    if (state.buffering || state.starting || (still && state.playing))
      set({ buffering: false, ...(still ? { playing: false } : {}) })
    savePosition()
  }
  pushPosition(false)
  // The element's own 'pause' event comes later; Drive starting right now must not wait for it.
  releaseRoute(opts.handOver === true)
}

export function toggle(): void {
  if (state.playing) pause()
  else resume()
}

export function seek(t: number): void {
  const a = el
  const it = state.item
  if (!a || !it) return
  const dur = state.duration || (it.durationMs ?? 0) / 1000
  if (!dur) return
  const next = Math.max(0, Math.min(dur, t))
  if (!(next > 1)) storePosition(it.mediaId, null) // back at the top: the old spot is no longer where he is
  // in pieces: over the whole clip; a spot past what is made so far stops at its end (and waits there for the next piece)
  const spot = pieces.parts ? pieces.locate(next) : { idx: pieces.part, local: next }
  if (spot.idx !== pieces.part || pieces.awaiting)
    pieces.load(spot.idx, spot.local, wanted, wanted && lock.route === 'playing')
  else if (pendingSeek !== null || a.readyState === 0) pendingSeek = spot.local
  else {
    try {
      a.currentTime = spot.local
    } catch {
      /* ignore */
    }
  }
  set({ cur: next })
  armStallWatch() // the jump is not movement: look again from here
  pushPosition()
}

/**
 * A seek on a row whose clip is not the one loaded: it moves that row's saved spot and leaves the playing clip alone
 * (taking over the player would stop the report he is listening to).
 */
export const seekSaved = (mediaId: string, t: number): void => storePosition(mediaId, t > 1 ? t : null)

export const seekBy = (delta: number): void => seek(spotNow() + delta)

export function setSpeed(s: Speed, persist = true): void {
  if (persist) saveSpeed(s)
  getAudioState()
  set({ speed: s })
  audio()
  applySpeed()
  pushPosition()
}

/** Unloads the clip, clears the lock-screen controls and gives the audio route back. */
export function stop(): void {
  const a = el
  wanted = false
  endedBySleep = false
  calls.forget()
  startGen++
  if (a && state.item) {
    savePosition()
    pauseElement(a)
  }
  disarmStallWatch()
  resetDecodeRetry()
  nudges = 0
  nudgePausePending = false
  finished = false
  queue = []
  pendingSeek = null
  fixing = false
  fixResume = false
  pieces.reset()
  // State first: the element's own events for the removed source (pause, emptied) must find nothing loaded.
  set({ item: null, src: '', playing: false, cur: 0, duration: 0, failed: false, refused: false, buffering: false })
  if (a) {
    a.removeAttribute('src')
    reloadElement(a)
  }
  releaseSession()
}

/** Sign-out: stop at once and forget what was listened to. */
export const resetForSignOut = (): void => (stop(), calls.forget(true), clearSavedPositions())

// ---- rows ----------------------------------------------------------------------------------------------------------------
/**
 * A mounted row registers its current `useMediaSrc` result. A load error on the player then reaches that row's `onError`
 * (the #110 rehydrate), and a source that changes (the Mac sent the file back) reloads the player at the same spot. A row that
 * mounts onto a clip that already failed hears the error at once, so coming back to the thread starts the rehydrate.
 */
export function registerRow(key: string, get: () => RowHandle): () => void {
  rows.set(key, get)
  if (state.item?.key === key && state.failed) {
    if (state.refused) set({ refused: false }) // the row's own line takes over
    get().onError()
  }
  return () => {
    if (rows.get(key) === get) rows.delete(key)
  }
}

export function rowSrcChanged(key: string, src: string): void {
  const it = state.item
  const a = el
  if (!it || !a || it.key !== key || (state.src === src && !state.failed)) return
  const was = state.failed
  const at = pendingSeek ?? (Number.isFinite(a.currentTime) ? a.currentTime : 0)
  loadSource(a, src, at, { cur: at })
  if (was || (wanted && !watchOverdue())) startPlayback() // a start that slept is ended by the overdue tick, not begun again
}

/**
 * True while the owner wants sound: from a tap (or the system starting the element) until a pause, stop, refusal, error, end or
 * give-up, so a start still being tried counts and a pause counts at once. Whatever else makes sound (a video, read aloud) asks
 * this, not `state.playing`, so it cannot start over a start that is about to be heard.
 */
const active = (): boolean => wanted

/** What the rest of the app calls (and a test hook). */
export const audioPlayer = {
  open,
  /** Inside a tap whose clip comes later: Safari then lets the element play without another tap. Silent, and takes no audio route. */
  unlock: (): void => (lock.listen(), void (state.item || reloadElement(audio()))),
  resume,
  pause,
  pauseRequestCount,
  toggle,
  seek,
  seekSaved,
  seekBy,
  setSpeed,
  stop,
  active,
  resetForSignOut,
  reclaimSession,
  registerRow,
  rowSrcChanged,
  appendParts,
  endParts,
  partSrcChanged,
  currentPartId,
  place: () => pieces.place(state.cur, state.duration),
  ensure: ensureAudio,
  element: audioElement,
  state: getAudioState,
}

/** Test only: back to an empty player with no element. */
export function __resetAudioForTests(): void {
  stop()
  if (el) {
    el.remove()
    el = null
  }
  __resetPositionsForTests()
  rows.clear()
  speedLoaded = false
  lock.route = 'none'
  lock.held = false
  fixResume = false
  wanted = false
  endedBySleep = false
  calls.forget(true)
  markRoute(null)
  state = { ...state, speed: 1, rev: 0 }
}
