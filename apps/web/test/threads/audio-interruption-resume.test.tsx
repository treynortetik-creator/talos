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
import { INTERRUPTION_PAIR_MS, INTERRUPTION_REPORT_MS } from '../../src/features/threads/audioInterruption.ts'
import {
  __resetAudioForTests,
  audioElement,
  audioPlayer,
  getAudioState,
} from '../../src/features/threads/audioPlayer.ts'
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
const src = (a: AttachmentRefT) => `/media/${a.media_id}?c=2`
const item = (a: AttachmentRefT, key: string) => ({ key, mediaId: a.media_id, title: a.name, durationMs: 120_000 })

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

  it('a call during a later piece of a clip in pieces: that piece plays on, in the same element', async () => {
    const sh = shell()
    const el = element()
    const parts = [att(), att()].map((p) => ({ mediaId: p.media_id, src: src(p), durationMs: 120_000 }))
    const [first, second] = parts as [(typeof parts)[0], (typeof parts)[0]]
    act(() =>
      audioPlayer.open({ key: 'm_p', mediaId: first.mediaId, title: 'Read aloud', parts, partsDone: true }, first.src),
    )
    await el.run(1000)
    el.s.paused = true // the first piece ran out
    el.s.moving = false
    el.s.t = 0
    act(() => void audioElement().dispatchEvent(new Event('ended')))
    await el.run(3000)
    expect(audioPlayer.currentPartId()).toBe(second.mediaId)
    expect(getAudioState().playing).toBe(true)
    const plays = el.s.plays
    await sh.began()
    await el.systemPause()
    await el.run(20_000)
    await sh.ended(true)
    await el.run(500)
    expect(el.s.plays).toBe(plays + 1)
    expect(getAudioState().playing).toBe(true)
    expect(audioPlayer.currentPartId()).toBe(second.mediaId)
    expect(getAudioState().cur).toBeGreaterThan(120) // over the whole clip: past the first piece
    expect(traces('resumed')).toEqual([])
  })

  it('the pause before the began event (WebKit can be first) counts as the system pause too', async () => {
    const { sh, el } = await playing()
    await el.systemPause()
    await el.run(200)
    await sh.began()
    await sh.ended(true)
    await el.run(500)
    expect(el.s.plays).toBe(2)
    expect(getAudioState().playing).toBe(true)
  })

  it('a normal call files nothing at all: session-interrupted, interrupted and resumed are console lines only', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await sh.ended(true)
    await el.run(INTERRUPTION_PAIR_MS + 500)
    await act(async () => void (await vi.advanceTimersByTimeAsync(INTERRUPTION_REPORT_MS * 2)))
    for (const code of ['session-interrupted', 'interrupted', 'resumed']) expect(traces(code)).toEqual([])
    const lines = info.mock.calls.map((c) => String(c[0]))
    for (const code of ['session-interrupted', 'interrupted', 'resumed'])
      expect(lines.filter((l) => l.startsWith(`ev=${code} `))).toHaveLength(1)
    info.mockRestore()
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

  it("the owner's pause during the call (the lock screen) wins over shouldResume", async () => {
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await sh.remote('pause')
    await sh.ended(true)
    await el.run(500)
    expect(el.s.plays).toBe(1)
    expect(getAudioState().playing).toBe(false)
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

  it('a different clip loaded since the pause is not started', async () => {
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    const b = att()
    audioPlayer.open(item(b, 'm_2'), src(b), [], { play: false }) // he picked another clip, not yet played
    await sh.ended(true)
    await el.run(500)
    expect(el.s.plays).toBe(1)
    expect(getAudioState().playing).toBe(false)
    expect(getAudioState().item?.key).toBe('m_2')
  })

  it('the clip stopped since the pause is not started', async () => {
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    audioPlayer.stop()
    await sh.ended(true)
    await el.run(500)
    expect(el.s.plays).toBe(1)
    expect(getAudioState().item).toBeNull()
  })

  it('a system pause with no interruption behind it (headphones out) is not undone by a later, unrelated one', async () => {
    const { sh, el } = await playing()
    await el.systemPause() // the route changed: iOS paused it, no interruption began
    await el.run(INTERRUPTION_PAIR_MS + 1000)
    await sh.began() // Siri, much later, while the clip sits paused
    await sh.ended(true)
    await el.run(500)
    expect(el.s.plays).toBe(1)
    expect(getAudioState().playing).toBe(false)
  })

  it('an ended with no began, or a began with no system pause, starts nothing twice', async () => {
    const { sh, el } = await playing()
    await sh.ended(true) // nothing began
    await el.run(300)
    await sh.began()
    await sh.ended(true) // WebKit never paused it: it plays on, no second play()
    await el.run(300)
    expect(el.s.plays).toBe(1)
    expect(getAudioState().playing).toBe(true)
  })

  it('unknown payloads are ignored, never read as a resume', async () => {
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await sh.raw({ phase: 'over', shouldResume: true })
    await sh.raw(null)
    await sh.raw('ended')
    await el.run(500)
    expect(el.s.plays).toBe(1)
    await sh.ended(true) // the real end still works after the junk
    await el.run(500)
    expect(el.s.plays).toBe(2)
  })

  it('one end of an interruption restarts once: a second ended does nothing', async () => {
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await sh.ended(true)
    await sh.ended(true)
    await el.run(500)
    expect(el.s.plays).toBe(2)
  })

  it('an ended without shouldResume is the end: a later ended with it restarts nothing', async () => {
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await sh.ended(false)
    await sh.ended(true) // a stray second end
    await el.run(500)
    expect(el.s.plays).toBe(1)
    expect(getAudioState().playing).toBe(false)
  })

  it('the element started again by itself before the end (WebKit can): no second play()', async () => {
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    el.s.paused = false // WebKit resumed it on its own
    el.s.moving = true
    await act(() => void audioElement().dispatchEvent(new Event('play')))
    await sh.ended(true)
    await el.run(500)
    expect(el.s.plays).toBe(1)
    expect(getAudioState().playing).toBe(true)
  })

  it('a play() refused on the restart is shown on the row and traced, not swallowed', async () => {
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    el.s.reject = 'NotAllowedError'
    await sh.ended(true)
    await el.run(500)
    expect(el.s.plays).toBe(2)
    expect(getAudioState().playing).toBe(false)
    expect(getAudioState().refused).toBe(true)
    expect(screen.getByTestId('audio-refused')).toBeTruthy()
    expect(traces('play-rejected').map((t) => t.detail)).toEqual(['NotAllowedError'])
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

  it('Play on the lock screen during the call, then ended with shouldResume: one start, not two', async () => {
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await sh.remote('play')
    await el.run(500)
    expect(el.s.plays).toBe(2)
    await sh.ended(true)
    await el.run(500)
    expect(el.s.plays).toBe(2)
    expect(getAudioState().playing).toBe(true)
  })
})

describe('an interruption is a Problem only when the clip never comes back', () => {
  const quiet = () => vi.spyOn(console, 'info').mockImplementation(() => {})
  const later = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

  it('began, resumed within the timeout: no Problem, one console.info', async () => {
    const info = quiet()
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await el.run(20_000)
    await sh.ended(true)
    await el.run(500)
    await later(INTERRUPTION_REPORT_MS + 1)
    expect(traces('session-interrupted')).toEqual([])
    expect(info.mock.calls.filter((c) => String(c[0]).startsWith('ev=session-interrupted '))).toHaveLength(1)
    info.mockRestore()
  })

  for (const how of ['pause', 'play', 'stop'] as const) {
    it(`began, the owner does ${how} within the timeout: no Problem`, async () => {
      const info = quiet()
      const { sh, el } = await playing()
      await sh.began()
      await el.systemPause()
      if (how === 'pause') audioPlayer.pause()
      if (how === 'play') audioPlayer.resume()
      if (how === 'stop') audioPlayer.stop()
      await el.run(500)
      await later(INTERRUPTION_REPORT_MS + 1)
      expect(traces('session-interrupted')).toEqual([])
      info.mockRestore()
    })
  }

  it('began, nothing for the timeout: exactly one session-interrupted Problem, same fields as before', async () => {
    const info = quiet()
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await later(INTERRUPTION_REPORT_MS - 1000)
    expect(traces('session-interrupted')).toEqual([])
    await later(2000)
    expect(traces('session-interrupted')).toEqual([
      expect.objectContaining({ code: 'session-interrupted', detail: 'native' }),
    ])
    await later(INTERRUPTION_REPORT_MS * 2)
    expect(traces('session-interrupted')).toHaveLength(1)
    info.mockRestore()
  })

  it('a 3-minute call that ends with shouldResume true: no Problem', async () => {
    const info = quiet()
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await later(180_000)
    await sh.ended(true)
    await el.run(500)
    await later(INTERRUPTION_REPORT_MS * 2)
    expect(traces('session-interrupted')).toEqual([])
    info.mockRestore()
  })

  it('an end with shouldResume false: no Problem', async () => {
    const info = quiet()
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await sh.ended(false)
    await later(INTERRUPTION_REPORT_MS * 2)
    expect(traces('session-interrupted')).toEqual([])
    info.mockRestore()
  })

  it('an end whose pause and began do not pair still cancels the report', async () => {
    const info = quiet()
    const { sh, el } = await playing()
    await sh.began() // WebKit never paused it
    await sh.ended(true)
    await el.systemPause() // later, unrelated
    await later(INTERRUPTION_REPORT_MS * 2)
    expect(traces('session-interrupted')).toEqual([])
    info.mockRestore()
  })

  it('the element starts again by itself (a play event, no resume()) before the timeout: no Problem', async () => {
    const info = quiet()
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    el.s.paused = false
    el.s.moving = true
    act(() => void audioElement().dispatchEvent(new Event('play')))
    act(() => void audioElement().dispatchEvent(new Event('playing')))
    await later(INTERRUPTION_REPORT_MS + 1)
    expect(traces('session-interrupted')).toEqual([])
    info.mockRestore()
  })

  it('a pause with no interruption (headphones out) is still a Problem, after the pairing window', async () => {
    const info = quiet()
    const { el } = await playing()
    await el.systemPause()
    expect(traces('interrupted')).toEqual([])
    await later(INTERRUPTION_PAIR_MS + 1)
    expect(traces('interrupted')).toHaveLength(1)
    info.mockRestore()
  })

  it('drops the held pause report when the owner presses Play', async () => {
    const { el } = await playing()
    await el.systemPause()
    audioPlayer.resume()
    await el.run(INTERRUPTION_PAIR_MS + 1)
    expect(traces('interrupted')).toHaveLength(0)
  })

  it('a began inside the window after the pause makes the pause part of the interruption: no Problem', async () => {
    const info = quiet()
    const { sh, el } = await playing()
    await el.systemPause()
    await later(INTERRUPTION_PAIR_MS - 500)
    await sh.began()
    await later(INTERRUPTION_PAIR_MS * 2)
    expect(traces('interrupted')).toEqual([])
    expect(traces('session-interrupted')).toEqual([]) // the end is awaited; the long timer is armed
    info.mockRestore()
  })

  it('the page slept through the call: the overdue timer waits one grace period, and files only if it still has not ended', async () => {
    const info = quiet()
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    await later(1000)
    vi.setSystemTime(Date.now() + 20 * 60_000) // the phone was asleep
    await later(INTERRUPTION_REPORT_MS - 1000) // due now, but the clock says 20 minutes more passed
    expect(traces('session-interrupted')).toEqual([])
    await later(59_000)
    expect(traces('session-interrupted')).toEqual([])
    await later(2000)
    expect(traces('session-interrupted')).toHaveLength(1)
    info.mockRestore()
  })

  it('the page slept, then the end arrives on wake: no Problem', async () => {
    const info = quiet()
    const { sh, el } = await playing()
    await sh.began()
    await el.systemPause()
    vi.setSystemTime(Date.now() + 20 * 60_000)
    await later(INTERRUPTION_REPORT_MS)
    await sh.ended(true)
    await el.run(500)
    await later(INTERRUPTION_REPORT_MS)
    expect(traces('session-interrupted')).toEqual([])
    info.mockRestore()
  })

  it('two begins in a row (WebKit and the shell): one console line and one Problem', async () => {
    const info = quiet()
    const { sh, el } = await playing()
    await sh.began()
    await sh.began()
    await el.systemPause()
    await later(INTERRUPTION_REPORT_MS + 1)
    expect(traces('session-interrupted')).toHaveLength(1)
    expect(info.mock.calls.filter((c) => String(c[0]).startsWith('ev=session-interrupted '))).toHaveLength(1)
    info.mockRestore()
  })
})
