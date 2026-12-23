// WP-V3: the voice-reply FIFO behind /drive (docs/V2-FEATURES.md V4.1): one audio element, saved speed, holds.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createVoiceQueue, LOAD_TIMEOUT_MS } from '../../src/features/drive/queue.ts'

class FakeAudio extends EventTarget {
  src = ''
  currentTime = 0
  duration = Number.NaN
  paused = true
  playbackRate = 1
  defaultPlaybackRate = 1
  rejectNext = false
  failNext = false
  failAlways = false
  /** play() never settles for a src containing "hang" (a download that never answers). */
  load() {}
  removeAttribute(name: string) {
    if (name === 'src') this.src = ''
  }
  plays: string[] = []
  play(): Promise<void> {
    if (this.src.includes('hang')) {
      this.paused = false
      this.dispatchEvent(new Event('play'))
      return new Promise(() => {})
    }
    if ((this.failNext || (this.failAlways && this.src.includes('bad'))) && !this.src.startsWith('data:')) {
      this.failNext = false
      return Promise.reject(new DOMException('bad', 'NotSupportedError'))
    }
    if (this.rejectNext) {
      this.rejectNext = false
      return Promise.reject(new DOMException('blocked', 'NotAllowedError'))
    }
    this.paused = false
    this.plays.push(this.src)
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  }
  pause(): void {
    this.paused = true
    this.dispatchEvent(new Event('pause'))
  }
  end(): void {
    this.paused = true
    this.dispatchEvent(new Event('ended'))
  }
}

const item = (id: string) => ({ id, url: `/media/${id}`, durationMs: 3000 })
const mk = (speed = 1) => {
  const audio = new FakeAudio()
  const q = createVoiceQueue({ audio: audio as unknown as HTMLAudioElement, speed: () => speed })
  return { audio, q }
}
const tick = () => new Promise((r) => setTimeout(r, 0))
// The quiet retry of a failed clip waits RETRY_CLIP_MS (300) in the queue; a fake clock jumps past it (400) instead of sleeping.
const PAST_RETRY_MS = 400

describe('voice queue', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('plays replies first-in first-out, one at a time', async () => {
    const { audio, q } = mk()
    await q.unlock()
    q.enqueue(item('a'))
    q.enqueue(item('b'))
    await tick()
    expect(audio.src).toBe('/media/a')
    expect(q.store.getState().pending.map((i) => i.id)).toEqual(['b'])
    audio.end()
    await tick()
    expect(audio.src).toBe('/media/b')
    audio.end()
    await tick()
    expect(q.store.getState().current).toBeNull()
    expect(q.store.getState().playing).toBe(false)
  })

  it('waits for a tap when audio was never unlocked, then plays on toggle', async () => {
    const { audio, q } = mk()
    q.enqueue(item('a'))
    await tick()
    expect(audio.plays).toEqual([])
    expect(q.store.getState().current?.id).toBe('a')
    expect(q.store.getState().playing).toBe(false)
    q.toggle()
    await tick()
    expect(audio.src).toBe('/media/a')
    expect(q.store.getState().playing).toBe(true)
  })

  it('skip moves to the next reply; back rewinds ten seconds without going below zero', async () => {
    const { audio, q } = mk()
    await q.unlock()
    q.enqueue(item('a'))
    q.enqueue(item('b'))
    await tick()
    audio.currentTime = 4
    q.back(10)
    expect(audio.currentTime).toBe(0)
    q.skip()
    await tick()
    expect(audio.src).toBe('/media/b')
  })

  it('a refused play() keeps the reply and asks for a tap', async () => {
    const { audio, q } = mk()
    await q.unlock()
    audio.rejectNext = true
    q.enqueue(item('a'))
    await tick()
    const s = q.store.getState()
    expect(s.blocked).toBe(true)
    expect(s.current?.id).toBe('a')
    expect(s.playing).toBe(false)
    q.toggle()
    await tick()
    expect(q.store.getState().playing).toBe(true)
  })

  it('a clip that cannot play is skipped, reported once, and the next reply plays', async () => {
    const audio = new FakeAudio()
    const failed: string[] = []
    const q = createVoiceQueue({
      audio: audio as unknown as HTMLAudioElement,
      speed: () => 1,
      onFail: (i) => failed.push(i.id),
    })
    await q.unlock()
    audio.failAlways = true
    vi.useFakeTimers()
    q.enqueue(item('bad'))
    q.enqueue(item('good'))
    await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)
    expect(failed).toEqual(['bad'])
    expect(audio.src).toBe('/media/good')
    expect(q.store.getState().playing).toBe(true)
  })

  describe('bounded waits (re-check RC1/RC2)', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('a clip whose download hangs is given up after LOAD_TIMEOUT_MS and the next reply plays', async () => {
      const audio = new FakeAudio()
      const failed: Array<{ id: string; started: boolean }> = []
      const q = createVoiceQueue({
        audio: audio as unknown as HTMLAudioElement,
        speed: () => 1,
        onFail: (i, info) => failed.push({ id: i.id, started: info.started }),
      })
      await q.unlock()
      vi.useFakeTimers()
      q.enqueue(item('hang1'))
      q.enqueue(item('good'))
      expect(q.store.getState().loading).toBe(true)
      await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS - 100)
      expect(failed).toEqual([])
      await vi.advanceTimersByTimeAsync(200)
      expect(failed).toEqual([{ id: 'hang1', started: false }])
      expect(audio.src).toBe('/media/good')
      expect(q.store.getState().playing).toBe(true)
      expect(q.store.getState().loading).toBe(false)
    })
  })
})
