import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AudioPlayer, VoiceOrderContext } from '../../src/features/threads/Attachments.tsx'
import { __resetAudioForTests, audioPlayer, getAudioState } from '../../src/features/threads/audioPlayer.ts'
import { createCapacitorPlatform } from '../../src/lib/capacitorPlatform.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'

function RowAudioInterruption({ a, id }: { a: AttachmentRefT; id: string }) {
  const client = { ...createFakeClient(), fetchMedia: () => {} } as unknown as TalosClient
  return (
    <ClientProvider client={client}>
      <VoiceOrderContext.Provider value={{ ids: ['earlier', id] }}>
        <AudioPlayer att={a} messageId={id} variant="voice_note" />
      </VoiceOrderContext.Provider>
    </ClientProvider>
  )
}

describe('audio after interruptions', () => {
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
  it('sign-out cancels playback waiting for the iPhone audio route', async () => {
    const route = Promise.withResolvers<void>()
    setPlatform({ ...webPlatform, audioSession: { set: () => route.promise } })
    const el = element()
    const a = att()
    audioPlayer.open(
      { key: 'm_1', mediaId: a.media_id, title: a.name, durationMs: 120000 },
      `/media/${a.media_id}`,
      [],
      { play: true },
    )
    expect(el.s.plays).toBe(0)
    audioPlayer.resetForSignOut()
    route.resolve()
    await el.run(1000)
    expect(el.s.plays).toBe(0)
  })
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
      raw: (d: unknown) => send('interruption', d),
      began: () => send('interruption', { phase: 'began' }),
      ended: (shouldResume: unknown) => send('interruption', { phase: 'ended', shouldResume }),
    }
  }

  function element() {
    const a = audioPlayer.element()
    const s = { paused: true, moving: false, t: 0, plays: 0 }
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
    fireEvent.click(screen.getByRole('button', { name: 'Play voice note 2' }))
    await el.run(3000)
    expect(getAudioState().playing).toBe(true)
    expect(el.s.plays).toBe(1)
    return { sh, el, a }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    __resetAudioForTests()
  })
  afterEach(() => {
    cleanup()
    __resetAudioForTests()
    vi.useRealTimers()
    setPlatform(webPlatform)
    localStorage.clear()
  })

  it.each([100, 3000])('headphones out after %i ms prevents retry and call-end resume', async (ms) => {
    for (const lost of [{ phase: 'routeLost' }, { phase: 'began', reason: 'routeDisconnected' }]) {
      const sh = shell()
      const el = element()
      render(<RowAudioInterruption a={att()} id="m_1" />)
      fireEvent.click(screen.getByRole('button', { name: 'Play voice note 2' }))
      await el.run(ms)
      await el.systemPause()
      await sh.raw(lost)
      await sh.ended(true)
      await el.run(5000)
      expect(el.s.plays).toBe(1)
      expect(getAudioState()).toMatchObject({ playing: false, starting: false, refused: false })
      cleanup()
      __resetAudioForTests()
      localStorage.clear()
    }
  })

  describe('the clip iOS paused starts again when the interruption ends', () => {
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
      expect(screen.getByRole('button', { name: 'Pause voice note 2' })).toBeTruthy()
      expect(screen.getByRole('slider', { name: 'Seek in voice note 2' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Playback speed 1x for voice note 2' })).toBeTruthy()
    })

    it("the owner's pause (from the row) is never undone by the end of a call", async () => {
      const { sh, el } = await playing()
      fireEvent.click(screen.getByRole('button', { name: 'Pause voice note 2' }))
      await el.run(200)
      await sh.began()
      await sh.ended(true)
      await el.run(500)
      expect(el.s.plays).toBe(1)
      expect(getAudioState().playing).toBe(false)
    })
  })
})
