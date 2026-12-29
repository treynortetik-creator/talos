import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import {
  __resetAudioForTests,
  audioElement,
  audioPlayer,
  getAudioState,
  POSITIONS_KEY,
  savedPosition,
} from '../../src/features/threads/audioPlayer.ts'
import { createCapacitorPlatform } from '../../src/lib/capacitorPlatform.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'

// D37: audio belongs to the app, not to the message row. These drive the real store and the real rows; jsdom
// loads no media, so the element's own events (loadedmetadata, timeupdate, ended, error) are fired by hand and play/pause
// are stubs that fire the events a browser would.
describe('audio player', () => {
  const att = (over: Partial<AttachmentRefT> = {}): AttachmentRefT => ({
    media_id: newId('md'),
    kind: 'voice_note',
    role: 'attachment',
    mime: 'audio/webm',
    name: 'v.webm',
    size: 3,
    sha256: 'a'.repeat(64),
    duration_ms: 120_000,
    ...over,
  })
  const item = (a: AttachmentRefT, key = newId('m')) => ({
    key,
    mediaId: a.media_id,
    title: a.name,
    durationMs: a.duration_ms ?? 0,
  })
  const src = (a: AttachmentRefT) => `/media/${a.media_id}?c=2`

  function recordPlatform() {
    let active = false
    setPlatform({
      ...webPlatform,
      mediaSession: {
        set: () => {
          active = true
        },
        clear: () => {
          active = false
        },
        controls: () => false,
      },
    })
    return () => active
  }
  beforeEach(() => {
    localStorage.clear()
    __resetAudioForTests()
    // the relay no longer holds the file: the probe a load error makes answers 410, which is what makes the app ask the Mac
    vi.stubGlobal('fetch', async () => new Response(null, { status: 410 }))
    // `paused` is honest: false from play() to pause(). A stub that left it true would hide a system pause that came before its event.
    const going = new WeakSet<HTMLMediaElement>()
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
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    __resetAudioForTests() // while play/pause/load are still stubs
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    setPlatform(webPlatform)
    localStorage.clear()
  })

  /** The element reports a clip of `duration` seconds, `at` seconds in. */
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
      end: () => act(() => void a.dispatchEvent(new Event('ended'))),
      pos: () => clock.t,
    }
  }

  describe('saved position', () => {
    it('a reload resumes from the saved spot once the metadata is in', () => {
      const a = att()
      localStorage.setItem(POSITIONS_KEY, JSON.stringify([[a.media_id, 30, Date.now()]]))
      // "reload": the module state is rebuilt from storage
      __resetAudioForTests()
      audioPlayer.open(item(a), src(a))
      const m = media(120)
      m.meta()
      expect(m.pos()).toBe(30)
      expect(getAudioState().cur).toBe(30)
    })
  })

  describe('the queue follows him out of the thread', () => {
    it('the next notes play after the row is gone, and the last one ends the dock', () => {
      const rec = recordPlatform()
      const [x, y, z] = [att(), att(), att()] as [AttachmentRefT, AttachmentRefT, AttachmentRefT]
      audioPlayer.open(item(x, 'm_x'), src(x), [item(y, 'm_y'), item(z, 'm_z')])
      const m = media(120)
      m.meta()
      // nothing is mounted: no row, no Timeline
      m.end()
      expect(getAudioState().item?.key).toBe('m_y')
      expect(audioElement().getAttribute('src')).toBe(src(y))
      expect(rec()).toBe(true)
      m.end()
      expect(getAudioState().item?.key).toBe('m_z')
      m.end()
      expect(getAudioState().item).toBeNull()
    })
  })

  describe('sign-out and unread', () => {
    it('clearLocalData stops playback, clears the session and drops the saved positions', async () => {
      const rec = recordPlatform()
      const a = att()
      audioPlayer.open(item(a), src(a))
      const m = media(120)
      m.meta()
      m.at(33)
      audioPlayer.pause()
      audioPlayer.resume()
      expect(localStorage.getItem(POSITIONS_KEY)).not.toBeNull()
      await clearLocalData({ clear: async () => {} } as never)
      expect(getAudioState().item).toBeNull()
      expect(getAudioState().playing).toBe(false)
      expect(localStorage.getItem(POSITIONS_KEY)).toBeNull()
      expect(savedPosition(a.media_id)).toBe(0)
      expect(rec()).toBe(false)
      expect(audioElement().hasAttribute('src')).toBe(false)
    })
  })
})

// Audit D37: the lock screen and Control Center inside the iPhone app. The shell's TalosAudio plugin is a recorder here, the
// dock and the Capacitor platform adapter are the real ones, and jsdom's missing media is driven by hand.
// What this cannot show is what iOS draws: that is the phone check in the PR.
describe('now playing native', () => {
  function shell() {
    let command: ((d: unknown) => void) | null = null
    const plugin = {
      setMode: async () => {},
      setNowPlaying: async () => {},
      updateNowPlaying: async () => {},
      clearNowPlaying: async () => {},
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
      /** The system pressed a lock-screen control. */
      press: (d: unknown) => act(() => void command?.(d)),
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
})
