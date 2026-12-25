import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordAudioTrace } from '../../src/features/problems/audioTrace.ts'
import { AudioPlayer } from '../../src/features/threads/Attachments.tsx'
import {
  __resetAudioForTests,
  audioElement,
  audioPlayer,
  getAudioState,
} from '../../src/features/threads/audioPlayer.ts'
import { createCapacitorPlatform } from '../../src/lib/capacitorPlatform.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { type AudioSessionType, type MediaHandlers, setPlatform, webPlatform } from '../../src/lib/platform.ts'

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

function RowAudioInterruption({ a, id }: { a: AttachmentRefT; id: string }) {
  const client = { ...createFakeClient(), fetchMedia: () => {} } as unknown as TalosClient
  return (
    <ClientProvider client={client}>
      <AudioPlayer att={a} messageId={id} variant="voice_note" />
    </ClientProvider>
  )
}

// "A resume in the middle of a clip gets an unasked pause at the same spot" (the owner's iPhone). Theory: the player asked the
// native shell for the audio route and called play() at once; a clip that is already buffered sounds at once and the route call
// lands on top of it. So in the iPhone app a start now takes the route, waits for the native answer (or ROUTE_WAIT_MS), and only
// then calls play(). A browser has no native answer: it still calls play() inside the tap. The platform here is a recorder whose
// `audioSession.set` answers only when the test says so; the element is a small honest fake (paused flips inside play() and
// pause(), their events arrive a moment later). Real player, real row.
describe('audio route order', () => {
  // The cap is 250 ms. The tests use the literal so that a changed constant shows up as one failing test, not as every test moving.
  const CAP = 250
  // The player's SUSPENDED_MS is 10 s: a page that slept longer than that has no tap behind what it does next.
  const SUSPENDED_MS = 10_000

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

  /** 'manual': the native call answers when the test says (an iPhone). 'auto': it answers at once. 'web': it returns nothing. */
  type Kind = 'manual' | 'auto' | 'web'
  function phone(log: string[], kind: Kind) {
    let handlers: MediaHandlers = {}
    const pending: Array<{ type: AudioSessionType; resolve: () => void; reject: (e: unknown) => void }> = []
    setPlatform({
      ...webPlatform,
      audioSession: {
        set: (type: AudioSessionType) => {
          log.push(`route:${type}`)
          if (kind === 'web') return undefined
          if (kind === 'auto') return Promise.resolve()
          return new Promise<void>((resolve, reject) => pending.push({ type, resolve, reject }))
        },
      },
      mediaSession: {
        set: (_m, h) => {
          handlers = h
        },
        clear: () => {},
        controls: () => true,
      },
    })
    const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)))
    return {
      handlers: () => handlers,
      /** Route calls the native side has not answered yet. */
      open: () => pending.length,
      answer: async (i = 0) => {
        pending.splice(i, 1)[0]?.resolve()
        await flush()
      },
      answerAll: async () => {
        for (const p of pending.splice(0)) p.resolve()
        await flush()
      },
      fail: async (i = 0) => {
        pending.splice(i, 1)[0]?.reject(new Error('native said no'))
        await flush()
      },
    }
  }

  /** A browser's audio element: `silent` makes play() leave it paused, as WebKit sometimes does. */
  function element(log: string[]) {
    const a = audioElement()
    const s = { paused: true, moving: false, t: 0, plays: 0, silent: false }
    const later = (fn: () => void) => void setTimeout(fn, 1)
    const fire = (name: string) => later(() => void a.dispatchEvent(new Event(name)))
    Object.defineProperty(a, 'paused', { configurable: true, get: () => s.paused })
    Object.defineProperty(a, 'duration', { configurable: true, get: () => 120 })
    Object.defineProperty(a, 'readyState', { configurable: true, get: () => 4 })
    Object.defineProperty(a, 'currentTime', {
      configurable: true,
      get: () => s.t,
      set: (v: number) => {
        s.t = v
      },
    })
    a.play = () => {
      s.plays++
      log.push('play')
      if (!s.paused) return Promise.resolve()
      if (s.silent) return new Promise<void>(() => {})
      s.paused = false
      fire('play')
      later(() => {
        if (s.paused) return
        s.moving = true
        a.dispatchEvent(new Event('playing'))
      })
      return Promise.resolve()
    }
    a.pause = () => {
      log.push('el.pause')
      if (s.paused) return
      s.paused = true
      s.moving = false
      fire('pause')
    }
    a.load = () => {
      s.paused = true
      s.moving = false
    }
    const run = (ms: number) =>
      act(async () => {
        for (let left = ms; left > 0; left -= 100) {
          await vi.advanceTimersByTimeAsync(Math.min(100, left))
          if (s.moving && !s.paused) {
            s.t += 0.1
            a.dispatchEvent(new Event('timeupdate'))
          }
        }
      })
    return {
      a,
      s,
      run,
      /** The system paused it for real (a call): the flag and the event agree. */
      interrupt: () => {
        s.paused = true
        s.moving = false
        return act(() => void a.dispatchEvent(new Event('pause')))
      },
      /** The flag flipped and the event has not come (the watch has to notice). */
      silentInterrupt: () => {
        s.paused = true
        s.moving = false
      },
      /** The clip reaches its end: a browser pauses it, then says `ended`. */
      end: () =>
        act(() => {
          s.paused = true
          s.moving = false
          a.dispatchEvent(new Event('pause'))
          a.dispatchEvent(new Event('ended'))
        }),
    }
  }
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  const visibility = (v: 'visible' | 'hidden') => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(v)

  /** A clip that sounded, was paused at 49 s, and sits there: the next Play is "a resume in the middle of a clip". */
  async function pausedMidClip(kind: Kind) {
    const log: string[] = []
    const ph = phone(log, kind)
    const el = element(log)
    const a = att()
    const it = item(a, 'm_1')
    audioPlayer.open(it, src(a))
    await ph.answerAll()
    await el.run(300)
    el.s.t = 49
    await el.run(100)
    audioPlayer.pause()
    await ph.answerAll()
    await el.run(100)
    expect(el.s.paused).toBe(true)
    log.length = 0
    el.s.plays = 0
    return { log, ph, el, a, it }
  }
  const routeCalls = (log: string[], type: string) => log.filter((l) => l === `route:${type}`).length

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-22T10:00:00Z'))
    vi.mocked(recordAudioTrace).mockClear()
    localStorage.clear()
    __resetAudioForTests()
  })
  afterEach(() => {
    cleanup()
    __resetAudioForTests()
    // spies first: a setTimeout spy made under fake timers wraps the FAKE one, and restoring it after useRealTimers put the fake back
    vi.restoreAllMocks()
    vi.useRealTimers()
    setPlatform(webPlatform)
    localStorage.clear()
  })

  describe('the wait itself', () => {
    it('iPhone: Play after a pause asks for the route first, and play() comes only after the native answer', async () => {
      const { log, ph, el } = await pausedMidClip('manual')
      audioPlayer.resume()
      expect(routeCalls(log, 'playback')).toBe(1)
      expect(el.s.plays).toBe(0) // not in the tap
      await advance(CAP - 100) // time passes, no answer
      expect(el.s.plays).toBe(0)
      await ph.answer()
      expect(el.s.plays).toBe(1)
      expect(log).toEqual(['route:playback', 'play'])
      await el.run(300)
      expect(getAudioState().playing).toBe(true)
      expect(el.s.t).toBeGreaterThan(49)
    })

    it('iPhone: a rejected route call still lets play() through, once', async () => {
      const { ph, el } = await pausedMidClip('manual')
      audioPlayer.resume()
      await ph.fail()
      expect(el.s.plays).toBe(1)
      await advance(CAP * 4)
      expect(el.s.plays).toBe(1)
    })
  })

  describe('what cancels a start that is waiting: play() is then never called for it', () => {
    it('a pause tapped during the wait wins, and the native side is told paused', async () => {
      const { log, ph, el } = await pausedMidClip('manual')
      audioPlayer.resume()
      await advance(100)
      audioPlayer.pause()
      await ph.answerAll()
      await advance(CAP * 4)
      expect(el.s.plays).toBe(0)
      expect(getAudioState().playing).toBe(false)
      expect(audioPlayer.active()).toBe(false)
      expect(log).toEqual(['route:playback', 'el.pause', 'route:paused'])
    })

    it('sign-out during the wait', async () => {
      const { ph, el } = await pausedMidClip('manual')
      audioPlayer.resume()
      audioPlayer.resetForSignOut()
      await ph.answerAll()
      await advance(CAP * 4)
      expect(el.s.plays).toBe(0)
    })
  })

  describe('a wait that the page slept through does not play by itself (no new tap)', () => {
    /** The page is suspended for `ms` (a locked phone): the clock moves, no timer and no promise runs meanwhile. */
    const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms)

    it('the native answer comes after the page woke: no play(), the row says it could not start', async () => {
      const { log, ph, el } = await pausedMidClip('manual')
      render(<Row a={att()} id="m_other" />) // a row of its own is not needed for the line: the player says it
      audioPlayer.resume()
      sleep(SUSPENDED_MS + 1000)
      await ph.answer()
      expect(el.s.plays).toBe(0)
      expect(getAudioState()).toMatchObject({ playing: false, refused: true })
      expect(audioPlayer.active()).toBe(false)
      await advance(CAP * 4)
      expect(el.s.plays).toBe(0)
      expect(log.filter((l) => l.startsWith('route:'))).toEqual(['route:playback']) // nothing else was asked of the shell
    })
  })

  describe('every kind of start waits, and each ends by the native answer alone', () => {
    it('the lock-screen Play, page hidden: the native answer alone starts it, with no timer moving', async () => {
      const { ph, el } = await pausedMidClip('manual')
      visibility('hidden')
      ph.handlers().play?.()
      expect(el.s.plays).toBe(0)
      const before = Date.now()
      await ph.answer() // flushes microtasks only: the fake clock does not move
      expect(Date.now()).toBe(before)
      expect(el.s.plays).toBe(1)
    })

    it("the queue's next clip on 'ended': the route is taken, play() waits for the answer, once", async () => {
      const log: string[] = []
      const ph = phone(log, 'manual')
      const el = element(log)
      const first = att()
      const second = att()
      audioPlayer.open(item(first, 'm_1'), src(first), [item(second, 'm_2')])
      await ph.answerAll()
      await el.run(300)
      log.length = 0
      el.s.plays = 0
      await el.end()
      expect(getAudioState().item?.key).toBe('m_2')
      expect(routeCalls(log, 'playback')).toBe(1)
      expect(el.s.plays).toBe(0)
      await ph.answerAll()
      await advance(CAP * 4)
      expect(el.s.plays).toBe(1)
    })
  })
})

// Item 6b: a clip the system paused (a call, Siri, an alarm) starts again when the interruption is over, without reopening the
// app. The iPhone shell's TalosAudio plugin sends `interruption` events ({phase: 'began'}, then {phase: 'ended', shouldResume}).
// The page restarts the clip only when the pause was the system's, iOS says shouldResume, and the same clip is still loaded.
// Real player, real Capacitor adapter and real row; the plugin is a recorder whose listeners the test fires by hand, and the
// element is a small honest fake (paused flips inside play() and pause(), their events arrive a moment later).
describe('audio interruption resume', () => {
  const traces = (code: string) =>
    vi
      .mocked(recordAudioTrace)
      .mock.calls.map((c) => c[0] as { code: string; detail?: string })
      .filter((t) => t.code === code)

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

  /** The shell's TalosAudio plugin: answers setMode at once, keeps one listener per event, records the modes it was asked for. */
  function shell() {
    const modes: string[] = []
    const listeners = new Map<string, (d: unknown) => void>()
    const plugin = {
      setMode: async (o?: { mode?: string }) => void modes.push(String(o?.mode)),
      setNowPlaying: async () => {},
      updateNowPlaying: async () => {},
      clearNowPlaying: async () => {},
      addListener: async (e: string, cb: (d: unknown) => void) => {
        listeners.set(e, cb)
        return { remove: async () => {} }
      },
    }
    const scope = {
      Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosAudio: plugin } },
    }
    setPlatform(createCapacitorPlatform(scope))
    const send = (event: string, d: unknown) => act(() => void listeners.get(event)?.(d))
    return {
      modes,
      has: (e: string) => listeners.has(e),
      began: () => send('interruption', { phase: 'began' }),
      ended: (shouldResume: unknown) => send('interruption', { phase: 'ended', shouldResume }),
      raw: (d: unknown) => send('interruption', d),
      /** The lock screen's own Play (MPRemoteCommandCenter, through the plugin). */
      remote: (action: string) => send('remoteCommand', { action }),
    }
  }

  function element() {
    const a = audioElement()
    const s = { paused: true, moving: false, t: 0, plays: 0, reject: null as string | null }
    const later = (fn: () => void) => void setTimeout(fn, 1)
    const fire = (name: string) => later(() => void a.dispatchEvent(new Event(name)))
    Object.defineProperty(a, 'paused', { configurable: true, get: () => s.paused })
    Object.defineProperty(a, 'duration', { configurable: true, get: () => 120 })
    Object.defineProperty(a, 'readyState', { configurable: true, get: () => 4 })
    Object.defineProperty(a, 'currentTime', {
      configurable: true,
      get: () => s.t,
      set: (v: number) => {
        s.t = v
      },
    })
    a.play = () => {
      s.plays++
      if (s.reject) return Promise.reject(Object.assign(new Error('refused'), { name: s.reject }))
      if (!s.paused) return Promise.resolve()
      s.paused = false
      fire('play')
      later(() => {
        if (s.paused) return
        s.moving = true
        a.dispatchEvent(new Event('playing'))
      })
      return Promise.resolve()
    }
    a.pause = () => {
      if (s.paused) return
      s.paused = true
      s.moving = false
      fire('pause')
    }
    a.load = () => {
      s.paused = true
      s.moving = false
    }
    return {
      s,
      run: (ms: number) =>
        act(async () => {
          for (let left = ms; left > 0; left -= 100) {
            await vi.advanceTimersByTimeAsync(Math.min(100, left))
            if (s.moving && !s.paused) {
              s.t += 0.1
              a.dispatchEvent(new Event('timeupdate'))
            }
          }
        }),
      /** iOS paused it (a call): the flag and the event agree, and nobody on the page asked. */
      systemPause: () => {
        s.paused = true
        s.moving = false
        return act(() => void a.dispatchEvent(new Event('pause')))
      },
    }
  }

  /** A clip from its row, playing and moving at about 3 s. */
  async function playing() {
    const sh = shell()
    const el = element()
    const a = att()
    render(<RowAudioInterruption a={a} id="m_1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await el.run(3000)
    expect(getAudioState().playing).toBe(true)
    expect(el.s.plays).toBe(1)
    return { sh, el, a }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    __resetAudioForTests()
    vi.mocked(recordAudioTrace).mockClear()
  })
  afterEach(() => {
    cleanup()
    __resetAudioForTests()
    vi.useRealTimers()
    setPlatform(webPlatform)
    localStorage.clear()
  })

  describe('6b: the clip iOS paused starts again when the interruption ends', () => {
    it('began, the system pause, then ended with shouldResume: the same clip plays on from where it was', async () => {
      const { sh, el } = await playing()
      expect(sh.has('interruption')).toBe(true)
      await sh.began()
      await el.systemPause()
      const at = el.s.t
      expect(getAudioState().playing).toBe(false)
      await el.run(20_000) // the call
      await sh.ended(true)
      await el.run(500)
      expect(el.s.plays).toBe(2)
      expect(getAudioState().playing).toBe(true)
      expect(el.s.t).toBeGreaterThanOrEqual(at) // never back to the top
      expect(sh.modes.at(-1)).toBe('playback') // the route is asked for again
      expect(traces('resumed')).toEqual([]) // the success case is a log line, not a Problem
      expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy()
    })

    it('headphones out stops it for good, heard or not yet: no retry, no call end brings it back', async () => {
      for (const heard of [true, false])
        for (const lost of [{ phase: 'routeLost' }, { phase: 'began', reason: 'routeDisconnected' }]) {
          const sh = shell()
          const el = element()
          render(<RowAudioInterruption a={att()} id="m_1" />)
          fireEvent.click(screen.getByRole('button', { name: 'Play' }))
          await el.run(heard ? 3000 : 100)
          await el.systemPause()
          await sh.raw(lost)
          await sh.ended(true)
          await el.run(5000)
          expect(el.s.plays).toBe(1)
          expect(getAudioState()).toMatchObject({ playing: false, starting: false, refused: false })
          expect(traces('interrupted')).toEqual([])
          cleanup()
          __resetAudioForTests()
          localStorage.clear()
        }
    })

    it("the owner's pause (from the row) is never undone by the end of a call", async () => {
      const { sh, el } = await playing()
      fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
      await el.run(200)
      await sh.began()
      await sh.ended(true)
      await el.run(500)
      expect(el.s.plays).toBe(1)
      expect(getAudioState().playing).toBe(false)
      expect(traces('resumed')).toEqual([])
    })

    it('shouldResume false (or anything that is not true) never plays', async () => {
      for (const flag of [false, 'true', 1, undefined]) {
        const { sh, el } = await playing()
        await sh.began()
        await el.systemPause()
        await sh.ended(flag)
        await el.run(500)
        expect(el.s.plays).toBe(1)
        expect(getAudioState().playing).toBe(false)
        cleanup()
        __resetAudioForTests()
      }
      expect(traces('resumed')).toEqual([])
    })
  })

  describe("6b: the lock screen's Play after an interruption", () => {
    it('shouldResume false, then Play on the lock screen: it plays', async () => {
      const { sh, el } = await playing()
      await sh.began()
      await el.systemPause()
      await sh.ended(false)
      await el.run(500)
      expect(el.s.plays).toBe(1)
      await sh.remote('play')
      await el.run(500)
      expect(el.s.plays).toBe(2)
      expect(getAudioState().playing).toBe(true)
      expect(sh.modes.at(-1)).toBe('playback')
    })
  })
})
