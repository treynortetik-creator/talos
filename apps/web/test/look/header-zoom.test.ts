// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startCrossfade } from '../../src/features/look/crossfade.ts'
import { createDom } from '../../src/features/look/domLayer.ts'
import {
  endHeaderZoom,
  inkKeyframes,
  startHeaderZoom,
  ZOOM_HOLD_MS,
  ZOOM_MAX_WIDTH,
  ZOOM_SCALE,
  ZOOM_SHRINK_MS,
  ZOOM_Z,
  zoomFrom,
  zoomKeyframes,
} from '../../src/features/look/headerZoom.ts'
import { captureSnapshot } from '../../src/features/look/snapshot.ts'

type Box = { x: number; y: number; w: number; h: number }

const copy = () => document.querySelector<HTMLElement>('[data-testid="look-title"]')
/** The word the copy shows (it holds the word twice, in its two inks). */
const word = () => copy()?.firstElementChild?.textContent ?? null
const VP = { w: 1000, h: 800 }
/** a header title 200 x 30 px at (60, 20) */
const BOX = { x: 60, y: 20, w: 200, h: 30 }

let runs: Array<{ el: Element; frames: Keyframe[]; options: KeyframeAnimationOptions; cancelled: boolean }> = []
function fakeAnimate() {
  runs = []
  Element.prototype.animate = function (this: Element, frames: Keyframe[], options: KeyframeAnimationOptions) {
    const run = { el: this, frames, options, cancelled: false }
    runs.push(run)
    return {
      cancel() {
        run.cancelled = true
      },
    } as unknown as Animation
  } as never
}

const boxed = (el: HTMLElement, b: Box) => {
  el.getBoundingClientRect = () =>
    ({ left: b.x, top: b.y, width: b.w, height: b.h, x: b.x, y: b.y, right: b.x + b.w, bottom: b.y + b.h }) as DOMRect
}

/** A screen with a header title, and another laid-out marked title before it in the page. */
function screen(name = 'Beta'): { root: HTMLElement; title: HTMLElement; other: HTMLElement } {
  document.body.innerHTML = `<div id="root"><h1 data-look-title id="o">Other</h1><header><h1 data-look-title id="t">${name}</h1></header></div>`
  const title = document.getElementById('t') as HTMLElement
  const other = document.getElementById('o') as HTMLElement
  boxed(title, BOX)
  boxed(other, { x: 500, y: 300, w: 80, h: 30 })
  return { root: document.getElementById('root') as HTMLElement, title, other }
}

afterEach(() => {
  endHeaderZoom()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('the header title zoom: where it starts and how it moves', () => {
  it('starts centred on the screen at three times the size', () => {
    const f = zoomFrom(BOX, VP)
    expect(f.scale).toBe(ZOOM_SCALE)
    expect(ZOOM_SCALE).toBe(3)
    // the title's centre moved onto the screen's centre
    expect(BOX.x + BOX.w / 2 + f.dx).toBe(VP.w / 2)
    expect(BOX.y + BOX.h / 2 + f.dy).toBe(VP.h / 2)
  })

  it('a long title starts smaller than three times, so the big name still fits the screen', () => {
    const f = zoomFrom({ ...BOX, w: 300 }, { w: 393, h: 852 })
    expect(f.scale).toBeLessThan(3)
    expect(300 * f.scale).toBeCloseTo(393 * ZOOM_MAX_WIDTH, 6)
    expect(zoomFrom({ ...BOX, w: 600 }, { w: 393, h: 852 }).scale).toBe(1) // never shrunk below its own size
  })

  it('holds big for a beat (~0.25 s), then shrinks fast into its own place (~0.3 s, ease-out): transform only', () => {
    expect(ZOOM_HOLD_MS).toBe(250)
    expect(ZOOM_SHRINK_MS).toBe(300)
    const k = zoomKeyframes(BOX, VP)
    expect(k).toHaveLength(3)
    expect(k[0]?.transform).toBe(k[1]?.transform) // held
    expect(k[1]?.offset).toBeCloseTo(250 / 550, 6)
    expect(k[1]?.easing).toMatch(/^cubic-bezier\(0\.16, 1,/) // an ease-out: fast at first, settling
    expect(k[2]).toMatchObject({ transform: 'none', offset: 1 })
    for (const f of k) for (const key of Object.keys(f)) expect(['transform', 'offset', 'easing']).toContain(key)
  })

  it("the two inks swap by opacity over the shrink: the big word's out, the landing word's in", () => {
    const out = inkKeyframes(false)
    const into = inkKeyframes(true)
    expect(out.map((f) => f.opacity)).toEqual([1, 1, 0])
    expect(into.map((f) => f.opacity)).toEqual([0, 0, 1])
    expect(out[1]?.offset).toBeCloseTo(250 / 550, 6) // held with the move, then swapped as it shrinks
    for (const f of [...out, ...into])
      for (const key of Object.keys(f)) expect(['opacity', 'offset', 'easing']).toContain(key)
  })
})

describe('the header title zoom: on the page', () => {
  it('the copy sits on the title box (padded for its halo), over the growing screen, takes no tap, is hidden from assistive tech', () => {
    fakeAnimate()
    const { root, title } = screen()
    startHeaderZoom(root, 'Beta', VP)
    const el = copy() as HTMLElement
    expect(word()).toBe('Beta')
    expect(el.getAttribute('aria-hidden')).toBe('true')
    expect(el.style.pointerEvents).toBe('none')
    expect(el.style.position).toBe('fixed')
    expect([el.style.width, el.style.height]).toEqual(['200px', '30px'])
    expect(el.style.left).toContain('60px')
    expect(el.style.top).toContain('20px')
    expect(el.style.padding).toBe('0.5em')
    expect(el.style.overflow).toBe('') // nothing clips the halo of a whole word
    expect(el.style.zIndex).toBe(ZOOM_Z)
    expect(Number(ZOOM_Z)).toBeGreaterThan(61) // the growing view is lifted to 61
    // the big word has the halo, the landing word none and starts unseen
    const [big, land] = [...el.children] as HTMLElement[]
    expect(big?.style.textShadow).toContain('.15em')
    expect(land?.style.textShadow).toBe('')
    expect(land?.style.opacity).toBe('0')
    // the real title is faded out meanwhile (not hidden: it stays in the accessibility tree), so it is never shown twice
    expect(title.style.opacity).toBe('0')
    expect(runs.map((r) => r.el)).toEqual([el, big, land])
    for (const r of runs) expect(r.options.duration).toBe(550)
    // transform and opacity only, on the compositor: no colour, shadow or layout property is animated
    for (const r of runs)
      for (const f of r.frames)
        for (const key of Object.keys(f)) expect(['transform', 'opacity', 'offset', 'easing']).toContain(key)
  })

  it('a title cut short with an ellipsis keeps its cut in the copy', () => {
    fakeAnimate()
    const { root, title } = screen('A rather long name')
    Object.defineProperty(title, 'scrollWidth', { value: 400 })
    Object.defineProperty(title, 'clientWidth', { value: 200 })
    startHeaderZoom(root, 'A rather long name', VP)
    for (const s of copy()?.children ?? []) expect((s as HTMLElement).style.textOverflow).toBe('ellipsis')
  })

  it('picks the laid-out title that reads the arriving name, not another marked title before it', () => {
    fakeAnimate()
    const { root, other } = screen('Gamma')
    startHeaderZoom(root, 'Gamma', VP)
    expect(word()).toBe('Gamma')
    expect(other.style.opacity).toBe('')
  })

  it('no laid-out title reads the name: the first laid-out one is zoomed', () => {
    fakeAnimate()
    const { root, other, title } = screen('Gamma')
    startHeaderZoom(root, 'Delta', VP)
    expect(word()).toBe('Other')
    expect(other.style.opacity).toBe('0')
    expect(title.style.opacity).toBe('')
  })

  it('a resize or rotation ends it: the box it would land on was measured before', () => {
    fakeAnimate()
    const { root, title } = screen()
    startHeaderZoom(root, 'Beta', VP)
    window.dispatchEvent(new Event('resize'))
    expect(copy()).toBeNull()
    expect(title.style.opacity).toBe('')
  })

  it('at its end the copy goes and the real title is back, by itself or when told', () => {
    vi.useFakeTimers()
    fakeAnimate()
    const { root, title } = screen()
    title.style.opacity = '0.9'
    startHeaderZoom(root, 'Beta', VP)
    vi.advanceTimersByTime(549)
    expect(copy()).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(copy()).toBeNull()
    expect(title.style.opacity).toBe('0.9') // its own value put back
    startHeaderZoom(root, 'Beta', VP)
    endHeaderZoom()
    expect(copy()).toBeNull()
    expect(runs.slice(3).every((r) => r.cancelled)).toBe(true)
  })

  it('one at a time: a new zoom ends the last one first', () => {
    fakeAnimate()
    const { root } = screen()
    startHeaderZoom(root, 'Beta', VP)
    startHeaderZoom(root, 'Beta', VP)
    expect(document.querySelectorAll('[data-testid="look-title"]')).toHaveLength(1)
    expect(runs[0]?.cancelled).toBe(true)
  })

  it("the phone's and the wide screen's headers both carry the name: the one laid out is zoomed", () => {
    fakeAnimate()
    const { root, title } = screen()
    const hidden = document.createElement('h1')
    hidden.dataset.lookTitle = ''
    hidden.textContent = 'Beta'
    root.prepend(hidden) // first in the page, but not laid out (a zero box)
    startHeaderZoom(root, 'Beta', VP)
    expect(title.style.opacity).toBe('0')
    expect(hidden.style.opacity).toBe('')
    expect(copy()?.style.left).toContain('60px')
  })

  it('a view with no marked title (home) or an unlaid one zooms nothing', () => {
    document.body.innerHTML = '<div id="root"><h1>Good morning</h1></div>'
    expect(startHeaderZoom(document.getElementById('root'), 'Talos', VP)).toBeNull()
    document.body.innerHTML = '<div id="root"><h1 data-look-title>Beta</h1></div>'
    expect(startHeaderZoom(document.getElementById('root'), 'Beta', VP)).toBeNull() // jsdom: a zero box
    expect(copy()).toBeNull()
  })
})

describe('the header title zoom: in a switch', () => {
  const dom = (root: HTMLElement, onTap = () => {}) =>
    createDom({
      doc: document,
      snapshot: captureSnapshot(root),
      view: () => root,
      viewport: () => VP,
      backdrop: () => '#000',
      title: 'Beta',
      onTap,
    })

  it('starts at the lift, not during the turn, and outlives the switch layer', () => {
    fakeAnimate()
    const { root } = screen()
    const d = dom(root)
    d.begin('amphora')
    expect(copy()).toBeNull()
    d.lift(400)
    expect(word()).toBe('Beta')
    d.end() // the switch is over 400 ms past the lift; the zoom runs on to 550
    expect(copy()).not.toBeNull()
  })

  it('a tap on the layer ends the zoom with the switch', () => {
    fakeAnimate()
    const { root, title } = screen()
    let tapped = 0
    const d = dom(root, () => tapped++)
    d.begin('amphora')
    d.lift(400)
    document.querySelector('[data-look-mode]')?.dispatchEvent(new Event('pointerup', { bubbles: true }))
    expect(tapped).toBe(1)
    expect(copy()).toBeNull()
    expect(title.style.opacity).toBe('')
  })

  it('a 3D switch that falls back to the crossfade before its lift still zooms its title, once', () => {
    fakeAnimate()
    const { root } = screen()
    const d = dom(root)
    d.begin('amphora')
    d.crossfade(150)
    d.lift(400)
    expect(document.querySelectorAll('[data-testid="look-title"]')).toHaveLength(1)
  })

  it('the short crossfade zooms the title too; under Reduce Motion (no view given) it is a plain crossfade', () => {
    fakeAnimate()
    const { root } = screen()
    const shot = captureSnapshot(root)
    const a = startCrossfade(document, shot, VP, 'Beta', root)
    expect(word()).toBe('Beta')
    a.end()
    endHeaderZoom()
    const b = startCrossfade(document, shot, VP, 'Beta', null)
    expect(copy()).toBeNull()
    b.end()
  })
})
