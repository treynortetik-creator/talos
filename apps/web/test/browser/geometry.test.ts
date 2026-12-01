// The letterbox mapping (features/browser/geometry.ts): a point on the screen as a pixel of the frame, through the bars.
import { describe, expect, it } from 'vitest'
import { drawnRect, frameCoords, frameCoordsClamped, frameDistance } from '../../src/features/browser/geometry.ts'

// a 200x100 frame in a 400x400 box: scaled x2, 400x200, centred, bars of 100 above and below
const box = { left: 10, top: 20, width: 400, height: 400 }

describe('where the frame is drawn', () => {
  it('is fitted and centred: bars above and below for a wide frame, left and right for a tall one', () => {
    expect(drawnRect(box, 200, 100)).toEqual({ left: 10, top: 120, width: 400, height: 200 })
    expect(drawnRect(box, 100, 200)).toEqual({ left: 110, top: 20, width: 200, height: 400 })
  })
  it('is nowhere for a box or a frame with no size', () => {
    expect(drawnRect({ ...box, width: 0 }, 200, 100)).toBeNull()
    expect(drawnRect(box, 0, 100)).toBeNull()
  })
})

describe('a screen point as frame pixels', () => {
  it('maps the corners and the middle through the offset and the scale', () => {
    expect(frameCoords(box, 200, 100, 10, 120)).toEqual({ x: 0, y: 0 })
    expect(frameCoords(box, 200, 100, 210, 220)).toEqual({ x: 100, y: 50 })
    expect(frameCoords(box, 200, 100, 410, 320)).toEqual({ x: 199, y: 99 }) // the far edge is the last pixel, not one past it
    expect(frameCoords(box, 200, 100, 11.9, 121.9)).toEqual({ x: 0, y: 0 })
    expect(frameCoords(box, 200, 100, 12, 122)).toEqual({ x: 1, y: 1 })
  })
  it('maps a tall frame beside its side bars', () => {
    expect(frameCoords(box, 100, 200, 110, 20)).toEqual({ x: 0, y: 0 })
    expect(frameCoords(box, 100, 200, 210, 220)).toEqual({ x: 50, y: 100 })
  })
  it('is null on a bar, so nothing is sent for it', () => {
    expect(frameCoords(box, 200, 100, 200, 119)).toBeNull()
    expect(frameCoords(box, 200, 100, 200, 321)).toBeNull()
    expect(frameCoords(box, 100, 200, 109, 200)).toBeNull()
  })
  it('is null before there is a frame', () => {
    expect(frameCoords(box, 0, 0, 100, 100)).toBeNull()
  })
  it('pulls a point off the frame onto its nearest edge when a drag leaves the picture', () => {
    expect(frameCoordsClamped(box, 200, 100, -500, 5000)).toEqual({ x: 0, y: 99 })
    expect(frameCoordsClamped(box, 200, 100, 9999, -9999)).toEqual({ x: 199, y: 0 })
  })
  it('scales a distance by the same factor', () => {
    expect(frameDistance(box, 200, 100, 40)).toBe(20)
    expect(frameDistance(box, 200, 100, -4)).toBe(-2)
  })
})
