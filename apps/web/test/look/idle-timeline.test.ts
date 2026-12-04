// The idle scene's timeline and its frame pacing, on plain numbers.
import { describe, expect, it } from 'vitest'
import { FramePacer, LEVELS, WINDOW } from '../../src/features/look/idle/pace.ts'
import {
  APPROACH_START_S,
  FADE_S,
  figuresAt,
  IDLE_SPEC,
  landingRect,
  PATCH_U0,
  PATCH_U1,
  PLAY_START_S,
  PULL_START_S,
  patchPose,
  pictureOpacity,
  poseAt,
  SHRINK_S,
  TURN_START_S,
  turnAngle,
  wholeDistance,
} from '../../src/features/look/idle/timeline.ts'

const phone = { w: 390, h: 844 }
const desk = { w: 1440, h: 900 }

describe('the patch', () => {
  it('is centred on the 90 degree gift panel and about 43.7 degrees wide (ASSETS.md)', () => {
    expect(IDLE_SPEC.angleDeg).toBeCloseTo(90, 0)
    expect((PATCH_U1 - PATCH_U0) * 360).toBeCloseTo(43.68, 1)
  })
})

describe('the camera path', () => {
  for (const vp of [phone, desk]) {
    it(`is continuous at every phase edge (${vp.w}x${vp.h})`, () => {
      for (const edge of [APPROACH_START_S, PLAY_START_S, PULL_START_S, TURN_START_S]) {
        const a = poseAt(edge - 1e-6, vp)
        const b = poseAt(edge + 1e-6, vp)
        expect(b.distance).toBeCloseTo(a.distance, 3)
        expect(b.rotationY).toBeCloseTo(a.rotationY, 3)
        expect(b.rotationX).toBeCloseTo(a.rotationX, 3)
        expect(b.position[1]).toBeCloseTo(a.position[1], 3)
        expect(b.position[2]).toBeCloseTo(a.position[2], 3)
      }
    })
    it('starts at the band view (where the picture lands), closes in, then ends on the whole upright jar', () => {
      expect(poseAt(0, vp)).toEqual(patchPose(vp, 'rest'))
      expect(poseAt(PLAY_START_S, vp).distance).toBeLessThan(poseAt(0, vp).distance)
      const end = poseAt(TURN_START_S, vp)
      expect(end.rotationX).toBeCloseTo(0, 9)
      expect(end.distance).toBeCloseTo(wholeDistance(vp), 6)
      expect(end.position[1]).toBeCloseTo(-1.03, 9)
    })
  }
  it('the camera holds still until the picture has gone: it never zooms behind a picture that is still fading', () => {
    expect(APPROACH_START_S).toBeGreaterThanOrEqual(SHRINK_S + FADE_S)
    for (const vp of [phone, desk]) {
      for (const t of [0, SHRINK_S, SHRINK_S + FADE_S / 2, APPROACH_START_S]) {
        expect(poseAt(t, vp), `t=${t}`).toEqual(patchPose(vp, 'rest'))
      }
      expect(poseAt(APPROACH_START_S + 0.1, vp).distance).toBeLessThan(poseAt(APPROACH_START_S, vp).distance)
    }
    expect(pictureOpacity(APPROACH_START_S)).toBeCloseTo(0, 9)
  })
  it('the whole jar needs a longer stand on a phone than on a wide screen', () => {
    expect(wholeDistance(phone)).toBeGreaterThan(wholeDistance(desk))
  })
  it('eases the turn in over two seconds, then keeps 12 degrees a second', () => {
    expect(turnAngle(-1)).toBe(0)
    expect(turnAngle(0)).toBe(0)
    const d = (s: number) => (turnAngle(s + 0.01) - turnAngle(s)) / 0.01
    expect(d(0.1)).toBeLessThan(d(1))
    expect(d(3)).toBeCloseTo((12 * Math.PI) / 180, 6)
    expect(d(30)).toBeCloseTo((12 * Math.PI) / 180, 6)
    // one whole turn is 30 s of steady turning (plus the ramp's one second of lag)
    expect(turnAngle(31)).toBeCloseTo(2 * Math.PI, 6)
  })
  it('lands the picture in a rectangle inside the screen', () => {
    for (const vp of [phone, desk]) {
      const r = landingRect(vp)
      expect(r.x).toBeGreaterThanOrEqual(0)
      expect(r.y).toBeGreaterThanOrEqual(0)
      expect(r.x + r.w).toBeLessThanOrEqual(vp.w)
      expect(r.y + r.h).toBeLessThanOrEqual(vp.h)
    }
  })
})

describe('the figures and the picture', () => {
  it('play one 6 s loop between the approach and the pull-back, and rest at the opening pose otherwise', () => {
    expect(figuresAt(0)).toBe(0)
    expect(figuresAt(PLAY_START_S - 0.01)).toBe(0)
    expect(figuresAt(PLAY_START_S + 2.5)).toBeCloseTo(2.5, 9)
    expect(figuresAt(PULL_START_S - 0.001)).toBeCloseTo(6, 2)
    expect(figuresAt(PULL_START_S)).toBe(0)
    expect(figuresAt(1000)).toBe(0)
  })
  it('the picture is whole while it shrinks, then fades out', () => {
    expect(pictureOpacity(0)).toBe(1)
    expect(pictureOpacity(SHRINK_S)).toBe(1)
    expect(pictureOpacity(SHRINK_S + 10)).toBe(0)
  })
})

describe('frame pacing', () => {
  it('draws 24 a second on a 60 Hz callback (a schedule, not "since the last draw")', () => {
    const p = new FramePacer()
    let drawn = 0
    for (let ms = 0; ms < 10_000; ms += 1000 / 60) if (p.shouldDraw(ms)) drawn++
    expect(drawn / 10).toBeGreaterThan(22.5)
    expect(drawn / 10).toBeLessThan(25.5)
  })
  it('draws 24 a second on a 120 Hz callback too', () => {
    const p = new FramePacer()
    let drawn = 0
    for (let ms = 0; ms < 10_000; ms += 1000 / 120) if (p.shouldDraw(ms)) drawn++
    expect(drawn / 10).toBeGreaterThan(22.5)
    expect(drawn / 10).toBeLessThan(25.5)
  })
  it('does not burst after a stall: it starts the schedule again', () => {
    const p = new FramePacer()
    p.shouldDraw(0)
    expect(p.shouldDraw(5000)).toBe(true)
    expect(p.shouldDraw(5001)).toBe(false)
  })
  it('steps down (resolution first, then rate) when the draws are too dear, and never back up', () => {
    const p = new FramePacer()
    const run = (cost: number) => {
      let level = null
      for (let i = 0; i < WINDOW; i++) level = p.drawn(cost) ?? level
      return level
    }
    expect(run(5)).toBeNull() // cheap: stays
    expect(run(40)).toEqual(LEVELS[1]) // too dear: resolution down, same rate
    expect(run(40)).toEqual(LEVELS[2])
    expect(run(45)).toEqual(LEVELS[3]) // 16 a second allows 43 ms a draw
    expect(run(100)).toBeNull() // nothing lower
    expect(run(1)).toBeNull() // and cheap again does not climb back
    expect(p.current).toEqual(LEVELS[3])
  })
})
