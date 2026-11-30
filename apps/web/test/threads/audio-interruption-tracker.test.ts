// Item 6b: the tracker's rules on their own, with a hand-held clock (the player's part is audio-interruption-resume.test.tsx).
import { describe, expect, it } from 'vitest'
import { createInterruptionTracker, INTERRUPTION_PAIR_MS } from '../../src/features/threads/audioInterruption.ts'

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
})
