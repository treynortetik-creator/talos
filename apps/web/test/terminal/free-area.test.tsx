// The part of the page the phone's keyboard leaves free (remote/viewport.ts): the screen sits on the keyboard by following it.
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cursorScrollTop, useFreeArea } from '../../src/features/terminal/remote/viewport.ts'

afterEach(() => vi.unstubAllGlobals())

/** A visual viewport the test moves, and the page's window height (innerHeight stays whole while the keyboard is up, on iOS). */
function fakeViewport(init: { height: number; offsetTop?: number }, innerHeight = 800) {
  const target = new EventTarget()
  const vv = Object.assign(target, { height: init.height, offsetTop: init.offsetTop ?? 0 })
  vi.stubGlobal('innerHeight', innerHeight)
  vi.stubGlobal('visualViewport', vv)
  return {
    vv,
    move(height: number, offsetTop = 0, type: 'resize' | 'scroll' = 'resize') {
      vv.height = height
      vv.offsetTop = offsetTop
      act(() => void target.dispatchEvent(new Event(type)))
    },
  }
}

describe('useFreeArea', () => {
  it('is null while the keyboard is not up, whatever the viewport says', () => {
    fakeViewport({ height: 500 })
    const { result } = renderHook(() => useFreeArea(false))
    expect(result.current).toBeNull()
  })

  it('is the visual viewport once the keyboard takes room, and follows it as it moves', () => {
    const f = fakeViewport({ height: 800 })
    const { result } = renderHook(() => useFreeArea(true))
    expect(result.current).toBeNull() // the page is whole: its own layout is right
    f.move(509)
    expect(result.current).toEqual({ height: 509, top: 0 })
    f.move(470, 0)
    expect(result.current).toEqual({ height: 470, top: 0 })
  })

  it('follows a page the keyboard scrolled up under the visual viewport', () => {
    const f = fakeViewport({ height: 509, offsetTop: 0 })
    const { result } = renderHook(() => useFreeArea(true))
    f.move(509, 120, 'scroll')
    expect(result.current).toEqual({ height: 509, top: 120 })
  })

  it('goes back to null when the keyboard goes away, and stops listening when it is not wanted', () => {
    const f = fakeViewport({ height: 509 })
    const { result, rerender } = renderHook(({ on }) => useFreeArea(on), { initialProps: { on: true } })
    expect(result.current).toEqual({ height: 509, top: 0 })
    f.move(800)
    expect(result.current).toBeNull()
    f.move(509)
    expect(result.current).toEqual({ height: 509, top: 0 })
    rerender({ on: false })
    expect(result.current).toBeNull()
    f.move(400)
    expect(result.current).toBeNull()
  })

  it('a browser with no visual viewport leaves the page as it is', () => {
    vi.stubGlobal('visualViewport', null)
    const { result } = renderHook(() => useFreeArea(true))
    expect(result.current).toBeNull()
  })
})

describe('cursorScrollTop', () => {
  const g = { rowsTop: 8, rowsHeight: 480, rows: 24, cursorY: 11, boxHeight: 200 } // 20 px rows
  it('puts the cursor row at the bottom of the box, with a little air under it', () => {
    // the cursor row ends at 8 + 12 * 20 = 248; the box shows 200 px, plus 8 of air
    expect(cursorScrollTop(g)).toBe(56)
  })
  it('does not scroll when the cursor is already in view, and never goes negative', () => {
    expect(cursorScrollTop({ ...g, cursorY: 2 })).toBe(0)
    expect(cursorScrollTop({ ...g, boxHeight: 900 })).toBe(0)
  })
  it('follows the cursor down to the last row', () => {
    expect(cursorScrollTop({ ...g, cursorY: 23 })).toBe(296)
  })
  it('is null when the rows have no height yet (nothing is drawn): the caller scrolls to the bottom', () => {
    expect(cursorScrollTop({ ...g, rowsHeight: 0 })).toBeNull()
    expect(cursorScrollTop({ ...g, rows: 0 })).toBeNull()
  })
})
