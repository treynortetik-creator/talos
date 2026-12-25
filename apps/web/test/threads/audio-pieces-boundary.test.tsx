// @vitest-environment jsdom
// Listen in pieces on the iPhone app: between two pieces of one listen (and on a skip within it) nothing may say "stopped" or ask
// the shell for the route again. The mechanism (the owner's phone): a route call that lands on an element that is already playing
// makes iOS pause it, so a piece that starts with a route call and a late play() ends paused, on Resume. The platform here answers
// the route call slowly and, once it lands on a playing element, pauses the element the way the system does (a pause nobody
// asked for). The element is WebKit-like: one that played from a tap may play again later without one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  __resetAudioForTests,
  audioElement,
  audioPlayer,
  getAudioState,
} from '../../src/features/threads/audioPlayer.ts'
import type { AudioItem } from '../../src/features/threads/audioTypes.ts'
import { type AudioInterruption, type AudioSessionType, setPlatform, webPlatform } from '../../src/lib/platform.ts'

const part = (n: number) => ({ mediaId: `md_${n}`, src: `https://example.com/media/md_${n}`, durationMs: 10_000 })
const item = (n: number, done: boolean): AudioItem => ({
  key: 'm_listen',
  mediaId: 'md_0',
  title: 'Listen',
  durationMs: 0,
  parts: Array.from({ length: n }, (_, i) => part(i)),
  partsDone: done,
})

let log: string[]
let gesture: boolean
/** WebKit: an element that has played from a tap may be played again without one. */
let unlocked: boolean
/** A route call lands this long after it was made; while `churn` is on and the element plays, iOS pauses it then. */
const ROUTE_LANDS_MS = 400
let churn: boolean
let a: HTMLAudioElement
let ended: boolean
let paused: boolean
let onCall: ((e: AudioInterruption) => void) | undefined

function install() {
  setPlatform({
    ...webPlatform,
    audioSession: {
      set: (type: AudioSessionType) => {
        log.push(`route:${type}`)
        return new Promise<void>((resolve) =>
          setTimeout(() => {
            if (churn && !paused) {
              // the system pauses what plays when a route call lands on it
              paused = true
              a.dispatchEvent(new Event('pause'))
            }
            resolve()
          }, ROUTE_LANDS_MS),
        )
      },
      onInterruption: (h) => {
        onCall = h
      },
    },
    mediaSession: {
      set: (m) => void log.push(`meta:${m.title}`),
      position: (p) => void log.push(`position:rate=${p.rate}`),
      clear: () => void log.push('clear'),
      controls: () => true,
    },
  })
  a = audioElement()
  paused = true
  ended = false
  Object.defineProperty(a, 'paused', { configurable: true, get: () => paused })
  Object.defineProperty(a, 'ended', { configurable: true, get: () => ended })
  Object.defineProperty(a, 'duration', { configurable: true, get: () => 10 })
  Object.defineProperty(a, 'readyState', { configurable: true, get: () => 4 })
  a.load = () => {
    ended = false
    paused = true
  }
  a.pause = () => {
    if (paused) return
    paused = true
    setTimeout(() => a.dispatchEvent(new Event('pause')), 1)
  }
  a.play = () => {
    log.push(`play:${a.src}`)
    if (!gesture && !unlocked)
      return Promise.reject(Object.assign(new Error('needs a tap'), { name: 'NotAllowedError' }))
    if (gesture) unlocked = true
    paused = false
    setTimeout(() => a.dispatchEvent(new Event('play')), 1)
    return Promise.resolve()
  }
}

const settle = (ms = 5) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
async function act(fn: () => Promise<void>) {
  await fn()
}

/** The end of the piece in the element, in WebKit's order: pause, then ended. */
function endPiece() {
  paused = true
  ended = true
  a.dispatchEvent(new Event('pause'))
  a.dispatchEvent(new Event('ended'))
}

const routeCalls = () => log.filter((l) => l.startsWith('route:') || l === 'clear')

async function start(parts: AudioItem) {
  __resetAudioForTests()
  log = []
  gesture = true
  unlocked = false
  churn = false
  install()
  audioPlayer.open(parts, part(0).src, [], { play: true, at: 0 })
  await settle(ROUTE_LANDS_MS + 50)
  gesture = false // from here on a play() has no tap behind it
  churn = true
  log.length = 0
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  __resetAudioForTests()
  setPlatform(webPlatform)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a listen in pieces, at a piece boundary', () => {
  it('goes on from piece to piece with no tap and no route call, though a route call would pause it', async () => {
    await start(item(3, true))
    expect(getAudioState().playing).toBe(true)
    endPiece()
    // in the very tick: the next piece loaded and play() called, the store never said stopped
    expect(log).toEqual([`play:${part(1).src}`])
    expect(getAudioState().playing).toBe(true)
    await settle(ROUTE_LANDS_MS + 200)
    expect(getAudioState().refused).toBe(false)
    expect(getAudioState().playing).toBe(true)
    expect(paused).toBe(false)
    expect(a.src).toBe(part(1).src)
    expect(routeCalls()).toEqual([])
    endPiece()
    await settle(ROUTE_LANDS_MS + 200)
    expect(a.src).toBe(part(2).src)
    expect(getAudioState().playing).toBe(true)
    expect(getAudioState().refused).toBe(false)
  })

  it('a pause in the moment a piece ends holds: the next one is loaded and waits for Play', async () => {
    await start(item(2, true))
    audioPlayer.pause()
    endPiece()
    await settle(2000)
    expect(log.filter((l) => l.startsWith('play:'))).toEqual([])
    expect([a.src, getAudioState().playing]).toEqual([part(1).src, false])
  })

  it('starts a later piece again when iOS pauses it before its first sound', async () => {
    await start(item(2, true))
    churn = false
    Object.defineProperty(a, 'currentTime', { configurable: true, writable: true, value: 5 })
    a.dispatchEvent(new Event('timeupdate')) // the first piece was heard
    a.currentTime = 0
    endPiece()
    await settle(2)
    paused = true
    a.dispatchEvent(new Event('pause'))
    expect(getAudioState()).toMatchObject({ playing: false, starting: true })
    await settle(ROUTE_LANDS_MS * 2 + 200)
    expect(log.filter((l) => l.startsWith('play:'))).toEqual([`play:${part(1).src}`, `play:${part(1).src}`])
    expect(getAudioState().playing).toBe(true)
  })
})
