// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDom } from '../../src/features/look/domLayer.ts'
import { LAYER_TEST_ID } from '../../src/features/look/layer.ts'
import { captureSnapshot } from '../../src/features/look/snapshot.ts'

const vp = { w: 1000, h: 800 }
const layers = () => document.querySelectorAll(`[data-testid="${LAYER_TEST_ID}"]`)

function page() {
  document.body.innerHTML = `
    <div class="app-root" id="root" style="--x:1" data-testid="shell">
      <nav><a data-testid="thread-row-beta" id="nav-beta" href="/t/beta">Beta</a></nav>
      <main id="main"><div id="scroller" data-testid="scroller">long</div><iframe src="/page"></iframe>
      <video src="/a.mp4" autoplay></video><input autofocus /></main>
    </div>`
  return document.getElementById('root') as HTMLElement
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('the layer over the app', () => {
  it('appears, is hidden from assistive tech, and is gone after end() with the real view as it was', () => {
    const root = page()
    const dom = createDom({
      doc: document,
      snapshot: captureSnapshot(root),
      view: () => root,
      viewport: () => vp,
      backdrop: () => '#0b0b0c',
    })
    dom.begin('amphora')
    const layer = layers()[0] as HTMLElement
    expect(layers()).toHaveLength(1)
    // the layer catches taps during the switch (see below); it is still not for assistive tech
    expect(layer.style.pointerEvents).toBe('auto')
    expect(layer.getAttribute('aria-hidden')).toBe('true')
    expect(layer.dataset.lookMode).toBe('amphora')
    const canvas = document.createElement('canvas')
    dom.attachStage(canvas)
    expect(layer.firstChild).toBe(canvas) // under the picture
    dom.arrive({ x: 100, y: 100, w: 300, h: 200 }, 350)
    expect(root.style.zIndex).toBe('61')
    dom.end()
    expect(layers()).toHaveLength(0)
    expect(document.querySelector('canvas')).toBeNull()
    expect(root.style.zIndex).toBe('')
    expect(root.style.transformOrigin).toBe('')
    expect(root.style.willChange).toBe('')
    dom.end() // safe twice
  })
})

describe('taps during the switch', () => {
  const made = () => {
    const root = page()
    const taps = vi.fn()
    const dom = createDom({
      doc: document,
      snapshot: captureSnapshot(root),
      view: () => root,
      viewport: () => vp,
      backdrop: () => '#000',
      onTap: taps,
    })
    dom.begin('amphora')
    return { root, taps, dom, layer: layers()[0] as HTMLElement }
  }

  // jsdom has no hit-testing: elementFromPoint is stubbed to say what is under the tap once the switch has ended.
  const under = (el: Element | null) => {
    document.elementFromPoint = () => el
  }
  const up = (target: Element, type = 'pointerup') =>
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 300, clientY: 700 }))

  it('a tap on the layer that lands over the message box ends the switch and puts the caret in the box (#1790)', () => {
    vi.useFakeTimers()
    const { root, layer, taps } = made()
    const box = document.createElement('textarea')
    root.appendChild(box)
    under(box)
    up(layer)
    expect(taps).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(box)
    box.value = 'hello'
    expect(box.value).toBe('hello') // typing now goes to the box
    vi.advanceTimersByTime(400) // the tap's swallow window closes
  })

  // #1894: the page is busy during a switch, and a key can reach it before the release of the click made just before it.
  const press = (el: Element) => el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))
  const key = (k: string, init: KeyboardEventInit = {}) =>
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }),
    )
  const boxIn = (root: HTMLElement) => {
    const box = document.createElement('textarea')
    root.appendChild(box)
    under(box)
    return box
  }

  it('a letter typed before the click on the message box is released lands in the box, once (#1894)', () => {
    vi.useFakeTimers()
    const { root, layer } = made()
    const box = boxIn(root)
    const input = vi.fn()
    box.addEventListener('input', input)
    press(layer)
    key('h')
    key('a')
    expect(box.value).toBe('')
    up(layer)
    expect(document.activeElement).toBe(box)
    expect(box.value).toBe('ha')
    expect(box.selectionStart).toBe(2) // the next letter goes after them
    expect(input).toHaveBeenCalledTimes(1) // the composer's own draft update runs
    key('l') // the box has focus now: the browser types this one itself
    vi.advanceTimersByTime(3000)
    expect(box.value).toBe('ha')
  })

  it('a tap over a button still only ends the switch: the button is not pressed or focused', () => {
    vi.useFakeTimers()
    const { root, layer, taps } = made()
    const button = document.createElement('button')
    root.appendChild(button)
    under(button)
    up(layer)
    expect(taps).toHaveBeenCalledTimes(1)
    expect(document.activeElement).not.toBe(button)
    vi.advanceTimersByTime(400)
  })

  it('a mouse tap on the layer: its click, arriving after the layer is gone, does not land on the page', () => {
    vi.useFakeTimers()
    const { layer, root } = made()
    const pressed = vi.fn()
    root.addEventListener('click', pressed)
    layer.dispatchEvent(new Event('pointerup', { bubbles: true, cancelable: true }))
    layer.remove()
    root.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))
    expect(pressed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(400)
    root.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))
    expect(pressed).toHaveBeenCalledTimes(1)
  })
})
