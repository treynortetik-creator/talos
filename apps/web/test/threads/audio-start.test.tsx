import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AudioPlayer } from '../../src/features/threads/Attachments.tsx'
import {
  __resetAudioForTests,
  AUDIO_ELEMENT_ID,
  audioPlayer,
  getAudioState,
  STALL_MS,
} from '../../src/features/threads/audioPlayer.ts'
import { resetSpeak } from '../../src/features/threads/speak.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'

function Row({ a, id = 'm_1' }: { a: AttachmentRefT; id?: string }) {
  const client = { ...createFakeClient(), fetchMedia: () => {} } as unknown as TalosClient
  return (
    <ClientProvider client={client}>
      <AudioPlayer att={a} messageId={id} variant="voice_note" />
    </ClientProvider>
  )
}

describe('audio replay', () => {
  const att = (): AttachmentRefT => ({
    media_id: newId('md'),
    kind: 'voice_note',
    role: 'attachment',
    mime: 'audio/webm',
    name: 'v.webm',
    size: 3,
    sha256: 'a'.repeat(64),
    duration_ms: 120_000,
  })
  const item = (a: AttachmentRefT, key = newId('m')) => ({
    key,
    mediaId: a.media_id,
    title: a.name,
    durationMs: a.duration_ms ?? 0,
  })
  const src = (a: AttachmentRefT) => `/media/${a.media_id}?c=2`

  function browser() {
    const a = audioPlayer.element()
    const s = {
      silent: false,
      paused: true,
      moving: false,
      t: 0,
      rs: 4,
      loads: 0,
      playsWhileMoving: 0,
      seeking: false,
      /** play() promises that have neither settled nor been aborted. */
      pending: [] as Array<{ resolve: () => void; reject: (e: unknown) => void }>,
    }
    const abort = () => {
      for (const p of s.pending.splice(0)) p.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }
    const promise = () => new Promise<void>((resolve, reject) => s.pending.push({ resolve, reject }))
    const later = (fn: () => void) => void setTimeout(fn, 1) // always 1: in order, whether or not a timer is running
    const fire = (name: string) => later(() => void a.dispatchEvent(new Event(name)))
    Object.defineProperty(a, 'paused', { configurable: true, get: () => s.paused })
    Object.defineProperty(a, 'seeking', { configurable: true, get: () => s.seeking })
    Object.defineProperty(a, 'duration', { configurable: true, get: () => 120 })
    Object.defineProperty(a, 'readyState', { configurable: true, get: () => s.rs })
    Object.defineProperty(a, 'currentTime', {
      configurable: true,
      get: () => s.t,
      set: (v: number) => {
        s.t = v
        s.seeking = true
        later(() => {
          s.seeking = false
          a.dispatchEvent(new Event('seeked'))
        })
      },
    })
    a.play = () => {
      if (!s.paused) {
        if (s.moving) s.playsWhileMoving++
        return Promise.resolve() // already "playing": a browser fires nothing
      }
      if (s.silent) return promise() // a browser leaves it pending until a pause or a load aborts it
      s.paused = false
      fire('play')

      later(() => {
        if (s.paused) return
        s.moving = true
        for (const p of s.pending.splice(0)) p.resolve()
        a.dispatchEvent(new Event('playing'))
      })
      return promise()
    }
    a.pause = () => {
      if (s.paused) return // nothing to pause: no event, and (as in the spec) a swallowed play() is not aborted by it
      s.paused = true
      s.moving = false
      abort()
      fire('pause')
    }
    a.load = () => {
      s.loads++
      s.t = 0
      s.paused = true
      s.moving = false
      s.rs = 0
      abort()
      a.defaultPlaybackRate = 1 // a load starts the element over at 1x (WebKit)
      a.playbackRate = 1
      s.silent = false
      later(() => {
        s.rs = 4
        a.dispatchEvent(new Event('loadedmetadata'))
      })
    }
    /** Time passes: events arrive, and a moving element advances (and says so, as `timeupdate`). */
    const run = (ms: number) =>
      act(async () => {
        for (let left = ms; left > 0; left -= 100) {
          await vi.advanceTimersByTimeAsync(Math.min(100, left))
          if (s.moving && !s.paused) {
            s.t = Math.min(120, s.t + 0.1 * a.playbackRate)
            a.dispatchEvent(new Event('timeupdate'))
          }
        }
      })
    return { s, run }
  }
  async function playingAt49() {
    const b = browser()
    const a = att()
    audioPlayer.open(item(a, 'm_1'), src(a))
    await b.run(300)
    b.s.t = 49
    await b.run(STALL_MS + 600)
    return { b, a }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', async () => new Response(null, { status: 410 })) // the relay dropped the file
    localStorage.clear()
    __resetAudioForTests()
    resetSpeak()
  })
  afterEach(() => {
    cleanup()
    resetSpeak()
    __resetAudioForTests()
    vi.useRealTimers()
    vi.restoreAllMocks()
    setPlatform(webPlatform)
    localStorage.clear()
  })

  describe('Play after a normal pause where play() is silent (no event, a promise that never settles)', () => {
    it('recovers when only loading the source again cures it: same spot, same speed, one element, never two at once', async () => {
      const { b, a } = await playingAt49()
      audioPlayer.setSpeed(1.25)
      render(<Row a={a} id="m_1" />)
      await act(async () => audioPlayer.pause())
      await b.run(300)
      const loadsBefore = b.s.loads
      b.s.silent = true
      fireEvent.click(screen.getByRole('button', { name: 'Play v.webm' }))
      await b.run(8000)
      expect(b.s.loads).toBeGreaterThan(loadsBefore)
      expect(b.s.moving).toBe(true)
      expect(b.s.t).toBeGreaterThan(49)
      expect(b.s.t).toBeLessThan(49 + 20)
      expect(audioPlayer.element().playbackRate).toBe(1.25)
      expect(document.querySelectorAll(`audio#${AUDIO_ELEMENT_ID}`)).toHaveLength(1)
      expect(b.s.playsWhileMoving).toBe(0)
    })
  })
})

// An iPhone decode error (MediaError code 3) can hit a clip whose bytes are fine (the source decodes cleanly elsewhere): the player loads the same source once more at the spot it reached and carries on if the owner was listening. A second code 3 shows the usual failure line. It never loops. jsdom loads no media: play/pause/load are stubs and the error is staged by hand.
describe('audio decode retry', () => {
  const att = (): AttachmentRefT => ({
    media_id: newId('md'),
    kind: 'audio',
    role: 'attachment',
    mime: 'audio/mpeg',
    name: 'take.mp3',
    size: 3,
    sha256: 'a'.repeat(64),
  })
  const clip = (a: AttachmentRefT, key = newId('m')) => ({ key, mediaId: a.media_id, title: a.name, durationMs: 0 })
  const srcOf = (a: AttachmentRefT) => `/media/${a.media_id}?c=2`

  const going = new WeakSet<HTMLMediaElement>()
  let loads = 0
  beforeEach(() => {
    localStorage.clear()
    __resetAudioForTests()
    loads = 0
    vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
      return !going.has(this)
    })
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      going.add(this)
      this.dispatchEvent(new Event('play'))
      return Promise.resolve()
    })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      going.delete(this)
      this.dispatchEvent(new Event('pause'))
    })
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
      loads++
    })
  })
  afterEach(() => {
    vi.useRealTimers()
    __resetAudioForTests()
    vi.restoreAllMocks()
    setPlatform(webPlatform)
    localStorage.clear()
  })

  /** The element reports a 200 s clip, `at` seconds in; `fail(code)` raises the element's own error event with that MediaError code. */
  function fakeMedia(at: number) {
    const a = audioPlayer.element()
    const clock = { t: at, code: 0 }
    Object.defineProperty(a, 'duration', { configurable: true, get: () => 200 })
    Object.defineProperty(a, 'readyState', { configurable: true, get: () => 4 })
    Object.defineProperty(a, 'currentTime', {
      configurable: true,
      get: () => clock.t,
      set: (v: number) => {
        clock.t = v
      },
    })
    Object.defineProperty(a, 'error', { configurable: true, get: () => (clock.code ? { code: clock.code } : null) })
    return {
      a,
      meta: () => act(() => void a.dispatchEvent(new Event('loadedmetadata'))),
      fail: (code: number) => {
        clock.code = code
        act(() => void a.dispatchEvent(new Event('error')))
      },
      pos: () => clock.t,
    }
  }

  async function startPlaying(a: AttachmentRefT, at = 12) {
    const m = fakeMedia(0)
    await act(async () => audioPlayer.open(clip(a), srcOf(a), [], { play: true }))
    m.meta()
    m.a.currentTime = at // the clip has played up to here
    return m
  }

  describe('a decode error (MediaError code 3) on a playing clip', () => {
    it('a second code 3 shows the failure line and does not load again', async () => {
      vi.useFakeTimers()
      const a = att()
      const m = await startPlaying(a, 12)
      const first = loads
      m.fail(3)
      expect(getAudioState().failed).toBe(false)
      m.meta()
      await act(async () => void vi.advanceTimersByTimeAsync(50))
      const loadsAfterRetry = loads
      expect(loadsAfterRetry).toBe(first + 1)
      m.fail(3)
      expect(getAudioState().failed).toBe(true)
      expect(getAudioState().playing).toBe(false)
      expect(loads).toBe(loadsAfterRetry)
    })
  })
})
