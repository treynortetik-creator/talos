import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachEdgeSwipe } from '../../src/features/phone/edgeSwipe.ts'

afterEach(() => {
  document.body.innerHTML = ''
})

function touch(type: string, points: Array<[number, number]>, target: Element = document.body) {
  const e = new Event(type, { bubbles: true })
  const list = points.map(([clientX, clientY], i) => ({ clientX, clientY, identifier: i, target }))
  Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : list })
  target.dispatchEvent(e)
}

describe('attachEdgeSwipe', () => {
  function setup(enabled = true) {
    Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true })
    const onOpen = vi.fn()
    const off = attachEdgeSwipe({ onOpen, enabled: () => enabled })
    return { onOpen, off }
  }
  it('opens once per gesture, for the edge it began at', () => {
    const { onOpen, off } = setup()
    touch('touchstart', [[4, 300]])
    touch('touchmove', [[40, 302]])
    touch('touchmove', [[70, 303]])
    touch('touchmove', [[120, 304]])
    expect(onOpen).not.toHaveBeenCalled() // opens when the finger lifts
    touch('touchend', [])
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith('left')
    touch('touchstart', [[397, 300]])
    touch('touchmove', [[300, 301]])
    touch('touchend', [])
    expect(onOpen).toHaveBeenLastCalledWith('right')
    expect(onOpen).toHaveBeenCalledTimes(2)
    off()
  })
  it('ignores the edge while a dialog is open (image viewer, sheets)', () => {
    const { onOpen, off } = setup()
    const d = document.createElement('div')
    d.setAttribute('role', 'dialog')
    d.setAttribute('data-state', 'open')
    document.body.append(d)
    touch('touchstart', [[4, 300]])
    touch('touchmove', [[120, 300]])
    touch('touchend', [])
    expect(onOpen).not.toHaveBeenCalled()
    off()
  })
  it('pulling back under the distance before lifting opens nothing', () => {
    const { onOpen, off } = setup()
    touch('touchstart', [[4, 300]])
    touch('touchmove', [[120, 300]])
    touch('touchmove', [[20, 300]])
    touch('touchend', [])
    expect(onOpen).not.toHaveBeenCalled()
    off()
  })
})
