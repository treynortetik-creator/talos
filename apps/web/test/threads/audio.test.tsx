import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { DriveScreen } from '../../src/features/drive/index.tsx'
import { AudioPlayer } from '../../src/features/threads/Attachments.tsx'
import { AudioOnLeave } from '../../src/features/threads/AudioOnLeave.tsx'
import {
  __resetAudioForTests,
  audioElement,
  audioPlayer,
  getAudioState,
  POSITIONS_KEY,
  savedPosition,
} from '../../src/features/threads/audioPlayer.ts'
import type { AudioItem } from '../../src/features/threads/audioTypes.ts'
import { createCapacitorPlatform } from '../../src/lib/capacitorPlatform.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import {
  type AudioInterruption,
  type AudioSessionType,
  getPlatform,
  type MediaHandlers,
  setPlatform,
  webPlatform,
} from '../../src/lib/platform.ts'
import { setup } from '../cards/helpers.tsx'

function Row({ a, id, client }: { a: AttachmentRefT; id: string; client: TalosClient }) {
  return (
    <ClientProvider client={client}>
      <AudioPlayer att={a} messageId={id} variant="voice_note" />
    </ClientProvider>
  )
}

function Nav({ to }: { to: string }) {
  const nav = useNavigate()
  return (
    <button type="button" onClick={() => nav(to)}>
      go {to}
    </button>
  )
}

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

  /** What the platform was told, in order. */
  function recordPlatform(controls = false) {
    const log: string[] = []
    let handlers: MediaHandlers = {}
    let title = ''
    setPlatform({
      ...webPlatform,
      audioSession: { set: (t: AudioSessionType) => void log.push(`audio:${t}`) },
      mediaSession: {
        set: (m, h) => {
          title = m.title
          handlers = h
          log.push(`media:set:${Object.keys(h).sort().join(',')}`)
        },
        clear: () => void log.push('media:clear'),
        controls: () => controls,
      },
    })
    return { log, handlers: () => handlers, title: () => title }
  }

  let playCalls = 0
  let pauseCalls = 0
  beforeEach(() => {
    localStorage.clear()
    __resetAudioForTests()
    playCalls = 0
    pauseCalls = 0
    // the relay no longer holds the file: the probe a load error makes answers 410, which is what makes the app ask the Mac
    vi.stubGlobal('fetch', async () => new Response(null, { status: 410 }))
    // `paused` is honest: false from play() to pause(). A stub that left it true would hide a system pause that came before its event.
    const going = new WeakSet<HTMLMediaElement>()
    vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
      return !going.has(this)
    })
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playCalls++
      going.add(this)
      this.dispatchEvent(new Event('play'))
      return Promise.resolve()
    })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      pauseCalls++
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
      error: () => act(() => void a.dispatchEvent(new Event('error'))),
      pos: () => clock.t,
    }
  }

  /** Lets the relay probe a load error makes finish. */
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve()
    })

  function stubClient() {
    const asked: string[] = []
    const client = { ...createFakeClient(), fetchMedia: (id: string) => void asked.push(id) } as unknown as TalosClient
    return { client, asked }
  }

  describe('the player outlives the row', () => {
    it('playing keeps going after the message row unmounts (leaving the thread)', () => {
      const a = att()
      const { client } = stubClient()
      const r = render(<Row a={a} id="m_1" client={client} />)
      fireEvent.click(screen.getByRole('button', { name: 'Play' }))
      expect(getAudioState()).toMatchObject({ playing: true, item: { key: 'm_1' } })
      const el = audioElement()
      r.unmount()
      expect(getAudioState().playing).toBe(true)
      expect(pauseCalls).toBe(0)
      expect(el.isConnected).toBe(true)
      expect(el.getAttribute('src')).toBe(src(a))
      // a new mount of the same row is a view of the same player
      render(<Row a={a} id="m_1" client={client} />)
      expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy()
    })
  })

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
      expect(playCalls).toBe(2)
      expect(rec.title()).toBe('v.webm')
      m.end()
      expect(getAudioState().item?.key).toBe('m_z')
      m.end()
      expect(getAudioState().item).toBeNull()
      expect(rec.log.at(-2)).toBe('media:clear')
      expect(rec.log.at(-1)).toBe('audio:auto')
    })
  })

  describe('lock screen and audio route', () => {
    it('play sets the media session and the playback route; stop clears both', () => {
      const rec = recordPlatform()
      const a = att()
      audioPlayer.open(item(a), src(a))
      expect(rec.log).toEqual(['audio:playback', 'media:set:pause,play,seekbackward,seekforward,seekto'])
      const m = media(120, 50)
      m.meta()
      rec.handlers().seekforward?.()
      expect(m.pos()).toBe(60)
      rec.handlers().seekbackward?.()
      expect(m.pos()).toBe(50)
      rec.handlers().pause?.()
      expect(getAudioState().playing).toBe(false)
      rec.handlers().play?.()
      expect(getAudioState().playing).toBe(true)
      audioPlayer.stop()
      expect(rec.log.slice(-2)).toEqual(['media:clear', 'audio:auto'])
      expect(getAudioState().item).toBeNull()
    })
  })

  describe('a load error', () => {
    it('reaches the mounted row (the rehydrate asks the Mac) and the new URL reloads the dock at the same spot', async () => {
      const a = att()
      const c = stubClient()
      const frames: Array<(f: { media_id: string }) => void> = []
      const client = {
        ...c.client,
        onFrame: (_t: string, l: (f: { media_id: string }) => void) => {
          frames.push(l)
          return () => void frames.splice(frames.indexOf(l), 1)
        },
      } as unknown as TalosClient
      render(<Row a={a} id="m_1" client={client} />)
      fireEvent.click(screen.getByRole('button', { name: 'Play' }))
      const m = media(120)
      m.meta()
      m.at(42)
      m.error()
      await settle()
      expect(c.asked).toEqual([a.media_id])
      expect(screen.getByTestId('media-fetching')).toBeTruthy()
      expect(getAudioState().failed).toBe(true)
      const before = audioElement().getAttribute('src')
      act(() => {
        for (const l of frames.slice()) l({ media_id: a.media_id })
      })
      expect(audioElement().getAttribute('src')).not.toBe(before)
      expect(audioElement().getAttribute('src')).toMatch(/\?c=2&r=1$/)
      expect(getAudioState().failed).toBe(false)
      expect(playCalls).toBe(2) // it was playing, so it plays again
      m.meta()
      expect(m.pos()).toBe(42)
    })
  })

  describe('leaving the screen', () => {
    // Two branches, decided by whether system controls (lock screen, Control Center, media keys) can reach the clip.
    const mountAt = (path: string, to: string) =>
      render(
        <MemoryRouter initialEntries={[path]}>
          <AudioOnLeave />
          <Nav to={to} />
        </MemoryRouter>,
      )

    it('WITH system controls, leaving the thread keeps the clip playing and the lock screen live; he stops it there', () => {
      for (const [from, to] of [
        ['/t/general', '/'],
        ['/t/general', '/t/other'],
        ['/threads', '/files'],
      ] as const) {
        __resetAudioForTests()
        const rec = recordPlatform(true)
        const a = att()
        audioPlayer.open(item(a), src(a))
        const r = mountAt(from, to)
        fireEvent.click(screen.getByRole('button', { name: `go ${to}` }))
        expect(getAudioState(), `${from} to ${to}`).toMatchObject({ playing: true, item: { key: expect.any(String) } })
        expect(rec.log).not.toContain('audio:auto')
        expect(rec.log).not.toContain('media:clear')
        // the lock screen's Pause (the handler the platform was given) stops it
        act(() => rec.handlers().pause?.())
        expect(getAudioState().playing).toBe(false)
        r.unmount()
      }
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
      expect(rec.log.slice(-2)).toEqual(['media:clear', 'audio:auto'])
      expect(audioElement().hasAttribute('src')).toBe(false)
    })
  })
})

// Listen in pieces on the iPhone app: between two pieces of one listen (and on a skip within it) nothing may say "stopped" or ask
// the shell for the route again. The mechanism (the owner's phone): a route call that lands on an element that is already playing
// makes iOS pause it, so a piece that starts with a route call and a late play() ends paused, on Resume. The platform here answers
// the route call slowly and, once it lands on a playing element, pauses the element the way the system does (a pause nobody
// asked for). The element is WebKit-like: one that played from a tap may play again later without one.
describe('audio pieces boundary', () => {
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
})

// Audit D37: the lock screen and Control Center inside the iPhone app. The shell's TalosAudio plugin is a recorder here, the
// dock and the Capacitor platform adapter are the real ones, and jsdom's missing media is driven by hand (as in
// audio-player.test.tsx). What this cannot show is what iOS draws: that is the phone check in the PR.
describe('now playing native', () => {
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
})

// Independent review of #74 (iOS WP-I4 TalosAudio). The native policy only gives the audio route back on `idle`, which the
// web adapter (#72) sends for `audioSession.set('auto')`. These tests drive the REAL /drive screen and record what reaches
// the platform's audioSession: once driving ends, the last call must release the session.
describe('review pr74', () => {
  afterEach(() => {
    cleanup()
    setPlatform(webPlatform)
  })

  function recordSessions() {
    const calls: AudioSessionType[] = []
    setPlatform({
      ...webPlatform,
      audioSession: { set: (t) => void calls.push(t) },
      wakeLock: { acquire: async () => () => {} },
    })
    return calls
  }

  function driving(until: string | null) {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      config: s.config && { ...s.config, voice_notes: { ...s.config.voice_notes, driving_until: until } },
    }))
    return client
  }

  const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString()

  describe('review #74: the audio session is released when driving ends', () => {
    it('REVIEW-FAIL: leaving /drive sends audioSession "auto" (TalosAudio idle) after the "playback" it sent on entry', async () => {
      const calls = recordSessions()
      const client = driving(inAnHour())
      const view = render(
        <MemoryRouter>
          <ClientProvider client={client}>
            <DriveScreen />
          </ClientProvider>
        </MemoryRouter>,
      )
      expect(calls).toContain('playback') // control: the screen did take the route
      await act(async () => view.unmount())
      expect(calls.at(-1)).toBe('auto')
    })
  })
})
