// Item 6b: the tracker's rules on their own, with a hand-held clock (the player's part is audio-interruption-resume.test.tsx).
import { describe, expect, it, vi } from 'vitest'
import {
  createInterruptionTracker,
  INTERRUPTION_PAIR_MS,
  INTERRUPTION_REPORT_MS,
} from '../../src/features/threads/audioInterruption.ts'

function tracker() {
  const clock = { t: 1_000_000 }
  return { clock, c: createInterruptionTracker(() => clock.t) }
}

describe('the interruption tracker', () => {
  it('a pause and a began on the same clip, in either order, then shouldResume: that clip', () => {
    const { c } = tracker()
    c.began('m_1')
    c.paused('m_1')
    expect(c.ended(true, 'm_1')).toBe(true)
    c.paused('m_1')
    c.began('m_1')
    expect(c.ended(true, 'm_1')).toBe(true)
  })

  it('exactly at the pair window still pairs; one millisecond past does not', () => {
    const { c, clock } = tracker()
    c.paused('m_1')
    clock.t += INTERRUPTION_PAIR_MS
    c.began('m_1')
    expect(c.ended(true, 'm_1')).toBe(true)
    c.paused('m_1')
    clock.t += INTERRUPTION_PAIR_MS + 1
    c.began('m_1')
    expect(c.ended(true, 'm_1')).toBe(false)
  })

  it('a clock that jumps back between the two (the phone set its time) reads as far apart: no restart', () => {
    const { c, clock } = tracker()
    c.paused('m_1')
    clock.t -= 3_600_000
    c.began('m_1')
    expect(c.ended(true, 'm_1')).toBe(false)
  })

  it('a long call between began and ended is fine: only the pause and the began must be close', () => {
    const { c, clock } = tracker()
    c.began('m_1')
    c.paused('m_1')
    clock.t += 45 * 60_000 // a 45-minute call, or the phone slept through it
    expect(c.ended(true, 'm_1')).toBe(true)
  })

  it('no shouldResume, no pause, no began, another clip, or nothing loaded: false', () => {
    const { c } = tracker()
    c.began('m_1')
    c.paused('m_1')
    expect(c.ended(false, 'm_1')).toBe(false)
    c.began('m_1')
    expect(c.ended(true, 'm_1')).toBe(false) // never paused
    c.paused('m_1')
    expect(c.ended(true, 'm_1')).toBe(false) // never began
    c.began('m_1')
    c.paused('m_1')
    expect(c.ended(true, 'm_2')).toBe(false)
    c.began('m_1')
    c.paused('m_1')
    expect(c.ended(true, undefined)).toBe(false)
  })

  it('a pause of one clip and a began on another do not pair', () => {
    const { c } = tracker()
    c.paused('m_1')
    c.began('m_2')
    expect(c.ended(true, 'm_2')).toBe(false)
  })

  it('ended forgets: a second ended is false; forget() drops it too', () => {
    const { c } = tracker()
    c.began('m_1')
    c.paused('m_1')
    expect(c.ended(true, 'm_1')).toBe(true)
    expect(c.ended(true, 'm_1')).toBe(false)
    c.began('m_1')
    c.paused('m_1')
    c.forget()
    expect(c.ended(true, 'm_1')).toBe(false)
  })

  it('report: fires after INTERRUPTION_REPORT_MS; ended in any form cancels it; ended(true) alone is enough', () => {
    vi.useFakeTimers()
    try {
      for (const [resume, key] of [
        [true, 'm_1'],
        [false, 'm_1'],
        [true, 'other'],
      ] as const) {
        const { c } = tracker()
        const fire = vi.fn()
        c.report(fire)
        c.ended(resume, key) // no began, no pause: nothing pairs
        vi.advanceTimersByTime(INTERRUPTION_REPORT_MS * 2)
        expect(fire).not.toHaveBeenCalled()
      }
      const { c } = tracker()
      const fire = vi.fn()
      c.report(fire)
      vi.advanceTimersByTime(INTERRUPTION_REPORT_MS + 1)
      expect(fire).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('two reports in a row: the second replaces the first, one fire', () => {
    vi.useFakeTimers()
    try {
      const { c } = tracker()
      const fire = vi.fn()
      c.report(fire)
      vi.advanceTimersByTime(1000)
      c.report(fire)
      vi.advanceTimersByTime(INTERRUPTION_REPORT_MS * 2)
      expect(fire).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets an interruption queued behind an overdue pause timer claim the pause on wake', () => {
    vi.useFakeTimers()
    try {
      const { c, clock } = tracker()
      const emit = vi.fn()
      c.hold(emit)
      clock.t += 20 * 60_000
      vi.advanceTimersByTime(INTERRUPTION_PAIR_MS)
      c.report(() => {})
      vi.advanceTimersByTime(INTERRUPTION_PAIR_MS)
      expect(emit.mock.calls).toEqual([[true]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a held pause is recorded after the pairing window, or logged when a report is already pending or begins in the window', () => {
    vi.useFakeTimers()
    try {
      const { c } = tracker()
      const emit = vi.fn()
      c.hold(emit)
      vi.advanceTimersByTime(INTERRUPTION_PAIR_MS + 1)
      expect(emit.mock.calls).toEqual([[false]])
      emit.mockClear()
      c.hold(emit) // then a report begins inside the window
      expect(c.holding()).toBe(true)
      c.report(() => {})
      vi.advanceTimersByTime(INTERRUPTION_PAIR_MS + 1)
      expect(emit.mock.calls).toEqual([[true]])
      emit.mockClear()
      c.hold(emit) // already pending: logged at once
      expect(emit.mock.calls).toEqual([[true]])
      expect(c.pending()).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
