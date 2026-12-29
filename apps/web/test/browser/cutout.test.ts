import { expect, it, vi } from 'vitest'
import { HIT_TEST } from '../../../bridge/src/browser/point.ts'
import { cutout } from '../../src/features/browser/usePoint.ts'

it('the file contains exactly the linked picture, even when its link is one line tall', async () => {
  const image = { width: 960, height: 800, close: vi.fn() }
  const drawImage = vi.fn()
  const page = document.implementation.createHTMLDocument()
  const link = page.body.appendChild(page.createElement('a'))
  const photo = link.appendChild(page.createElement('img'))
  link.href = '/'
  link.setAttribute('aria-label', 'Garden')
  link.getBoundingClientRect = () => new DOMRect(20, 22, 40, 4)
  photo.getBoundingClientRect = () => new DOMRect(20, 10, 40, 16)
  link.checkVisibility = photo.checkVisibility = () => true
  page.elementFromPoint = () => photo
  const pick = new Function('document', 'v', `return (${HIT_TEST})(40,18,location.href,640,400,640,400,0,true,v)`)
  pick(page, false)
  const { part } = pick(page, true)
  expect(part).toEqual({ x: 20, y: 10, w: 40, h: 16, role: 'image', words: 'Garden' })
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
