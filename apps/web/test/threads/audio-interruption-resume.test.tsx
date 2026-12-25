// @vitest-environment jsdom
// Item 6b: a clip the system paused (a call, Siri, an alarm) starts again when the interruption is over, without reopening the
// app. The iPhone shell's TalosAudio plugin sends `interruption` events ({phase: 'began'}, then {phase: 'ended', shouldResume}).
// The page restarts the clip only when the pause was the system's, iOS says shouldResume, and the same clip is still loaded.
// Real player, real Capacitor adapter and real row; the plugin is a recorder whose listeners the test fires by hand, and the
// element is a small honest fake (paused flips inside play() and pause(), their events arrive a moment later).
import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordAudioTrace } from '../../src/features/problems/audioTrace.ts'
import { AudioPlayer } from '../../src/features/threads/Attachments.tsx'
import { __resetAudioForTests, audioElement, getAudioState } from '../../src/features/threads/audioPlayer.ts'
import { createCapacitorPlatform } from '../../src/lib/capacitorPlatform.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'

vi.mock('../../src/features/problems/audioTrace.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/problems/audioTrace.ts')>()),
  recordAudioTrace: vi.fn(),
}))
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

function Row({ a, id }: { a: AttachmentRefT; id: string }) {
  const client = { ...createFakeClient(), fetchMedia: () => {} } as unknown as TalosClient
  return (
    <ClientProvider client={client}>
      <AudioPlayer att={a} messageId={id} variant="voice_note" />
    </ClientProvider>
  )
}

/** A clip from its row, playing and moving at about 3 s. */
async function playing() {
  const sh = shell()
  const el = element()
  const a = att()
  render(<Row a={a} id="m_1" />)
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
        render(<Row a={att()} id="m_1" />)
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
