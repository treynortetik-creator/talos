// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CROSSFADE_MS, startCrossfade } from '../../src/features/look/crossfade.ts'
import { createDom } from '../../src/features/look/domLayer.ts'
import { LAYER_TEST_ID } from '../../src/features/look/layer.ts'
import { captureSnapshot, UNNAMED } from '../../src/features/look/snapshot.ts'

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

describe('the picture of the old view', () => {
  it('has no media addresses: a copy of a video cannot start a load', () => {
    document.body.innerHTML =
      '<div class="app-root" id="root"><video><source src="/a.webm"><source src="/a.mov"></video><audio><source src="/b.mp3"></audio></div>'
    const { node } = captureSnapshot(document.getElementById('root') as HTMLElement)
    // each <source> keeps its place (scroll places are found by position) but has no address
    expect(node.querySelectorAll('source')).toHaveLength(3)
    for (const src of node.querySelectorAll('source')) expect(src.hasAttribute('src')).toBe(false)
    expect(node.querySelector('video')).not.toBeNull()
  })

  it('is a harmless copy: no ids or test ids to be mistaken for the real view, nothing that loads or plays, hidden from assistive tech', () => {
    const root = page()
    const { node } = captureSnapshot(root)
    expect(node.id).toBe('')
    expect(node.querySelector('[id]')).toBeNull()
    expect(node.querySelector('[data-testid]')).toBeNull()
    expect(node.querySelector('iframe')).toBeNull()
    expect(node.querySelector('video')?.hasAttribute('src')).toBe(false)
    expect(node.querySelector('video')?.hasAttribute('autoplay')).toBe(false)
    expect(node.querySelector('input')?.hasAttribute('autofocus')).toBe(false)
    expect(node.getAttribute('aria-hidden')).toBe('true')
    expect(node.hasAttribute('inert')).toBe(true)
    expect(node.getAttribute('style')).toContain('--x')
    // the real view is untouched
    expect(root.querySelector('#nav-beta')).not.toBeNull()
    expect(root.querySelector('iframe')).not.toBeNull()
  })

  it('answers to no name: no label, description, placeholder, title, alt, name or for, and its labels are plain spans', () => {
    document.body.innerHTML = `
      <div class="app-root" id="root">
        <label for="box" class="lbl">Message <textarea id="box" name="m" aria-label="Message" placeholder="Message Talos"
          aria-describedby="hint" title="Type here"></textarea></label>
        <button aria-label="Jump to latest" aria-labelledby="x">v</button><img alt="robot" src="data:," /><p aria-description="d">ok</p>
        <div id="hint">hint</div>
      </div>`
    const root = document.getElementById('root') as HTMLElement
    const { node } = captureSnapshot(root)
    for (const el of [node, ...node.querySelectorAll('*')])
      for (const name of UNNAMED) expect(el.hasAttribute(name), `${el.tagName} ${name}`).toBe(false)
    expect(node.querySelector('label')).toBeNull()
    const span = node.querySelector('span.lbl') as HTMLElement // the label's look kept, its text and its control inside
    expect(span.textContent).toContain('Message')
    expect(span.querySelector('textarea')).not.toBeNull()
    expect(node.textContent).toContain('ok') // what the picture shows is all there
    // the real view is untouched
    expect(root.querySelector('label')?.getAttribute('for')).toBe('box')
    expect(root.querySelector('textarea')?.getAttribute('aria-label')).toBe('Message')
  })

  it("an empty box still shows its placeholder's words in the picture, as its value, in the placeholder's colour", () => {
    document.body.innerHTML =
      '<div class="app-root" id="root"><textarea placeholder="Message Talos"></textarea><input placeholder="Search" value="typed" /></div>'
    const root = document.getElementById('root') as HTMLElement
    const { node } = captureSnapshot(root)
    const [box, search] = [node.querySelector('textarea'), node.querySelector('input')] as [
      HTMLTextAreaElement,
      HTMLInputElement,
    ]
    expect(box.value).toBe('Message Talos')
    expect(box.hasAttribute('placeholder')).toBe(false)
    expect(box.style.color).not.toBe('')
    expect(search.value).toBe('typed') // a box with words in it keeps them
  })

  it('frames and media keep their places (as a div with the same children, a source with no address): scroll places hold', () => {
    document.body.innerHTML =
      '<div class="app-root" id="root"><object><p>fallback</p></object><video><source src="/a.webm"></video><div id="s">long</div></div>'
    const root = document.getElementById('root') as HTMLElement
    Object.defineProperty(root.querySelector('#s') as HTMLElement, 'scrollTop', { value: 30, configurable: true })
    const snap = captureSnapshot(root)
    const all = snap.node.querySelectorAll('*')
    expect(all).toHaveLength(root.querySelectorAll('*').length)
    expect(snap.scrolls).toHaveLength(1)
    const at = (snap.scrolls[0] as { index: number }).index
    expect((all[at] as HTMLElement).textContent).toBe('long')
  })

  it('a label made a span keeps the order of everything after it, so scroll places land on the same elements', () => {
    document.body.innerHTML = '<div class="app-root" id="root"><label>a</label><div id="s">long</div></div>'
    const root = document.getElementById('root') as HTMLElement
    Object.defineProperty(root.querySelector('#s') as HTMLElement, 'scrollTop', { value: 40, configurable: true })
    const snap = captureSnapshot(root)
    expect(snap.scrolls).toEqual([{ index: 1, top: 40, left: 0 }])
    expect((snap.node.querySelectorAll('*')[1] as HTMLElement).textContent).toBe('long')
  })

  it('remembers where each scroll place was and puts it back in the copy', () => {
    const root = page()
    const scroller = root.querySelector('#scroller') as HTMLElement
    Object.defineProperty(scroller, 'scrollTop', { value: 120, configurable: true })
    const snap = captureSnapshot(root)
    expect(snap.scrolls).toEqual([{ index: 3, top: 120, left: 0 }])
  })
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

  it('works where the browser has no Web Animations (the old view still ends up in its panel)', () => {
    const root = page()
    const dom = createDom({
      doc: document,
      snapshot: captureSnapshot(root),
      view: () => root,
      viewport: () => vp,
      backdrop: () => '#000',
    })
    dom.begin('amphora')
    dom.leave({ x: 250, y: 200, w: 500, h: 400 }, 350)
    const picture = (layers()[0] as HTMLElement).querySelector('.app-root') as HTMLElement
    expect(picture.style.transform).toBe('translate(250px, 200px) scale(0.5, 0.5)')
    dom.end()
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

  it('a tap on the layer jumps the switch to its end, and is not passed on to the page beneath', () => {
    const { taps, layer } = made()
    const seen: string[] = []
    for (const t of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend'])
      document.addEventListener(t, () => seen.push(t))
    layer.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
    layer.dispatchEvent(new Event('mousedown', { bubbles: true, cancelable: true }))
    const up = new Event('pointerup', { bubbles: true, cancelable: true })
    layer.dispatchEvent(up)
    const click = new Event('click', { bubbles: true, cancelable: true })
    layer.dispatchEvent(click)
    expect(taps).toHaveBeenCalledTimes(1)
    expect(seen).toEqual([]) // nothing got through to the document, so nothing under the layer saw a tap
    expect(click.defaultPrevented).toBe(true)
  })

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

  it('the same tap on the growing live view focuses the box too', () => {
    vi.useFakeTimers()
    const { root, dom } = made()
    const box = document.createElement('textarea')
    root.appendChild(box)
    dom.arrive({ x: 100, y: 100, w: 300, h: 200 }, 280)
    under(box)
    up(box)
    expect(document.activeElement).toBe(box)
    dom.end()
    vi.advanceTimersByTime(400)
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

  it('the live screen, while it grows, takes no tap either: the layer under it does', () => {
    const { root, dom } = made()
    dom.arrive({ x: 100, y: 100, w: 300, h: 200 }, 280)
    expect(root.style.pointerEvents).toBe('none')
    dom.end()
    expect(root.style.pointerEvents).toBe('')
  })

  it('a button in the growing view that sets pointer-events back on still takes no tap: the tap ends the switch instead', () => {
    vi.useFakeTimers()
    const { root, dom, taps } = made()
    const button = document.createElement('button')
    button.style.pointerEvents = 'auto' // like the timeline's floating buttons
    const pressed = vi.fn()
    button.addEventListener('click', pressed)
    button.addEventListener('pointerdown', pressed)
    root.appendChild(button)
    dom.arrive({ x: 100, y: 100, w: 300, h: 200 }, 280)
    const fire = (type: string) => {
      const e = new Event(type, { bubbles: true, cancelable: true })
      button.dispatchEvent(e)
      return e
    }
    fire('pointerdown')
    fire('pointerup') // ends the switch, as a tap on the layer does
    expect(taps).toHaveBeenCalledTimes(1)
    dom.end() // the controller ends the switch on that tap
    const click = fire('click') // the rest of the same tap arrives after the end
    expect(click.defaultPrevented).toBe(true)
    expect(pressed).not.toHaveBeenCalled()
    fire('click') // a NEW tap later is the live view's again
    expect(pressed).toHaveBeenCalledTimes(1)
  })

  it("without a skipping tap, ending the switch leaves no listener behind (the next tap is the page's at once)", () => {
    const { root, dom } = made()
    const button = document.createElement('button')
    const pressed = vi.fn()
    button.addEventListener('click', pressed)
    root.appendChild(button)
    dom.arrive({ x: 100, y: 100, w: 300, h: 200 }, 280)
    dom.end()
    button.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))
    expect(pressed).toHaveBeenCalledTimes(1)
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

  it('while the live view overshoots, the page cannot scroll sideways; the page is as it was after', () => {
    const { dom } = made()
    document.documentElement.style.overflowX = ''
    dom.arrive({ x: 100, y: 100, w: 300, h: 200 }, 280)
    expect(document.documentElement.style.overflowX).toBe('clip')
    dom.end()
    expect(document.documentElement.style.overflowX).toBe('')
  })

  it('the crossfade layer lets taps through (it is gone in a moment)', () => {
    vi.useFakeTimers()
    const root = page()
    startCrossfade(document, captureSnapshot(root), vp)
    expect((layers()[0] as HTMLElement).style.pointerEvents).toBe('none')
  })
})

describe('the live view taking over', () => {
  it('is solid from its first frame at the panel (a hard swap, no fade that would show the panel under it) and ends at rest', () => {
    const root = page()
    const frames: Keyframe[][] = []
    ;(root as unknown as { animate: (k: Keyframe[]) => unknown }).animate = (k) => {
      frames.push(k)
      return { cancel() {} }
    }
    const dom = createDom({
      doc: document,
      snapshot: null,
      view: () => root,
      viewport: () => vp,
      backdrop: () => '#000',
    })
    dom.begin('amphora')
    dom.arrive({ x: 100, y: 100, w: 300, h: 200 }, 350)
    const k = frames[0] as Keyframe[]
    expect(k.length).toBe(3)
    for (const f of k) expect(f.opacity).toBeUndefined()
    expect(k[0]?.transform).toBe('translate(100px, 100px) scale(0.3, 0.25)')
    expect(String(k[1]?.transform)).toContain('scale(1.04)')
    expect(k[2]?.transform).toBe('none')
    dom.end()
  })
})

describe('the crossfade', () => {
  it('lays the old view over the new one, then is gone by itself, leaving nothing', () => {
    vi.useFakeTimers()
    const root = page()
    const fade = startCrossfade(document, captureSnapshot(root), vp)
    expect(layers()).toHaveLength(1)
    expect((layers()[0] as HTMLElement).dataset.lookMode).toBe('crossfade')
    vi.advanceTimersByTime(CROSSFADE_MS + 100)
    expect(layers()).toHaveLength(0)
    fade.end()
  })
})
