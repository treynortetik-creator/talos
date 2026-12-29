import { fireEvent, render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { BrowserStage } from '../../src/features/browser/BrowserStage.tsx'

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
