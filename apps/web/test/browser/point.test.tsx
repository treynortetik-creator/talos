import { fireEvent, render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { HIT_TEST } from '../../../bridge/src/browser/point.ts'
import { BrowserStage } from '../../src/features/browser/BrowserStage.tsx'

it('a button inside a custom element can be picked unless the wrapper is a field or has an open shadow root', () => {
  const page = document.implementation.createHTMLDocument()
  const wrapper = page.body.appendChild(page.createElement('app-root'))
  const button = wrapper.appendChild(page.createElement('button'))
  page.elementFromPoint = () => button
  button.checkVisibility = () => true
  button.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10)
  const pick = new Function('document', 'a', 'b', `return (${HIT_TEST})(5,5,location.href,10,10,10,10,0,a,b)`)
  expect(pick(page)?.role).toBe('button')
  button.setAttribute('aria-label', 'Next')
  pick(page, true)
  expect(pick(page, true, true)?.part.words).toBe('Next')
  pick(page, true)
  button.getBoundingClientRect = () => new DOMRect(20, 0, 10, 10)
  expect(pick(page, true, true)).toEqual({ moved: true })
  const input = wrapper.appendChild(page.createElement('input'))
  page.elementFromPoint = () => input
  input.checkVisibility = button.checkVisibility
  button.getBoundingClientRect = input.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10)
  input.type = 'submit'
  input.value = 'Next'
  pick(page, true)
  expect(pick(page, true, true)?.part.words).toBe('Next')
  input.type = 'text'
  expect(pick(page, true)).toBeUndefined()
  input.remove()
  page.elementFromPoint = () => button
  wrapper.setAttribute('role', 'textbox')
  expect(pick(page)).toBeUndefined()
  wrapper.removeAttribute('role')
  wrapper.attachShadow({ mode: 'open' })
  expect(pick(page)).toBeUndefined()
})

it('a double-click picks a part without pressing the page, even if the second press lasts', () => {
  const time = vi.spyOn(performance, 'now').mockReturnValue(10)
  const act = vi.fn()
  const canvasRef = { current: null as HTMLCanvasElement | null }
  const props = { canvasRef, w: 10, h: 10, shown: true, touch: false, clickMods: false, act, onBlur: vi.fn() }
  const picker = { point: vi.fn(), still: { current: null }, part: undefined }
  const view = render(<BrowserStage {...props} picker={picker} />)
  const stage = view.getByTestId('browser-stage')
  vi.spyOn(canvasRef.current!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 10, 10))
  const press = (detail: number) => {
    fireEvent.pointerUp(stage)
    fireEvent.click(stage, { detail, clientX: 5, clientY: 5 })
  }
  fireEvent.pointerDown(stage)
  press(1)
  expect(picker.point).toHaveBeenCalledWith({ x: 5, y: 5 }, true)
  view.rerender(<BrowserStage {...props} />)
  time.mockReturnValue(509)
  fireEvent.wheel(stage, { clientX: 5, clientY: 5, deltaY: 1 })
  fireEvent.pointerDown(stage)
  time.mockReturnValue(800)
  press(2)
  expect(act).not.toHaveBeenCalled()
  time.mockReturnValue(1300)
  fireEvent.wheel(stage, { clientX: 5, clientY: 5, deltaY: 1 })
  expect(act).toHaveBeenCalledExactlyOnceWith({ type: 'wheel', x: 5, y: 5, dx: 0, dy: 1 })
  act.mockClear()
  fireEvent.pointerDown(stage)
  press(2)
  expect(act).not.toHaveBeenCalled()
  fireEvent.pointerDown(stage)
  press(1)
  expect(act).toHaveBeenCalledExactlyOnceWith({ type: 'click', button: 'left', x: 5, y: 5, count: 1 })
  view.unmount()
  vi.restoreAllMocks()
})
