// @vitest-environment jsdom
// The one Escape and IME rule for search boxes (src/ui/keys.ts): Esc with text clears; Esc when empty closes, once; a held,
// modified or input-method Esc never closes; Enter during an input-method choice never submits.
import { describe, expect, it, vi } from 'vitest'
import { keepEscapeInBox, searchBoxKeys } from '../../src/ui/keys.ts'

function fake(o: Record<string, unknown>) {
  const e = {
    key: 'Escape',
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...o,
  }
  const nativeEvent = { isComposing: o.isComposing, keyCode: o.keyCode }
  return Object.assign(e, { nativeEvent }) as never as Parameters<ReturnType<typeof searchBoxKeys>>[0] & typeof e
}

describe('searchBoxKeys', () => {
  const setup = (value: string, withClose = true, withEnter = true) => {
    const onClear = vi.fn()
    const onClose = vi.fn()
    const onEnter = vi.fn()
    const on = searchBoxKeys({
      value,
      onClear,
      ...(withClose ? { onClose } : {}),
      ...(withEnter ? { onEnter } : {}),
    })
    return { on, onClear, onClose, onEnter }
  }
  it('Esc with text clears once, does not close, and consumes the key', () => {
    const { on, onClear, onClose } = setup('abc')
    const e = fake({})
    on(e)
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(e.preventDefault).toHaveBeenCalled()
    expect(e.stopPropagation).toHaveBeenCalled()
  })
  it('Esc when empty closes once', () => {
    const { on, onClear, onClose } = setup('')
    const e = fake({})
    on(e)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClear).not.toHaveBeenCalled()
    expect(e.stopPropagation).toHaveBeenCalled()
  })
  it('a repeat is consumed and does nothing', () => {
    for (const v of ['abc', '']) {
      const { on, onClear, onClose } = setup(v)
      const e = fake({ repeat: true })
      on(e)
      expect(onClear).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      expect(e.preventDefault).toHaveBeenCalled()
      expect(e.stopPropagation).toHaveBeenCalled()
    }
  })
  it('an input-method Esc touches nothing (the input method owns it)', () => {
    for (const o of [{ isComposing: true }, { keyCode: 229 }]) {
      const { on, onClear, onClose } = setup('abc')
      const e = fake(o)
      on(e)
      expect(onClear).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      expect(e.preventDefault).not.toHaveBeenCalled()
      expect(e.stopPropagation).not.toHaveBeenCalled()
    }
  })
  it('Enter runs onEnter once; during an input-method choice or as a repeat it runs nothing', () => {
    const plain = setup('abc')
    plain.on(fake({ key: 'Enter' }))
    expect(plain.onEnter).toHaveBeenCalledTimes(1)
    for (const o of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
      const s = setup('abc')
      const e = fake({ key: 'Enter', ...o })
      s.on(e)
      expect(s.onEnter).not.toHaveBeenCalled()
    }
  })
})

describe('keepEscapeInBox (Radix onEscapeKeyDown)', () => {
  it('stops the dismissal when Esc came from a marked box, and only then', () => {
    document.body.innerHTML = '<div id="in" data-escape-box=""><input id="a"></div><input id="b">'
    const mk = (id: string) => {
      const ev = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
      Object.defineProperty(ev, 'target', { value: document.getElementById(id) })
      return ev
    }
    const inside = mk('a')
    keepEscapeInBox(inside)
    expect(inside.defaultPrevented).toBe(true)
    const outside = mk('b')
    keepEscapeInBox(outside)
    expect(outside.defaultPrevented).toBe(false)
  })
})
