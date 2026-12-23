// @vitest-environment jsdom
// Audit D37: the lock screen and Control Center inside the iPhone app. The shell's TalosAudio plugin is a recorder here, the
// dock and the Capacitor platform adapter are the real ones, and jsdom's missing media is driven by hand (as in
// audio-player.test.tsx). What this cannot show is what iOS draws: that is the phone check in the PR.
import { newId } from '@talos-app/protocol'
import { act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetAudioForTests, audioElement, audioPlayer } from '../../src/features/threads/audioPlayer.ts'
import { createCapacitorPlatform } from '../../src/lib/capacitorPlatform.ts'
import { getPlatform, setPlatform, webPlatform } from '../../src/lib/platform.ts'

type Call = { method: string; options: Record<string, unknown> | undefined }

function shell() {
  const calls: Call[] = []
  const modes: string[] = []
  let command: ((d: unknown) => void) | null = null
  const plugin = {
    setMode: async (o?: { mode?: string }) => void modes.push(String(o?.mode)),
    setNowPlaying: async (o?: Record<string, unknown>) => void calls.push({ method: 'setNowPlaying', options: o }),
    updateNowPlaying: async (o?: Record<string, unknown>) =>
      void calls.push({ method: 'updateNowPlaying', options: o }),
    clearNowPlaying: async () => void calls.push({ method: 'clearNowPlaying', options: undefined }),
    addListener: async (e: string, cb: (d: unknown) => void) => {
      if (e === 'remoteCommand') command = cb // the interruption listener (item 6b) has its own test file
      return { remove: async () => {} }
    },
  }
  const scope = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosAudio: plugin } },
  }
  return {
    scope,
    calls,
    modes,
    last: (m: string) => [...calls].reverse().find((c) => c.method === m)?.options,
    count: (m: string) => calls.filter((c) => c.method === m).length,
    /** The system pressed a lock-screen control. */
    press: (d: unknown) => act(() => void command?.(d)),
    hasListener: () => command !== null,
  }
}

const att = () => ({
  key: newId('m'),
  mediaId: newId('md'),
  title: 'Weekly report',
  durationMs: 120_000,
})

function media(duration: number, at = 0) {
  const a = audioElement()
  const clock = { t: at }
  Object.defineProperty(a, 'duration', { configurable: true, get: () => duration })
  Object.defineProperty(a, 'readyState', { configurable: true, get: () => 4 })
  Object.defineProperty(a, 'currentTime', {
    configurable: true,
    get: () => clock.t,
    set: (v: number) => {
      clock.t = v
    },
  })
  return {
    a,
    meta: () => act(() => void a.dispatchEvent(new Event('loadedmetadata'))),
    at: (v: number) => {
      clock.t = v
      act(() => void a.dispatchEvent(new Event('timeupdate')))
    },
  }
}

beforeEach(() => {
  localStorage.clear()
  __resetAudioForTests()
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event('pause'))
  })
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  __resetAudioForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'mediaSession')
  setPlatform(webPlatform)
  localStorage.clear()
})

/** The route call is answered by the shell (a promise): play() follows it, a few microtasks later. */
const settled = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve()
  })

async function playClip() {
  const s = shell()
  setPlatform(createCapacitorPlatform(s.scope))
  const it = att()
  const m = media(120, 0)
  audioPlayer.open(it, `/media/${it.mediaId}?c=2`, [], { play: true })
  await settled()
  m.meta()
  return { s, m, it }
}

describe('D37: the dock writes the native Now Playing info', () => {
  it('playing a clip sets title, then duration, position and rate, and asks for the transport commands', async () => {
    const { s } = await playClip()
    expect(s.last('setNowPlaying')).toMatchObject({ title: 'Weekly report', artist: 'Talos' })
    expect(s.last('setNowPlaying')?.actions).toEqual(
      expect.arrayContaining(['play', 'pause', 'seekbackward', 'seekforward', 'seekto']),
    )
    expect(s.last('updateNowPlaying')).toEqual({ duration: 120, position: 0, rate: 1 })
  })

  it('stop() clears the native info, and a late tick or command cannot bring it back', async () => {
    const { s, m } = await playClip()
    audioPlayer.stop()
    expect(s.count('clearNowPlaying')).toBe(1)
    const updates = s.count('updateNowPlaying')
    const sets = s.count('setNowPlaying')
    m.at(50)
    audioPlayer.seek(10)
    audioPlayer.setSpeed(2)
    expect(s.count('updateNowPlaying')).toBe(updates)
    expect(s.count('setNowPlaying')).toBe(sets)
    // the system sends play after we cleared (its queue was a step behind): nothing resumes
    s.press({ action: 'play' })
    await settled()
    expect(audioPlayer.state().playing).toBe(false)
  })
})

describe('D37: lock-screen commands reach the dock', () => {
  it('pause, play, skip and scrub from the lock screen drive the dock', async () => {
    const { s, m } = await playClip()
    m.at(30)
    s.press({ action: 'pause' })
    expect(audioPlayer.state().playing).toBe(false)
    s.press({ action: 'play' })
    await settled()
    expect(audioPlayer.state().playing).toBe(true)
    s.press({ action: 'seekforward' })
    expect(audioPlayer.state().cur).toBe(40)
    s.press({ action: 'seekbackward' })
    expect(audioPlayer.state().cur).toBe(30)
    s.press({ action: 'seekto', position: 75 })
    expect(audioPlayer.state().cur).toBe(75)
  })
})

describe('D37: Drive and the dock share one lock screen', () => {
  it("Drive's handlers work, and its clear() leaves nothing of Drive on the lock screen", () => {
    const s = shell()
    const p = createCapacitorPlatform(s.scope)
    setPlatform(p)
    const queue = { play: vi.fn(), pause: vi.fn(), skip: vi.fn(), back: vi.fn() }
    p.mediaSession.set(
      { title: 'Talos is talking', artist: 'Talos' },
      { play: queue.play, pause: queue.pause, nexttrack: queue.skip, seekbackward: () => queue.back() },
    )
    expect(s.last('setNowPlaying')?.actions).toEqual(['play', 'pause', 'nexttrack', 'seekbackward'])
    s.press({ action: 'nexttrack' })
    s.press({ action: 'pause' })
    expect(queue.skip).toHaveBeenCalledTimes(1)
    expect(queue.pause).toHaveBeenCalledTimes(1)
    p.mediaSession.clear()
    expect(s.count('clearNowPlaying')).toBe(1)
    s.press({ action: 'play' })
    expect(queue.play).not.toHaveBeenCalled()
  })
})

describe('D37: a paused clip keeps its place on the lock screen', () => {
  it('Play after a pause: the shell is asked first, and play() waits for its answer', async () => {
    const s = shell()
    let answer: (v?: undefined) => void = () => {}
    let held = false
    s.scope.Capacitor.Plugins.TalosAudio.setMode = (o?: { mode?: string }) => {
      s.modes.push(String(o?.mode))
      return held
        ? new Promise<undefined>((r) => {
            answer = r
          })
        : Promise.resolve(undefined)
    }
    setPlatform(createCapacitorPlatform(s.scope))
    const it = att()
    const m = media(120, 0)
    audioPlayer.open(it, `/media/${it.mediaId}?c=2`, [], { play: true })
    await settled()
    m.at(49)
    audioPlayer.pause()
    const plays = vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length
    held = true
    s.press({ action: 'play' }) // the lock screen
    expect(s.modes.at(-1)).toBe('playback')
    await settled()
    expect(vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length).toBe(plays) // not yet
    answer()
    await settled()
    expect(vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length).toBe(plays + 1)
    expect(audioPlayer.state().playing).toBe(true)
  })
})
