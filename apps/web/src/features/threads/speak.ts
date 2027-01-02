// Read aloud (the play button on an agent message). One tap asks the Mac to read that message with its own voice command and
// plays the audio in the shared message player (audioPlayer.ts), the same one the voice notes use. This module owns the part
// the player does not: the asking (a first request, then follow-ups while the Mac makes
// the audio), the plain-words failures and the "only the first N characters" note. It lives outside React, so a tap survives
// leaving the thread. If he has left by the time the audio is ready, it plays only where system controls (lock screen, Control
// Center, media keys) can stop it; otherwise it waits for the next Listen. Nothing here plays out loud without a tap that asked for it.
import {
  type AttachmentRefT,
  SPEAK_AHEAD_FEATURE,
  SPEAK_FEATURE,
  SPEAK_FIRST_POLL_MS,
  SPEAK_FIRST_POLL_WINDOW_MS,
  SPEAK_PARTIAL_POLL_MS,
  SPEAK_POLL_MS,
  type SpeakMark,
} from '@talos-app/protocol'
import { useSyncExternalStore } from 'react'
import { type TalosClient, TalosClientError } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import type { SocketClient } from '../../lib/socketClient.ts'
import { type AudioPart, audioPlayer, mediaControlsAvailable, screenOf, subscribeAudio } from './audioPlayer.ts'
import { mediaUrl, onMediaFetchFailed } from './media.ts'
import { dropPrepared, forgetPrepared, type Prepared, prepare, preparedFor, stopPreparing } from './speakAhead.ts'

export type SpeakView = {
  /** 'loading' from the tap until the audio is ready; 'failed' keeps `message` on screen until the next tap. */
  status: 'idle' | 'loading' | 'failed'
  message?: string
  /** Shown while this message's audio exists: the cap cut the message ("Reading the first 4,000 of 9,300 characters."). */
  note?: string
  /** Why the audio is not playing although it is ready (something else had the speaker). Cleared by the next tap. */
  hint?: string
  /** The Mac has no voice: the row offers Settings > Voice instead of Try again, which could not help. */
  noVoice?: true
}

export const speakKey = (messageId: string) => `speak:${messageId}`

/** How long past the Mac's own give-up time the app keeps asking before it says the Mac is taking too long. */
const SLACK_MS = 20_000
/** When the Mac does not say how long it may take (an older answer shape). */
const DEFAULT_WAIT_S = 150
/** A file the relay no longer holds is asked back from the Mac; this long without an answer is a failure. */
export const REHYDRATE_MS = 20_000
const IDLE: SpeakView = { status: 'idle' }
/** The words when the audio is made but nothing was started, because the owner moved on to something that needs the speaker. */
export const READY_HINT = 'The audio is ready. Tap Listen to hear it.'
/** The lock screen title. Fixed on purpose: message text (code, tokens, untrusted content) never goes there. */
export const NOW_PLAYING_TITLE = 'Message from Talos'

/** The app's own words for `no_tts`: an older Mac's name a file and a variable, which nobody can act on from a phone. */
export const NO_VOICE_TEXT = 'Your Mac has no voice yet.'

const views = new Map<string, SpeakView>()
const listeners = new Set<() => void>()
/** A running tap: bumping `gen` (cancel, reset, a newer tap) ends its loop at the next await. */
const runs = new Map<string, number>()
let epoch = 0
/** Which line of the message in the player is read when (readMark.ts). */
let marks: { id: string; lists: SpeakMark[][] | undefined } | null = null
export const speakMarks = (id: string): SpeakMark[][] | undefined => (marks?.id === id ? marks.lists : undefined)

function setView(id: string, v: SpeakView): void {
  if (v.status === 'idle' && !v.note && !v.hint) views.delete(id)
  else views.set(id, v)
  for (const l of [...listeners]) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}
export const speakView = (id: string): SpeakView => views.get(id) ?? IDLE
export function useSpeak(id: string): SpeakView {
  return useSyncExternalStore(subscribe, () => speakView(id))
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** The words for a failed ask. Known codes get their own sentence; anything else shows what the app was told. */
export function speakErrorText(e: unknown): string {
  if (e instanceof TalosClientError) {
    if (e.code === 'mac_offline')
      return macWords("Your Mac is offline or didn't answer, so the audio couldn't be made. Try again when it's back.")
    if (e.code === 'rate_limited') return 'Too many requests just now. Wait a few seconds and tap again.'
    if (e.code === 'device_not_pinned') return 'Waiting for your Mac to confirm this device. Try again in a moment.'
    return e.message || "Couldn't ask your Mac to read this."
  }
  return "Couldn't ask your Mac to read this."
}

function countNote(chars?: number, total?: number, truncated?: boolean): string | undefined {
  if (!truncated || chars === undefined || total === undefined) return undefined
  return `Reading the first ${chars.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} characters. The rest is left out.`
}

/** What can be known before asking: this app version, the Mac being offline, a Mac whose Talos predates read aloud. */
function refusal(client: TalosClient): string | null {
  if (!client.speak) return "This version of the app can't read messages aloud."
  const p = client.store.getState().presence
  if (!p.bridge_online) return macWords("Your Mac is offline, so it can't make the audio. Try again when it's back.")
  if (p.features && p.features.length > 0 && !p.features.includes(SPEAK_FEATURE))
    return "Your Mac's Talos is too old to read messages aloud. Update it, then try again."
  return null
}

export function cancelSpeak(id: string): void {
  if (!runs.delete(id)) return
  const v = speakView(id)
  setView(id, v.note ? { status: 'idle', note: v.note } : IDLE)
}

/** The row went away or came back (he may have set a voice up meanwhile): it offers Listen again. Other failures stay as they are. */
export function forgetNoVoice(id: string): void {
  if (speakView(id).noVoice) setView(id, IDLE)
}

/**
 * True when the speaker belongs to someone else by the time the audio is ready: Drive
 * asked the player to step aside since the tap, another clip is playing right now, or he has left the screen he tapped on and the
 * device has no system controls to stop it from (with them it plays on, as a clip does when he leaves the thread). The tap is not a licence to talk over any of that, minutes later and from
 * another screen.
 */
function speakerTaken(pausesAtTap: number, key: string, screenAtTap: string): boolean {
  if (audioPlayer.pauseRequestCount() !== pausesAtTap) return true
  // With system controls he can stop it from anywhere; without them a clip on a screen he left could not be stopped.
  if (currentScreen() !== screenAtTap && !mediaControlsAvailable()) return true
  const s = audioPlayer.state()
  return Boolean(s.item && s.item.key !== key && audioPlayer.active()) // a start still being tried counts as playing
}

/** The screen on show (a thread and its sub-pages count as one). No window (a unit test of the store) reads as one fixed screen. */
const currentScreen = (): string => (typeof location === 'undefined' ? '' : screenOf(location.pathname))

/** Sign-out: stop every ask in flight and forget every note. */
export function resetSpeak(): void {
  epoch++
  runs.clear()
  views.clear()
  marks = null
  spoiled.clear()
  forgetPrepared()
  for (const off of registered.values()) off()
  registered.clear()
  for (const l of [...listeners]) l()
}

/** Messages whose audio is bad or gone: the next tap has the Mac make it again. Playing takes the name off. */
const spoiled = new Set<string>()
function spoil(key: string): void {
  const id = key.slice('speak:'.length)
  spoiled.add(id)
  dropPrepared(id)
}

/** The Mac sent the file again and it still does not play: the file is bad, unless it was the connection that failed. */
const MEDIA_ERR_NETWORK = 2
const isBad = (client: TalosClient): boolean =>
  client.store.getState().connection === 'online' && audioPlayer.element().error?.code !== MEDIA_ERR_NETWORK
/** The Mac says that it has the file no more (any other refusal is about the connection or the relay). */
const isGone = (code: string): boolean => code === 'bad_frame' || code === 'media_removed'

// A player item for this message that fails to load gets one ask to the Mac for the file (the relay keeps media about a week).
const registered = new Map<string, () => void>()
let watching = false
function watchPlayer() {
  if (watching) return
  watching = true
  // A row handle for a message that is no longer loaded is dropped, so handles never pile up.
  subscribeAudio(() => {
    const st = audioPlayer.state()
    const cur = st.item?.key
    // Playing now: a "ready" hint for this message is out of date.
    if (st.playing && cur?.startsWith('speak:')) {
      const id = cur.slice('speak:'.length)
      spoiled.delete(id)
      const v = views.get(id)
      if (v?.hint)
        setView(id, {
          status: v.status,
          ...(v.message ? { message: v.message } : {}),
          ...(v.noVoice ? { noVoice: v.noVoice } : {}),
          ...(v.note ? { note: v.note } : {}),
        })
    }
    for (const [key, off] of registered)
      if (key !== cur) {
        off()
        registered.delete(key)
      }
  })
}

function keepFileReachable(client: TalosClient, key: string, mediaId: string, onFailed: (msg: string) => void): void {
  watchPlayer()
  registered.get(key)?.()
  let src = `${mediaUrl(mediaId)}?c=2`
  let asked = false
  /** The Mac sent the file back: an error after that is real. Before it, a repeat of the first error (a Play tap on the failed clip) is not. */
  let back = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const offReady = client.onFrame('media.ready', (f) => {
    if (f.media_id !== mediaId || !asked) return
    clearTimeout(timer)
    back = true
    src = `${mediaUrl(mediaId)}?c=2&r=1`
    audioPlayer.rowSrcChanged(key, src)
  })
  const offGone = onMediaFetchFailed(client, mediaId, (_removed, code) => void (asked && isGone(code) && spoil(key)))
  // Once the owner has been told it failed, a file that turns up later must not start playing by itself.
  const gaveUp = () => {
    offReady()
    onFailed("The audio couldn't be loaded. Tap to make it again.")
  }
  const unregister = audioPlayer.registerRow(key, () => ({
    src,
    onError: () => {
      if (asked) {
        if (!back) return // the wait for the Mac goes on
        if (isBad(client)) spoil(key)
        clearTimeout(timer)
        gaveUp()
        return
      }
      asked = true
      if (audioPlayer.state().src.startsWith('blob:')) dropPrepared(key.slice('speak:'.length)) // the copy held here is no good
      if ('fetchMedia' in client) (client as SocketClient).fetchMedia(mediaId)
      timer = setTimeout(gaveUp, REHYDRATE_MS)
    },
  }))
  registered.set(key, () => {
    clearTimeout(timer)
    offReady()
    offGone()
    unregister()
  })
}

/** A failed load of one piece asks the Mac for THAT piece's file once; it comes back under a new URL at the same spot. */
function keepPiecesReachable(client: TalosClient, key: string, onFailed: (msg: string) => void): void {
  watchPlayer()
  registered.get(key)?.()
  let asking: string | null = null
  let offGone: () => void = () => {}
  const back = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const offReady = client.onFrame('media.ready', (f) => {
    if (f.media_id !== asking) return
    clearTimeout(timer)
    back.add(asking)
    asking = null
    audioPlayer.partSrcChanged(key, f.media_id, `${mediaUrl(f.media_id)}?c=2&r=1`)
  })
  const gaveUp = () => {
    offReady()
    onFailed("The audio couldn't be loaded. Tap to make it again.")
  }
  const unregister = audioPlayer.registerRow(key, () => ({
    src: audioPlayer.state().src,
    onError: () => {
      const id = audioPlayer.currentPartId()
      if (!id || asking === id) return // the wait for the Mac goes on
      if (back.has(id)) {
        if (isBad(client)) spoil(key)
        clearTimeout(timer)
        gaveUp()
        return
      }
      asking = id
      offGone()
      offGone = onMediaFetchFailed(client, id, (_removed, code) => void (isGone(code) && spoil(key)))
      if ('fetchMedia' in client) (client as SocketClient).fetchMedia(id)
      clearTimeout(timer)
      timer = setTimeout(gaveUp, REHYDRATE_MS)
    },
  }))
  registered.set(key, () => {
    clearTimeout(timer)
    offReady()
    offGone()
    unregister()
  })
}

const toParts = (refs: AttachmentRefT[]): AudioPart[] =>
  refs.map((r) => ({
    mediaId: r.media_id,
    src: `${mediaUrl(r.media_id)}?c=2`,
    ...(r.duration_ms ? { durationMs: r.duration_ms } : {}),
  }))

/** Another message is being prepared (its Listen was tapped and nothing of it is there yet). */
const otherLoading = (id: string): boolean =>
  [...runs.keys()].some((other) => other !== id && speakView(other).status === 'loading')

/** How long to wait before asking again: soon while pieces come in, or before the first sound of a tap; else the usual. */
function nextAskMs(state: string, heard: boolean, tapAt: number): number {
  if (state === 'partial') return SPEAK_PARTIAL_POLL_MS
  if (!heard && Date.now() - tapAt < SPEAK_FIRST_POLL_WINDOW_MS) return SPEAK_FIRST_POLL_MS
  return SPEAK_POLL_MS
}

/** The Mac says that it uses no paid voice for an ask without a tap, and that it can make a message again. */
const macMakesAhead = (client: TalosClient): boolean =>
  client.store.getState().presence.features?.includes(SPEAK_AHEAD_FEATURE) === true

/** A message has been on screen a moment: the audio is fetched now so that a tap plays at once (speakAhead.ts). Quiet; nothing shows. */
export function prepareSpeak(client: TalosClient, m: { id: string; thread_id: string }): void {
  if (macMakesAhead(client) && refusal(client) === null && !runs.has(m.id)) void prepare(client, m)
}

/** The audio was fetched before the tap: it is opened in the tap itself, with no ask to the Mac (speakAhead.ts). */
function playPrepared(client: TalosClient, m: { id: string }, p: Prepared, key: string): void {
  const note = countNote(p.note.chars, p.note.total, p.note.truncated)
  setView(m.id, { status: 'idle', ...(note ? { note } : {}) })
  marks = { id: m.id, lists: p.marks }
  audioPlayer.open(
    { key, mediaId: p.ref.media_id, title: NOW_PLAYING_TITLE, mime: p.ref.mime, size: p.ref.size },
    p.url,
    [],
    { play: true },
  )
  // after open: a player that still says "failed" would call this row's onError at once
  keepFileReachable(client, key, p.ref.media_id, (msg) => setView(m.id, { status: 'failed', message: msg }))
}

/**
 * The tap. Asks the Mac, follows its answers until 'ready' or 'failed', then hands the audio to the player. A long message
 * comes in pieces ('partial'): the first plays at once and the rest are added to the same player item as they come. A second tap while
 * asking is `cancelSpeak`'s business, not this function's. No message text is sent anywhere or kept here (not even for the lock-screen title): the Mac reads its own copy.
 */
export function startSpeak(client: TalosClient, m: { id: string; thread_id: string }): void {
  // a tap while preparing is cancelSpeak's; a tap after the pieces' clip was put away starts over (the Mac has what it made)
  if (runs.has(m.id) && speakView(m.id).status === 'loading') return
  const pausesAtTap = audioPlayer.pauseRequestCount()
  const screenAtTap = currentScreen()
  const why = refusal(client)
  // what is on this device plays without the Mac
  const ready = preparedFor(m.id, why !== null)
  if (why && !ready) {
    setView(m.id, { status: 'failed', message: why })
    return
  }
  const speak = client.speak
  if (!speak) return
  const mine = ++epoch
  runs.set(m.id, mine)
  audioPlayer.unlock() // now, inside the tap: the clip may come many seconds later
  stopPreparing(m.id)
  if (ready && !speakerTaken(pausesAtTap, speakKey(m.id), screenAtTap)) {
    runs.delete(m.id)
    playPrepared(client, m, ready, speakKey(m.id)) // play() runs inside this tap
    return
  }
  if (why) {
    runs.delete(m.id)
    setView(m.id, { ...speakView(m.id), hint: READY_HINT }) // something else is playing, and the Mac can't be asked
    return
  }
  const live = () => runs.get(m.id) === mine
  const prior = speakView(m.id).note
  setView(m.id, { status: 'loading', ...(prior ? { note: prior } : {}) })
  const key = speakKey(m.id)
  const tapAt = Date.now()
  const remake = spoiled.has(m.id) && macMakesAhead(client)
  registered.get(key)?.() // a file that failed is not waited for any more
  registered.delete(key)
  void (async () => {
    let fresh = true
    let deadline = 0
    /** The pieces' clip is in the player (pieces are added to it from now on). */
    let opened = false
    /** Asks that failed in a row after the first piece played: the clip goes on, the asking tries again. */
    let misses = 0
    for (;;) {
      let a: Awaited<ReturnType<typeof speak.request>>
      try {
        a = await speak.request({
          messageId: m.id,
          threadId: m.thread_id,
          fresh,
          ...(remake && fresh ? { again: true } : {}),
        })
      } catch (e) {
        if (!live()) return
        // with pieces playing, a lost ask (offline for a moment, the rate limit) is asked again; before that it is the failure
        if (opened && misses < 5 && Date.now() < deadline) {
          misses++
          await sleep(2000 * misses)
          if (!live()) return
          continue
        }
        runs.delete(m.id)
        if (opened) audioPlayer.endParts(key)
        setView(m.id, { status: 'failed', message: speakErrorText(e) })
        return
      }
      if (!live()) return
      misses = 0
      if (fresh) spoiled.delete(m.id)
      fresh = false
      if (a.state === 'failed') {
        runs.delete(m.id)
        const noVoice = a.reason === 'no_tts'
        const words = { message: noVoice ? NO_VOICE_TEXT : a.message, ...(noVoice ? { noVoice } : {}) }
        if (opened) {
          audioPlayer.endParts(key) // what was made plays to its end; the rest is not coming
          setView(m.id, {
            status: 'failed',
            ...words,
            message: `${words.message} Only the start of the message was read.`,
          })
        } else setView(m.id, { status: 'failed', ...words })
        return
      }
      const pieces = a.state === 'partial' ? a.parts : a.state === 'ready' ? a.parts : undefined
      if (pieces && pieces.length > 0 && a.state !== 'working') {
        const done = a.state === 'ready'
        if (done) runs.delete(m.id)
        if (opened) {
          if (audioPlayer.state().item?.key !== key) {
            runs.delete(m.id) // he put it away (another clip, a stop): nothing more to add; the Mac finishes and keeps it
            return
          }
          marks = { id: m.id, lists: a.marks }
          audioPlayer.appendParts(key, toParts(pieces), done)
        } else {
          const note = countNote(a.chars, a.totalChars, a.truncated)
          const base: SpeakView = { status: 'idle', ...(note ? { note } : {}) }
          if (speakerTaken(pausesAtTap, key, screenAtTap)) {
            runs.delete(m.id)
            setView(m.id, { ...base, hint: READY_HINT }) // the Mac goes on and keeps it: the next Listen starts at once
            return
          }
          opened = true
          const first = pieces[0] as AttachmentRefT
          setView(m.id, base)
          marks = { id: m.id, lists: a.marks }
          audioPlayer.open(
            {
              key,
              mediaId: first.media_id,
              title: NOW_PLAYING_TITLE,
              mime: first.mime,
              size: first.size,
              parts: toParts(pieces),
              partsDone: done,
            },
            `${mediaUrl(first.media_id)}?c=2`,
            [],
            { play: true },
          )
          keepPiecesReachable(client, key, (msg) => setView(m.id, { status: 'failed', message: msg })) // after open, as above
        }
        if (done || a.state !== 'partial') return
        if (!deadline) deadline = Date.now() + (a.waitS ?? DEFAULT_WAIT_S) * 1000 + SLACK_MS
        if (Date.now() > deadline) {
          runs.delete(m.id)
          audioPlayer.endParts(key)
          setView(m.id, { status: 'failed', message: 'Your Mac is taking too long to make the rest of the audio.' })
          return
        }
        await sleep(nextAskMs(a.state, true, tapAt))
        // The Mac takes a message nobody asks about as stopped and makes the wanted one first. So a paused clip is not asked
        // about while another message is prepared; when that comes to nothing, the asking goes on where it was.
        while (live() && audioPlayer.state().item?.key === key && !audioPlayer.active() && otherLoading(m.id)) {
          await sleep(SPEAK_PARTIAL_POLL_MS)
          deadline += SPEAK_PARTIAL_POLL_MS
        }
        if (!live()) return
        if (audioPlayer.state().item?.key !== key) {
          runs.delete(m.id) // he put it away: not one more ask
          return
        }
        continue
      }
      if (a.state === 'ready') {
        runs.delete(m.id)
        const note = countNote(a.chars, a.totalChars, a.truncated)
        const base: SpeakView = { status: 'idle', ...(note ? { note } : {}) }
        if (speakerTaken(pausesAtTap, key, screenAtTap)) {
          // Nothing is loaded and nothing plays: the Mac keeps the audio, so the next Listen is instant.
          setView(m.id, { ...base, hint: READY_HINT })
          return
        }
        setView(m.id, base)
        marks = { id: m.id, lists: a.marks }
        audioPlayer.open(
          { key, mediaId: a.media.media_id, title: NOW_PLAYING_TITLE, mime: a.media.mime, size: a.media.size },
          `${mediaUrl(a.media.media_id)}?c=2`,
          [],
          { play: true },
        )
        keepFileReachable(client, key, a.media.media_id, (msg) => setView(m.id, { status: 'failed', message: msg })) // after open, as above
        return
      }
      if (!deadline) deadline = Date.now() + (a.waitS ?? DEFAULT_WAIT_S) * 1000 + SLACK_MS
      if (Date.now() > deadline) {
        runs.delete(m.id)
        setView(m.id, {
          status: 'failed',
          message: 'Your Mac is taking too long to make the audio. Tap to try again.',
        })
        return
      }
      await sleep(nextAskMs(a.state, false, tapAt))
      if (!live()) return
    }
  })()
}
