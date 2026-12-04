// The idle figures' rig evaluator against the art set's own reference player: idle-rig-golden.json holds what that player
// (rig-player.js) returned for the shipped motion.json at nine times, rounded to 9 places. Here evalRig must agree at every
// piece, so a port slip (a bezier, the matrix order, the cup's hand swap) is a red test, not a subtly wrong cup.
import { describe, expect, it } from 'vitest'
import motion from '../../src/features/look/assets/idle_motion.json'
import { bezier, channel, evalRig, mul, type Rig } from '../../src/features/look/idle/rig.ts'
import golden from './idle-rig-golden.json'

const rig = motion as unknown as Rig
type Row = [string, number, number, number, number, number, number, number]
const at = golden.at as unknown as Record<string, Row[]>

describe('evalRig against the reference player', () => {
  for (const [time, rows] of Object.entries(at)) {
    it(`agrees at t = ${time} s: same pieces, same order, same matrices`, () => {
      const got = evalRig(rig, Number(time))
      expect(got.map((p) => p.name)).toEqual(rows.map((r) => r[0]))
      for (const [i, row] of rows.entries()) {
        const p = got[i]
        expect(p?.order).toBeCloseTo(row[1], 9)
        for (let k = 0; k < 6; k++) expect(p?.matrix[k]).toBeCloseTo(row[2 + k] as number, 7)
      }
    })
  }

  it('is a clean loop: the state at 6.0 s is the state at 0 s', () => {
    const a = evalRig(rig, 0)
    const b = evalRig(rig, rig.duration)
    for (const [i, p] of a.entries())
      for (let k = 0; k < 6; k++) expect(b[i]?.matrix[k]).toBeCloseTo(p.matrix[k] as number, 6)
  })

  it('hands the cup from one hand to the other without it jumping: its world pose is the same either side of the swap', () => {
    for (const swap of [1.5, 4.5]) {
      const before = evalRig(rig, swap - 1e-6).find((p) => p.name === 'cup')
      const after = evalRig(rig, swap).find((p) => p.name === 'cup')
      for (let k = 0; k < 6; k++) expect(after?.matrix[k]).toBeCloseTo(before?.matrix[k] as number, 2)
    }
  })

  it('keeps the cup between the head and the hands in the draw order for the whole loop', () => {
    for (const t of [0, 1, 1.5, 2.5, 4.5, 5.9]) {
      const names = evalRig(rig, t).map((p) => p.name)
      const cup = names.indexOf('cup')
      expect(cup).toBeGreaterThan(names.indexOf('z_head'))
      expect(cup).toBeLessThan(names.indexOf('z_hand'))
      expect(cup).toBeLessThan(names.indexOf('m_hand'))
    }
  })
})

describe('the easing and the channels', () => {
  it('bezier is 0 at 0, 1 at 1, and a straight line for the identity curve', () => {
    expect(bezier([0.45, 0.05, 0.55, 0.95], 0)).toBe(0)
    expect(bezier([0.45, 0.05, 0.55, 0.95], 1)).toBe(1)
    expect(bezier([1 / 3, 1 / 3, 2 / 3, 2 / 3], 0.3)).toBeCloseTo(0.3, 6)
    expect(bezier([0.45, 0.05, 0.55, 0.95], 0.5)).toBeCloseTo(0.5, 6)
  })
  it('holds the first value before the first key and the last after the last; "hold" steps', () => {
    const keys = [
      [1, 10, 'hold'],
      [2, 20, 'linear'],
      [3, 40, 'linear'],
    ]
    expect(channel(keys, 0, 1, {})).toEqual([10])
    expect(channel(keys, 1.99, 1, {})).toEqual([10])
    expect(channel(keys, 2.5, 1, {})).toEqual([30])
    expect(channel(keys, 9, 1, {})).toEqual([40])
    expect(channel(undefined, 1, 1, {})).toBeNull()
  })
  it('multiplies matrices in canvas order', () => {
    const t = [1, 0, 0, 1, 5, 7] as const
    const s = [2, 0, 0, 2, 0, 0] as const
    // scale first, then translate: (1,1) -> (2,2) -> (7,9)
    const m = mul([...t], [...s])
    expect([m[0] * 1 + m[2] * 1 + m[4], m[1] * 1 + m[3] * 1 + m[5]]).toEqual([7, 9])
  })
})
