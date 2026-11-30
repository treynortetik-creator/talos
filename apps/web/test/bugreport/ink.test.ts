// The annotation model: Blur really pixelates the picture it is exported from, other marks do not, and an empty click leaves no mark.
import { describe, expect, it } from 'vitest'
import { BLUR_BLOCK, type Mark, pixelate, render, worthKeeping } from '../../src/features/bugreport/ink.ts'

/** A canvas context over a plain pixel array: enough of the 2D API for the code under test. */
function fakeCtx(w: number, h: number, paint: (x: number, y: number) => [number, number, number, number]) {
  const data = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(paint(x, y), (y * w + x) * 4)
  const ctx = {
    canvas: { width: w, height: h },
    getImageData: (sx: number, sy: number, sw: number, sh: number) => {
      const out = new Uint8ClampedArray(sw * sh * 4)
      for (let y = 0; y < sh; y++)
        out.set(data.subarray(((sy + y) * w + sx) * 4, ((sy + y) * w + sx + sw) * 4), y * sw * 4)
      return { data: out, width: sw, height: sh }
    },
    putImageData: (img: { data: Uint8ClampedArray; width: number; height: number }, dx: number, dy: number) => {
      for (let y = 0; y < img.height; y++)
        data.set(img.data.subarray(y * img.width * 4, (y + 1) * img.width * 4), ((dy + y) * w + dx) * 4)
    },
    clearRect: () => {},
    drawImage: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {},
    strokeRect: () => {},
    fillText: () => {},
  }
  return { ctx: ctx as unknown as CanvasRenderingContext2D, data }
}
const px = (data: Uint8ClampedArray, w: number, x: number, y: number) => [
  ...data.subarray((y * w + x) * 4, (y * w + x) * 4 + 4),
]
// a hard checker: every pixel differs from its neighbour, so any smoothing is visible
const checker = (x: number, y: number): [number, number, number, number] =>
  (x + y) % 2 === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255]

describe('pixelate', () => {
  it('turns the region into flat blocks of the average colour and leaves the rest untouched', () => {
    const w = 48
    const { ctx, data } = fakeCtx(w, 48, checker)
    pixelate(ctx, { x: 12, y: 12, w: 24, h: 24 })
    // inside: every pixel of one block is the same
    const a = px(data, w, 12, 12)
    expect(px(data, w, 13, 12)).toEqual(a)
    expect(px(data, w, 12, 13)).toEqual(a)
    expect(px(data, w, 12 + BLUR_BLOCK - 1, 12 + BLUR_BLOCK - 1)).toEqual(a)
    // and it is the average, not one of the originals
    expect(a[0]).toBeGreaterThan(100)
    expect(a[0]).toBeLessThan(160)
    // outside: unchanged
    expect(px(data, w, 0, 0)).toEqual([255, 0, 0, 255])
    expect(px(data, w, 1, 0)).toEqual([0, 0, 255, 255])
    expect(px(data, w, 36, 36)).toEqual(checker(36, 36))
  })

  it('stays inside the picture when the region hangs over its edge', () => {
    const { ctx } = fakeCtx(20, 20, checker)
    expect(() => pixelate(ctx, { x: 10, y: 10, w: 100, h: 100 })).not.toThrow()
    expect(() => pixelate(ctx, { x: -5, y: -5, w: 3, h: 3 })).not.toThrow()
  })
})

describe('render', () => {
  it('a blur mark pixelates the picture it covers', () => {
    const { ctx, data } = fakeCtx(48, 48, checker)
    const marks: Mark[] = [{ kind: 'blur', from: { x: 0, y: 0 }, to: { x: 24, y: 24 } }]
    render(ctx, null, marks)
    expect(px(data, 48, 0, 0)).toEqual(px(data, 48, 1, 0))
    expect(px(data, 48, 40, 40)).toEqual(checker(40, 40))
  })
  it('works in picture pixels when the picture is larger than the screen (scale)', () => {
    const { ctx, data } = fakeCtx(48, 48, checker)
    render(ctx, null, [{ kind: 'blur', from: { x: 0, y: 0 }, to: { x: 12, y: 12 } }], 2)
    expect(px(data, 48, 20, 20)).toEqual(px(data, 48, 21, 20))
  })
})

describe('worthKeeping', () => {
  it('drops a click with no drag, a one-point pen stroke and empty text', () => {
    const p = { x: 5, y: 5 }
    expect(worthKeeping({ kind: 'box', ink: 0, from: p, to: p })).toBe(false)
    expect(worthKeeping({ kind: 'blur', from: p, to: { x: 40, y: 40 } })).toBe(true)
    expect(worthKeeping({ kind: 'pen', ink: 0, pts: [p] })).toBe(false)
    expect(worthKeeping({ kind: 'pen', ink: 0, pts: [p, { x: 9, y: 9 }] })).toBe(true)
    expect(worthKeeping({ kind: 'text', ink: 0, at: p, text: '  ' })).toBe(false)
  })
})

describe('text mark', () => {
  /** A context that records fillText and measures a character as half the font size wide. */
  function textCtx(w: number, h: number) {
    const drawn: { text: string; x: number; y: number; size: number }[] = []
    const ctx = {
      canvas: { width: w, height: h },
      font: '',
      textBaseline: '',
      clearRect: () => {},
      measureText(t: string) {
        return { width: t.length * (Number.parseFloat(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? '0') / 2) }
      },
      fillText(t: string, x: number, y: number) {
        drawn.push({ text: t, x, y, size: Number.parseFloat(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? '0') })
      },
    }
    return { ctx: ctx as unknown as CanvasRenderingContext2D, drawn }
  }
  const word = (text: string, x: number, y: number): Mark => ({ kind: 'text', ink: 0, at: { x, y }, text })

  it('a word placed near the right edge is drawn inside the picture, not cut off', () => {
    const { ctx, drawn } = textCtx(200, 100)
    render(ctx, null, [word('hello world', 180, 10)]) // 11 chars x 11 px = 121 px wide
    const d = drawn[0]
    expect(d).toBeTruthy()
    expect((d?.x ?? 0) + 11 * ((d?.size ?? 0) / 2)).toBeLessThanOrEqual(200)
    expect(d?.x).toBeGreaterThanOrEqual(0)
  })
  it('a word near the bottom is drawn inside the picture', () => {
    const { ctx, drawn } = textCtx(200, 100)
    render(ctx, null, [word('low', 10, 99)])
    expect((drawn[0]?.y ?? 0) + (drawn[0]?.size ?? 0) * 1.2).toBeLessThanOrEqual(100 + 1e-6)
  })
  it('a word wider than the whole picture is shrunk to fit, at the same place on every scale', () => {
    for (const scale of [1, 2]) {
      const { ctx, drawn } = textCtx(100 * scale, 100 * scale)
      render(ctx, null, [word('a long word that cannot fit on one line', 0, 0)], scale)
      const d = drawn[0]
      expect(d?.x).toBe(0)
      expect(d?.text.length).toBe(39)
      expect(39 * ((d?.size ?? 0) / 2)).toBeLessThanOrEqual(100 * scale + 1e-6)
    }
  })
  it('a word that fits is drawn where it was put, at 22 px a scale unit', () => {
    const { ctx, drawn } = textCtx(400, 100)
    render(ctx, null, [word('ok', 30, 20)], 2)
    expect(drawn[0]).toMatchObject({ text: 'ok', x: 60, y: 40, size: 44 })
  })
  it('a font that measures wider than linear scaling says is shrunk once more to fit', () => {
    const drawn: { size: number; x: number }[] = []
    const ctx = {
      canvas: { width: 100, height: 100 },
      font: '',
      textBaseline: '',
      clearRect: () => {},
      // wider than linear: a fixed 0.2 px per character on top of half the font size
      measureText(t: string) {
        const size = Number.parseFloat(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? '0')
        return { width: t.length * (size / 2 + 0.2) }
      },
      fillText(_t: string, x: number) {
        drawn.push({ size: Number.parseFloat(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? '0'), x })
      },
    }
    render(ctx as unknown as CanvasRenderingContext2D, null, [word('a long word that cannot fit', 0, 0)])
    const d = drawn[0]
    expect(27 * ((d?.size ?? 0) / 2 + 0.2)).toBeLessThanOrEqual(100.5)
    expect(d?.x).toBe(0)
  })
})
