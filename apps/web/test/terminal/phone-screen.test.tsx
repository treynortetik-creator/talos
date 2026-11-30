// What a phone in a type or shell view needs of its screen (remote/usePhoneScreen.ts): the tab bar steps aside while the view is open
// and comes back when it ends (Close and Watch only both end it; so does leaving the screen), the screen follows the keyboard, and a
// tap on the terminal raises the keyboard. The page with the real tab bar is test/terminal/phone-tap-to-type.spec.ts.
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePhoneScreen } from '../../src/features/terminal/remote/usePhoneScreen.ts'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})
beforeEach(() => {
  delete document.documentElement.dataset.termFull
})

function parts() {
  const box = document.createElement('section')
  const input = document.createElement('input')
  document.body.append(box, input)
  return {
    box,
    input,
    boxRef: { current: box },
    phoneInput: { current: input },
    mounted: { current: null },
  }
}
const full = () => document.documentElement.dataset.termFull

describe('usePhoneScreen', () => {
  it('sets data-term-full while a phone type or shell view is open, and removes it when the view ends (Close, Watch only)', () => {
    const p = parts()
    const { rerender } = renderHook(({ phoneType }) => usePhoneScreen({ ...p, phoneType, keyboard: false }), {
      initialProps: { phoneType: false },
    })
    expect(full()).toBeUndefined() // the cards, or a read-only view, or a computer: the tab bar stays
    rerender({ phoneType: true }) // a type or shell view opened
    expect(full()).toBe('open')
    rerender({ phoneType: false }) // Close, or Watch only (the view tier)
    expect(full()).toBeUndefined()
  })

  it('removes it when the screen is left with the view still open', () => {
    const p = parts()
    const { unmount } = renderHook(() => usePhoneScreen({ ...p, phoneType: true, keyboard: true }))
    expect(full()).toBe('open')
    unmount()
    expect(full()).toBeUndefined()
  })

  it('a tap on the terminal (mouseup, or click) raises the keyboard; its mousedown is stopped so xterm cannot take the focus', () => {
    const p = parts()
    renderHook(() => usePhoneScreen({ ...p, phoneType: true, keyboard: false }))
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    const reached = vi.fn()
    const child = document.createElement('div')
    child.addEventListener('mousedown', reached)
    p.box.append(child)
    act(() => void child.dispatchEvent(down))
    expect(down.defaultPrevented).toBe(true)
    expect(reached).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(p.input)
    act(() => void child.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
    expect(document.activeElement).toBe(p.input)
    p.input.blur()
    act(() => void child.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(document.activeElement).toBe(p.input)
  })

  it('on a screen that is not a phone type view a tap does nothing', () => {
    const p = parts()
    renderHook(() => usePhoneScreen({ ...p, phoneType: false, keyboard: false }))
    act(() => void p.box.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
    expect(document.activeElement).not.toBe(p.input)
  })

  it('scrolls to the cursor when the keyboard comes up, using the terminal when it is mounted', () => {
    const p = parts()
    const reveal = vi.fn()
    const mounted = { current: { revealCursor: reveal } as never }
    const { rerender } = renderHook(({ keyboard }) => usePhoneScreen({ ...p, mounted, phoneType: true, keyboard }), {
      initialProps: { keyboard: false },
    })
    expect(reveal).not.toHaveBeenCalled()
    rerender({ keyboard: true })
    expect(reveal).toHaveBeenCalledWith(p.box)
  })

  it('with no terminal mounted yet it scrolls the box to its bottom', () => {
    const p = parts()
    Object.defineProperty(p.box, 'scrollHeight', { value: 900 })
    const { rerender } = renderHook(({ keyboard }) => usePhoneScreen({ ...p, phoneType: true, keyboard }), {
      initialProps: { keyboard: false },
    })
    rerender({ keyboard: true })
    expect(p.box.scrollTop).toBe(900)
  })
})
