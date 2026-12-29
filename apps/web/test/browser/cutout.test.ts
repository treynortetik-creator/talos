import { expect, it, vi } from 'vitest'
import { cutout } from '../../src/features/browser/usePoint.ts'

it('only the selected pixels of the larger picture go into the file', async () => {
  const image = { width: 960, height: 800, close: vi.fn() }
  const drawImage = vi.fn()
  const part = { x: 20, y: 10, w: 40, h: 16, role: 'button' as const, words: '' }
  vi.stubGlobal('createImageBitmap', async () => image)
  const proto = HTMLCanvasElement.prototype
  vi.spyOn(proto, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
  vi.spyOn(proto, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, done) {
    done(new Blob([`${this.width}x${this.height}`]))
  })
  try {
    const file = await cutout('AQID', part, 'https://example.com/', '', 640, 400)
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(image, -30, -20)
    expect(image.close).toHaveBeenCalledOnce()
    expect(await file.text()).toBe('60x32')
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
