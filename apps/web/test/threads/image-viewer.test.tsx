// @vitest-environment jsdom
import { newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ImageViewer } from '../../src/features/threads/ImageViewer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

const att = {
  media_id: newId('md'),
  kind: 'image' as const,
  role: 'attachment' as const,
  mime: 'image/png',
  name: 'photo.png',
  size: 3,
  sha256: 'a'.repeat(64),
}

describe('ImageViewer', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    )
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1000 })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 800 })
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => 450 })
    Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, get: () => 300 })
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  function open(onClose = vi.fn()) {
    const r = render(
      <ClientProvider client={createFakeClient()}>
        <ImageViewer att={att} onClose={onClose} />
      </ClientProvider>,
    )
    return { onClose, img: screen.getByAltText('photo.png') as HTMLImageElement, ...r }
  }

  it('closes on a click outside the image and on Escape, but not when clicking the image', () => {
    const { onClose, img } = open()
    img.getBoundingClientRect = () => ({ left: 100, right: 900, top: 100, bottom: 700 }) as DOMRect
    fireEvent.click(img, { clientX: 500, clientY: 400 })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('image-stage'), { clientX: 5, clientY: 5 })
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })
  const fillRect = (el: HTMLElement) =>
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 100, 920, 613))

  // Chromium follows a touch double tap with a synthetic dblclick; far-apart taps do not get one.
  function touchTap(stage: HTMLElement, x: number, y: number, dbl = false) {
    const mk = (type: string) => {
      const e = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true })
      Object.defineProperty(e, 'pointerId', { value: 1 })
      Object.defineProperty(e, 'pointerType', { value: 'touch' })
      return e
    }
    act(() => {
      stage.dispatchEvent(mk('pointerdown'))
      stage.dispatchEvent(mk('pointerup'))
      stage.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true }))
      if (dbl) stage.dispatchEvent(new MouseEvent('dblclick', { clientX: x, clientY: y, bubbles: true }))
    })
  }

  it('a touch double tap in place zooms to 2x even though Chromium also fires dblclick', () => {
    const { img } = open()
    const stage = screen.getByTestId('image-stage')
    fillRect(img)
    touchTap(stage, 500, 400)
    touchTap(stage, 500, 400, true)
    expect(img.dataset.zoom).toBe('2')
  })
})
