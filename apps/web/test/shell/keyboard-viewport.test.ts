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
  it('a mouse window shrunk by a keyboard-sized amount is not a keyboard', () => {
    const r = rig(852, 393, false)
    r.resizeTo(500)
    r.frames()
    expect(r.root.dataset.kb).toBeUndefined()
    r.off()
  })

  it('lifts the root to the final height on keyboardWillShow, before any resize', () => {
    const r = rig()
    r.show(336)
    expect(r.root.classList.contains('kb-lift')).toBe(true)
    expect(r.root.style.getPropertyValue('--kb-lift-h')).toBe('516px')
    expect(r.root.dataset.kb).toBeUndefined()
  })
  it('rotate with the keyboard up and back stays open', () => {
    const r = rig(852, 393)
    r.resizeTo(393, 852) // landscape, keyboard down
    r.frames()
    r.resizeTo(193, 852) // keyboard up in landscape
    r.frames()
    expect(r.root.dataset.kb).toBe('open')
    r.resizeTo(852, 393) // back to portrait, keyboard closed
    r.frames()
    expect(r.root.dataset.kb).toBeUndefined()
    r.resizeTo(516, 393) // keyboard up in portrait
    r.frames()
    expect(r.root.dataset.kb).toBe('open')
  })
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

describe('revealFocused', () => {
  // A scroller (500 px tall at y 0..500, 900 px of content) holding a field at the given rect.
  const rig = (tag: string, top: number, height: number, attrs: Record<string, string> = {}, margin = '0px') => {
    const wrap = document.createElement('div')
    wrap.style.overflowY = 'auto'
    Object.defineProperty(wrap, 'scrollHeight', { value: 900, configurable: true })
    Object.defineProperty(wrap, 'clientHeight', { value: 500, configurable: true })
    wrap.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500 }) as DOMRect
    const el = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
    el.style.scrollMarginBottom = margin
    el.getBoundingClientRect = () => ({ top, bottom: top + height, height }) as DOMRect
    wrap.append(el)
    document.body.append(wrap)
    el.focus()
    return { wrap, el }
  }
  it('scrolls the scroller (not the page) so a field below the fold ends above the bottom edge', () => {
    for (const [tag, attrs] of [
      ['input', {}],
      ['textarea', {}],
      ['select', {}],
      ['div', { contenteditable: 'true', tabindex: '0' }],
    ] as const) {
      const { wrap, el } = rig(tag, 600, 44, attrs)
      el.scrollIntoView = vi.fn()
      revealFocused()
      expect(wrap.scrollTop, tag).toBe(144) // 644 - 500
      expect(el.scrollIntoView, tag).not.toHaveBeenCalled()
      wrap.remove()
    }
  })
  it('leaves a field with no scroller above it alone (the composer): scrolling the page flashed the layout', () => {
    const el = document.createElement('textarea')
    document.body.append(el)
    el.scrollIntoView = vi.fn()
    el.focus()
    revealFocused()
    expect(el.scrollIntoView).not.toHaveBeenCalled()
    el.remove()
  })
})
