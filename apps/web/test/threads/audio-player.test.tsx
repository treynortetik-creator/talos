// @vitest-environment jsdom
// D37: audio belongs to the app, not to the message row. These drive the real store and the real rows; jsdom
// loads no media, so the element's own events (loadedmetadata, timeupdate, ended, error) are fired by hand and play/pause
// are stubs that fire the events a browser would.
import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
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
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { type AudioSessionType, type MediaHandlers, setPlatform, webPlatform } from '../../src/lib/platform.ts'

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

function Row({ a, id, client }: { a: AttachmentRefT; id: string; client: TalosClient }) {
  return (
    <ClientProvider client={client}>
      <AudioPlayer att={a} messageId={id} variant="voice_note" />
    </ClientProvider>
  )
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

function Nav({ to }: { to: string }) {
  const nav = useNavigate()
  return (
    <button type="button" onClick={() => nav(to)}>
      go {to}
    </button>
  )
}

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
