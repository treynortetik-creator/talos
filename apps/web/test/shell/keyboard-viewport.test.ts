// The on-screen keyboard rules (src/lib/keyboardViewport.ts): native resize, layout-derived flag, lift, reveal.
import { describe, expect, it, vi } from 'vitest'
import { installKeyboardLayout, revealFocused } from '../../src/lib/keyboardViewport.ts'

// A root with a settable clientHeight and a window that records listeners; rAF runs on demand.
function rig(height = 852, width = 393, touch = true) {
  const root = document.createElement('html')
  let h = height
  Object.defineProperty(root, 'clientHeight', { get: () => h })
  const target = new EventTarget() as EventTarget & { innerWidth: number }
  target.innerWidth = width
  const queue: Array<() => void> = []
  const raf = (cb: () => void) => queue.push(cb)
  const frames = (n = 2) => {
    for (let i = 0; i < n; i++) for (const cb of queue.splice(0)) cb()
  }
  const off = installKeyboardLayout(root, target as unknown as Window, document, raf, () => touch)
  const show = (px: number) => {
    const e = new Event('keyboardWillShow') as Event & { keyboardHeight: number }
    e.keyboardHeight = px
    target.dispatchEvent(e)
  }
  const resizeTo = (nh: number, nw = target.innerWidth) => {
    h = nh
    target.innerWidth = nw
    target.dispatchEvent(new Event('resize'))
  }
  return { root, target, show, hide: () => target.dispatchEvent(new Event('keyboardWillHide')), resizeTo, frames, off }
}

describe('installKeyboardLayout', () => {
  it('a real dismissal in the new orientation clears the flag (willHide, then the grow-back), and later cycles work', () => {
    const r = rig(852, 393)
    try {
      r.show(336)
      r.resizeTo(516, 393)
      r.frames()
      r.resizeTo(193, 852) // first landscape, keyboard up
      r.frames()
      expect(r.root.dataset.kb).toBe('open')
      r.hide()
      r.resizeTo(393, 852) // dismissed: keyboardWillHide, then the grow-back
      r.frames()
      expect(r.root.dataset.kb).toBeUndefined()
      r.resizeTo(193, 852) // opened again in landscape
      r.frames()
      expect(r.root.dataset.kb).toBe('open')
      r.hide()
      r.resizeTo(393, 852)
      r.frames()
      expect(r.root.dataset.kb).toBeUndefined()
    } finally {
      r.off()
    }
  })
})

it('scrolls the scroller (not the page) so a field below the fold ends above the keyboard', () => {
  for (const tag of ['input', 'textarea', 'select', 'div']) {
    const wrap = document.createElement('div')
    wrap.style.overflowY = 'auto'
    Object.defineProperties(wrap, { scrollHeight: { value: 900 }, clientHeight: { value: 500 } })
    wrap.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500 }) as DOMRect
    const el = document.createElement(tag)
    if (tag === 'div')
      for (const [k, v] of [
        ['contenteditable', 'true'],
        ['tabindex', '0'],
      ] as const)
        el.setAttribute(k, v)
    el.style.scrollMarginBottom = '0px'
    el.getBoundingClientRect = () => ({ top: 600, bottom: 644, height: 44 }) as DOMRect
    el.scrollIntoView = vi.fn()
    wrap.append(el)
    document.body.append(wrap)
    el.focus()
    revealFocused()
    expect(wrap.scrollTop, tag).toBe(144) // 644 - 500
    expect(el.scrollIntoView, tag).not.toHaveBeenCalled()
    wrap.remove()
  }
})
