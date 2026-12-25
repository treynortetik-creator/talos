import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordAudioTrace } from '../../src/features/problems/audioTrace.ts'
import { AudioPlayer } from '../../src/features/threads/Attachments.tsx'
import { INTERRUPTION_PAIR_MS } from '../../src/features/threads/audioInterruption.ts'
import {
  __resetAudioForTests,
  AUDIO_ELEMENT_ID,
  audioElement,
  audioPlayer,
  getAudioState,
  STALL_MS,
} from '../../src/features/threads/audioPlayer.ts'
import { resetSpeak } from '../../src/features/threads/speak.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'

vi.mock('../../src/features/problems/audioTrace.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/problems/audioTrace.ts')>()),
  recordAudioTrace: vi.fn(),
}))

function Row({ a, id = 'm_1' }: { a: AttachmentRefT; id?: string }) {
  const client = { ...createFakeClient(), fetchMedia: () => {} } as unknown as TalosClient
  return (
    <ClientProvider client={client}>
      <AudioPlayer att={a} messageId={id} variant="voice_note" />
    </ClientProvider>
  )
}

// "Play does nothing after a pause" (the owner's iPhone): a pause event the element did not mean, a play() that fires no
// event, a 'play' that never reaches 'playing'. The element here is a small honest fake (paused flips inside play() and
// pause(); their events arrive later and in order, like a browser; play() on an element that is not paused fires nothing),
// installed on the player's real <audio>. The rule under test: a Play tap ends, in bounded time, in sound moving at the
// same spot or in a plain line the row shows, and never in silence.
describe('audio replay', () => {
  const traced = () => vi.mocked(recordAudioTrace).mock.calls.map((c) => c[0].code)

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

  type Mode = 'ok' | 'silent' | 'no-playing'
  /** What cures a bad mode: a pause and play (`pause`), only loading the source again (`load`), nothing (`never`). */
  type Heal = 'pause' | 'load' | 'never'

  /**
   * A browser's audio element, as far as the player can tell. `paused` is the element's flag, `moving` is whether the position
   * advances (a "wedged" element is paused:false and not moving). Modes: 'ok'; 'silent' (play() leaves paused true, fires
   * nothing, its promise never settles); 'no-playing' ('play' fires, 'playing' never does, the position stays put).
   */
  function browser(mode: Mode = 'ok', heal: Heal = 'never') {
    const a = audioElement()
    const s = {
      mode,
      heal,
      paused: true,
      moving: false,
      t: 0,
      rs: 4,
      plays: 0,
      pauses: 0,
      loads: 0,
      playsWhileMoving: 0,
      seeking: false,
      /** `loadedmetadata` waits until the test lets it through (a slow load). */
      holdMeta: false,
      /** The playbackRate play() saw, each time. */
      rates: [] as number[],
      /** play() promises that have neither settled nor been aborted. */
      pending: [] as Array<{ resolve: () => void; reject: (e: unknown) => void }>,
      /** Replaces play()'s result once (a rejection, a throw). */
      playOnce: null as null | (() => Promise<void>),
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
      s.plays++
      s.rates.push(a.playbackRate)
      const once = s.playOnce
      s.playOnce = null
      if (once) return once()
      if (!s.paused) {
        if (s.moving) s.playsWhileMoving++
        return Promise.resolve() // already "playing": a browser fires nothing
      }
      if (s.mode === 'silent') return promise() // a browser leaves it pending until a pause or a load aborts it
      s.paused = false
      fire('play')
      if (s.mode === 'ok')
        later(() => {
          if (s.paused) return
          s.moving = true
          for (const p of s.pending.splice(0)) p.resolve()
          a.dispatchEvent(new Event('playing'))
        })
      return promise()
    }
    a.pause = () => {
      s.pauses++
      if (s.paused) return // nothing to pause: no event, and (as in the spec) a swallowed play() is not aborted by it
      s.paused = true
      s.moving = false
      abort()
      if (s.mode === 'no-playing' && s.heal === 'pause') s.mode = 'ok'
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
      if (s.heal === 'load') s.mode = 'ok'
      later(() => {
        if (s.holdMeta) return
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
            if (s.t >= 120) {
              // the end of the clip: a browser pauses it (paused flips, 'pause'), then says 'ended'
              s.paused = true
              s.moving = false
              fire('pause')
              fire('ended')
            }
          }
        }
      })
    return {
      a,
      s,
      run,
      /** WebKit's media session is interrupted: not paused, not moving. */
      wedge: () => {
        s.moving = false
      },
      /** A play() the browser swallowed comes alive by itself, late: the element plays, with a 'play' and a 'playing'. */
      revive: () =>
        act(async () => {
          if (!s.pending.length || !s.paused) return
          s.paused = false
          s.moving = true
          for (const p of s.pending.splice(0)) p.resolve()
          a.dispatchEvent(new Event('play'))
          a.dispatchEvent(new Event('playing'))
        }),
      /** A 'pause' event the element did not mean (`paused` is still false). */
      stale: () => act(() => void a.dispatchEvent(new Event('pause'))),
      /** The system paused it for real (a call): the flag and the event agree. */
      interrupt: () => {
        s.paused = true
        s.moving = false
        return act(() => void a.dispatchEvent(new Event('pause')))
      },
      end: () => act(() => void a.dispatchEvent(new Event('ended'))),
    }
  }
  const tap = (name: 'Play' | 'Pause') => fireEvent.click(screen.getByRole('button', { name }))
  const label = () => (screen.queryByRole('button', { name: 'Pause' }) ? 'Pause' : 'Play')

  /** Plays a fresh clip with the browser in `mode`, and parks at 49 s with the first stall check behind it. */
  async function playingAt49(mode: Mode = 'ok', heal: Heal = 'never') {
    const b = browser(mode, heal)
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
    vi.mocked(recordAudioTrace).mockClear()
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

  describe('A. a pause event the element did not mean (paused is still false, t=49, readyState 4)', () => {
    it('Play (resume, the lock screen) right after a stale pause on a wedged element gets the clip moving at 49 s', async () => {
      const { b } = await playingAt49()
      b.wedge()
      await b.stale()
      audioPlayer.resume()
      await b.run(STALL_MS * 8)
      expect(b.s.moving).toBe(true)
      expect(b.s.t).toBeGreaterThan(49)
      expect(b.s.t).toBeLessThan(49 + 20)
      expect(getAudioState().playing).toBe(true)
    })
  })

  describe('B. Play after a normal pause where play() is silent (no event, a promise that never settles)', () => {
    it('stops within a bounded time with the row saying so and a trace; the next tap gets its own tries', async () => {
      const { b, a } = await playingAt49()
      render(<Row a={a} id="m_1" />)
      await act(async () => audioPlayer.pause())
      await b.run(300)
      b.s.mode = 'silent'
      tap('Play')
      await b.run(STALL_MS * 8)
      expect(getAudioState()).toMatchObject({ playing: false, refused: true })
      expect(screen.getByTestId('audio-refused').textContent).toContain("Couldn't start playing")
      expect(traced()).toContain('give-up')
      expect(b.s.t).toBeGreaterThanOrEqual(49)
      b.s.mode = 'ok'
      tap('Play')
      await b.run(STALL_MS * 3)
      expect(b.s.moving).toBe(true)
      expect(screen.queryByTestId('audio-refused')).toBeNull()
    })

    it('recovers when only loading the source again cures it: same spot, same speed, one element, never two at once', async () => {
      const { b, a } = await playingAt49('ok', 'load')
      audioPlayer.setSpeed(1.25)
      render(<Row a={a} id="m_1" />)
      await act(async () => audioPlayer.pause())
      await b.run(300)
      const loadsBefore = b.s.loads
      b.s.mode = 'silent'
      tap('Play')
      const labels: string[] = [label()]
      for (let i = 0; i < 80; i++) {
        await b.run(100)
        if (label() !== labels.at(-1)) labels.push(label())
      }
      expect(b.s.loads).toBeGreaterThan(loadsBefore)
      expect(b.s.moving).toBe(true)
      expect(b.s.t).toBeGreaterThan(49)
      expect(b.s.t).toBeLessThan(49 + 20)
      expect(audioElement().playbackRate).toBe(1.25)
      expect(document.querySelectorAll(`audio#${AUDIO_ELEMENT_ID}`)).toHaveLength(1)
      expect(b.s.playsWhileMoving).toBe(0)
      expect(labels.length, `the button flip-flopped: ${labels.join(' > ')}`).toBeLessThanOrEqual(2)
      expect(labels.at(-1)).toBe('Pause')
    })
  })

  describe('E. a real interruption (a call)', () => {
    it('a pause event with paused true stops the store, is traced, restarts nothing, and Play then works', async () => {
      const { b } = await playingAt49()
      await b.interrupt()
      expect(getAudioState().playing).toBe(false)
      await b.run(INTERRUPTION_PAIR_MS) // a pause is held this long, in case a call begins
      expect(traced()).toContain('interrupted')
      const [plays, loads] = [b.s.plays, b.s.loads]
      await b.run(STALL_MS * 10)
      expect([b.s.plays, b.s.loads]).toEqual([plays, loads]) // nothing plays after a call by itself
      expect(b.s.paused).toBe(true)
      expect(getAudioState()).toMatchObject({ playing: false, refused: false })
      audioPlayer.resume()
      await b.run(STALL_MS * 3)
      expect(b.s.moving).toBe(true)
      expect(b.s.t).toBeGreaterThanOrEqual(49)
      expect(getAudioState().playing).toBe(true)
    })
  })

  const reject = (name: string) => () => Promise.reject(Object.assign(new Error(name), { name }))

  describe('B3. a system pause whose event has not arrived yet is not played over', () => {
    it('the watch tick between the pause and its event does not play again (no auto-play after a call)', async () => {
      const { b } = await playingAt49()
      audioPlayer.seek(30) // arms the watch from here
      b.s.paused = true // the system paused the element ...
      b.s.moving = false
      const plays = b.s.plays
      await b.run(STALL_MS + 50) // ... and the page's tick comes first
      expect(b.s.plays).toBe(plays)
      expect(getAudioState().playing).toBe(false)
      await b.run(INTERRUPTION_PAIR_MS)
      expect(traced()).toContain('interrupted')
      await b.run(STALL_MS * 4) // the event itself comes late, or never
      await act(async () => void b.a.dispatchEvent(new Event('pause')))
      await b.run(STALL_MS * 4)
      expect(b.s.plays).toBe(plays)
      expect(b.s.moving).toBe(false)
      expect(getAudioState().refused).toBe(false)
    })
  })

  // ---- recheck: a suspended page, the Files sheet, a source change --------------------------------------------------------------
  const HOURS_3 = 3 * 3600_000
  describe('B4. a start still pending when the page was suspended is not played by itself afterwards', () => {
    /** A Play whose play() does nothing, then the page sleeps, then the element works again: no tap since. */
    async function suspendedStart(gap: number, between = 500) {
      const { b } = await playingAt49()
      await act(async () => audioPlayer.pause())
      await b.run(300)
      b.s.mode = 'silent'
      audioPlayer.resume()
      await b.run(between)
      vi.setSystemTime(Date.now() + gap)
      b.s.mode = 'ok'
      return b
    }
    const endsInTheLine = (b: ReturnType<typeof browser>) => {
      expect(b.s.moving).toBe(false)
      expect(b.s.paused).toBe(true)
      expect(getAudioState()).toMatchObject({ playing: false, refused: true })
      expect(audioPlayer.active()).toBe(false)
    }

    it('C1: three hours asleep, no tap: no sound, and the line', async () => {
      const b = await suspendedStart(HOURS_3)
      await b.run(STALL_MS * 8)
      endsInTheLine(b)
    })
  })
})

// An iPhone decode error (MediaError code 3) can hit a clip whose bytes are fine (the source decodes cleanly elsewhere): the
// player loads the same source once more at the spot it reached and carries on if the owner was listening. A second code 3
// shows the usual failure line. It never loops. jsdom loads no media: play/pause/load are stubs and the error is staged by hand.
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

  let plays = 0
  const going = new WeakSet<HTMLMediaElement>()
  let loads = 0
  let loadedSrcs: string[] = []
  beforeEach(() => {
    localStorage.clear()
    __resetAudioForTests()
    plays = 0
    loads = 0
    loadedSrcs = []
    vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
      return !going.has(this)
    })
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      plays++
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
      loadedSrcs.push(this.getAttribute('src') ?? '')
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
    const a = audioElement()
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
    it('loads the same source once more at the spot it reached, and plays on', async () => {
      vi.useFakeTimers()
      const a = att()
      const m = await startPlaying(a, 12)
      const loadsBefore = loads
      const playsBefore = plays
      m.fail(3)
      expect(loads).toBe(loadsBefore + 1) // one more load
      expect(loadedSrcs.at(-1)).toBe(srcOf(a)) // of the same source, never another one
      expect(getAudioState().failed).toBe(false)
      m.meta() // the browser has the metadata again: the jump back to where it stopped
      expect(m.pos()).toBe(12)
      await act(async () => void vi.advanceTimersByTimeAsync(50))
      expect(plays).toBeGreaterThan(playsBefore) // the owner was listening: it resumes
      expect(getAudioState().playing).toBe(true)
    })

    it('a second code 3 shows the failure line and does not load again', async () => {
      vi.useFakeTimers()
      const a = att()
      const m = await startPlaying(a, 12)
      m.fail(3)
      m.meta()
      await act(async () => void vi.advanceTimersByTimeAsync(50))
      const loadsAfterRetry = loads
      m.fail(3)
      expect(getAudioState().failed).toBe(true)
      expect(getAudioState().playing).toBe(false)
      expect(loads).toBe(loadsAfterRetry)
    })
  })
})
