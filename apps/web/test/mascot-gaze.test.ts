import { describe, expect, it } from 'vitest'
import { easeGaze, gazeAt, gazeFrame, neutral } from '../src/ui/mascotGaze.ts'

describe('mascot gaze', () => {
  it('starts straight ahead: the first cell is the one the 3D hand-off is matched to (cell 10)', () => {
    expect(gazeFrame(neutral)).toBe(10)
    expect(gazeFrame(easeGaze(neutral, gazeAt(500, 0, 32), 0))).toBe(10)
  })
  it('selects all 21 cells left to right, then top to bottom', () => {
    const offsets = [-200, -58, -27, 0, 27, 58, 200]
    const frames = [-200, 0, 200].flatMap((y) => offsets.map((x) => gazeFrame(gazeAt(x, y, 100))))
    expect(frames).toEqual(Array.from({ length: 21 }, (_, i) => i))
    expect(gazeFrame(gazeAt(1, -1, 100))).toBe(10)
  })
  it('eases in either direction at the same rate across frame rates', () => {
    const right = gazeAt(500, -500, 32)
    const halfway = easeGaze(neutral, right, 45)
    expect(halfway.yaw).toBeGreaterThan(0)
    expect(halfway.yaw).toBeLessThan(right.yaw)
    expect(halfway.pitch).toBeLessThan(0)
    expect(easeGaze(halfway, right, 45).yaw).toBeCloseTo(easeGaze(neutral, right, 90).yaw)
    expect(easeGaze(right, neutral, 1000)).toEqual(neutral)
    expect(easeGaze(neutral, right, 0)).toEqual(neutral)
  })
})
