// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Mascot } from '../src/ui/Mascot.tsx'

// The mascot draws only in the Mac app's window (owner, 2026-12-13): these tests are about the mascot, so they run as the Mac app.
vi.mock('../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native/detect.ts')>()),
  detectShell: () => 'desktop' as const,
}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function setup(reduce: { on: boolean }, today = new Date(2026, 5, 1)) {
  vi.useFakeTimers()
  vi.setSystemTime(today) // out of season by default: the plain idle clip is the one the gaze sheet matches
  const preference = new EventTarget()
  vi.stubGlobal('matchMedia', (q: string) => {
    if (!q.includes('reduce')) return { matches: false, addEventListener() {}, removeEventListener() {} } // the phone query
    return Object.assign(preference, { matches: reduce.on })
  })
  const view = render(
    <>
      <Mascot />
      <textarea />
    </>,
  )
  const mascot = view.getByRole('img')
  vi.spyOn(mascot, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 32, 32))
  const position = () => view.container.querySelector<HTMLElement>('.mascot-gaze')?.style.backgroundPosition
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms))
  const pointer = (type: string, pointerType: string, clientX: number, clientY: number) =>
    fireEvent(window, Object.assign(new Event(type), { pointerType, clientX, clientY }))
  return { view, mascot, preference, position, advance, pointer }
}

it('looks toward a mouse, resets after inactivity, and observes Reduce Motion', () => {
  const reduce = { on: false }
  const { view, mascot, preference, position, advance, pointer } = setup(reduce)
  // before any pointer move: the clip or poster, never a gaze cell
  expect(position()).toBeUndefined()
  pointer('pointermove', 'mouse', 240, 0)
  advance(1000)
  expect(position()).toBe('100% 0%')
  advance(3010)
  expect(position()).toBeUndefined()
  expect(view.container.querySelector('video')).toBeTruthy()
  pointer('pointermove', 'mouse', 240, 0)
  advance(500)
  reduce.on = true
  act(() => {
    preference.dispatchEvent(new Event('change'))
  })
  pointer('pointermove', 'mouse', 240, 0)
  advance(500)
  expect(position()).toBeUndefined()
  expect(mascot.querySelector('img')).toBeTruthy()
})

it('has no touch behavior: a tap, a touch move and typing in a composer never turn the head', () => {
  const { view, position, advance, pointer } = setup({ on: false })
  pointer('pointerup', 'touch', 240, 0)
  pointer('pointermove', 'touch', 240, 0)
  pointer('pointerup', 'mouse', 240, 0)
  const box = view.getByRole('textbox')
  box.setAttribute('data-mascot-composer', '')
  fireEvent.input(box)
  advance(4000)
  expect(position()).toBeUndefined()
})

it('draws nothing at phone width: no still, no clip, no gaze cell, even for a mouse', () => {
  vi.useFakeTimers()
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('max-width: 767px'),
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  const { container } = render(<Mascot />)
  fireEvent(window, Object.assign(new Event('pointermove'), { pointerType: 'mouse', clientX: 240, clientY: 0 }))
  act(() => vi.advanceTimersByTime(1000))
  expect(container.querySelector('.mascot')).toBeNull()
  expect(container.querySelector('.mascot-gaze, video, img')).toBeNull()
})

it('keeps the Christmas hat: in the Christmas window the head follows the mouse on the hatted gaze sheet', () => {
  const { position, advance, pointer, view } = setup({ on: false }, new Date(2026, 11, 7))
  expect(view.container.querySelector('.mascot')?.getAttribute('data-pose')).toBe('christmas_idle')
  expect(position()).toBeUndefined()
  pointer('pointermove', 'mouse', 240, 0)
  advance(1000)
  expect(position()).toBeDefined()
  expect(view.container.querySelector('.mascot-gaze')?.getAttribute('data-sheet')).toBe('christmas-head-angles')
})

it('uses the plain gaze sheet out of season', () => {
  const { advance, pointer, view } = setup({ on: false })
  pointer('pointermove', 'mouse', 240, 0)
  advance(1000)
  expect(view.container.querySelector('.mascot-gaze')?.getAttribute('data-sheet')).toBe('head-angles')
})
