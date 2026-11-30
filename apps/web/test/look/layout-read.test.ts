// @vitest-environment jsdom
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { alphaOf, radiusPx, readLayout, shadowRings } from '../../src/features/look/layoutRead.ts'

// jsdom has no layout: every element and range answers with the box the test gives it
const boxes = new Map<Element, DOMRect>()
const rect = (x: number, y: number, w: number, h: number) =>
  ({ left: x, top: y, right: x + w, bottom: y + h, x, y, width: w, height: h, toJSON() {} }) as DOMRect
Element.prototype.getBoundingClientRect = function (this: Element) {
  return boxes.get(this) ?? rect(0, 0, 0, 0)
}
let lines: Record<string, DOMRect[]> = {}
Range.prototype.getClientRects = function (this: Range) {
  const text = this.toString().trim()
  return (lines[text] ?? []) as unknown as DOMRectList
}

afterEach(() => {
  document.body.innerHTML = ''
  boxes.clear()
  lines = {}
})

const vp = { w: 800, h: 600 }

describe('reading the real layout', () => {
  it('reads boxes with a background and the text lines with their font and colour', () => {
    document.body.innerHTML = `<div id="root" style="background:rgb(20,17,16);color:rgb(243,230,207);font:600 20px monospace">
      <p id="p">Hello there</p></div>`
    const root = document.getElementById('root') as HTMLElement
    boxes.set(root, rect(0, 0, 800, 600))
    boxes.set(document.getElementById('p') as Element, rect(40, 100, 300, 24))
    lines['Hello there'] = [rect(40, 100, 120, 24)]
    const d = readLayout(root, vp)
    expect(d).not.toBeNull()
    const fill = d?.ops.find((o) => o.k === 'fill')
    expect(fill).toMatchObject({ x: 0, y: 0, w: 800, h: 600, color: 'rgb(20, 17, 16)' })
    const text = d?.ops.find((o) => o.k === 'text')
    expect(text).toMatchObject({ text: 'Hello there', x: 40, w: 120, color: 'rgb(243, 230, 207)' })
    expect(text?.k === 'text' && text.font).toContain('20px')
  })

  it('splits a wrapped paragraph into the lines the page really made', () => {
    document.body.innerHTML = '<div id="root"><p id="p">alpha beta gamma delta</p></div>'
    const root = document.getElementById('root') as HTMLElement
    boxes.set(root, rect(0, 0, 800, 600))
    boxes.set(document.getElementById('p') as Element, rect(10, 10, 100, 40))
    lines['alpha beta gamma delta'] = [rect(10, 10, 90, 20), rect(10, 30, 90, 20)]
    lines.alpha = [rect(10, 10, 40, 20)]
    lines.beta = [rect(55, 10, 35, 20)]
    lines.gamma = [rect(10, 30, 45, 20)]
    lines.delta = [rect(60, 30, 40, 20)]
    const d = readLayout(root, vp)
    expect(d?.ops.filter((o) => o.k === 'text').map((o) => (o.k === 'text' ? o.text : ''))).toEqual([
      'alpha beta',
      'gamma delta',
    ])
  })

  it('leaves out what the owner cannot see: hidden, transparent, off screen, clipped away', () => {
    document.body.innerHTML = `<div id="root"><p id="a" style="display:none">gone</p><p id="b" style="visibility:hidden">hidden</p>
      <p id="c" style="opacity:0">clear</p><p id="d">below</p><div id="e" style="overflow-x:hidden;overflow-y:hidden"><p id="f">clipped</p></div><p id="g">seen</p></div>`
    const root = document.getElementById('root') as HTMLElement
    boxes.set(root, rect(0, 0, 800, 600))
    for (const id of ['a', 'b', 'c']) boxes.set(document.getElementById(id) as Element, rect(0, 0, 100, 20))
    boxes.set(document.getElementById('d') as Element, rect(0, 900, 100, 20))
    boxes.set(document.getElementById('e') as Element, rect(0, 200, 100, 20))
    boxes.set(document.getElementById('f') as Element, rect(0, 400, 100, 20))
    boxes.set(document.getElementById('g') as Element, rect(0, 50, 100, 20))
    lines.gone = lines.hidden = lines.clear = [rect(0, 0, 50, 20)]
    lines.below = [rect(0, 900, 50, 20)]
    lines.clipped = [rect(0, 400, 50, 20)]
    lines.seen = [rect(0, 50, 50, 20)]
    const texts = readLayout(root, vp)?.ops.flatMap((o) => (o.k === 'text' ? [o.text] : []))
    expect(texts).toEqual(['seen'])
  })

  it('gives nothing when there is no text to read yet, so the caller falls back', () => {
    document.body.innerHTML = '<div id="root"></div>'
    const root = document.getElementById('root') as HTMLElement
    boxes.set(root, rect(0, 0, 800, 600))
    expect(readLayout(root, vp)).toBeNull()
    expect(readLayout(null, vp)).toBeNull()
  })

  it('reads alpha from a colour', () => {
    expect(alphaOf('rgb(1, 2, 3)')).toBe(1)
    expect(alphaOf('rgba(1, 2, 3, 0.25)')).toBe(0.25)
    expect(alphaOf('rgba(0, 0, 0, 0)')).toBe(0)
    expect(alphaOf('transparent')).toBe(0)
  })

  it('gives a border as one stroke with its rounded corners, and a percent radius in px', () => {
    document.body.innerHTML =
      '<div id="root"><div id="box" style="border:2px solid rgb(10,20,30);border-top-left-radius:50%;width:80px;height:60px">x</div></div>'
    const root = document.getElementById('root') as HTMLElement
    boxes.set(root, rect(0, 0, 800, 600))
    boxes.set(document.getElementById('box') as Element, rect(10, 10, 80, 60))
    lines.x = [rect(20, 20, 8, 12)]
    const stroke = readLayout(root, vp)?.ops.find((o) => o.k === 'stroke')
    expect(stroke).toMatchObject({ x: 10, y: 10, w: 80, h: 60, width: 2, r: 30, color: 'rgb(10, 20, 30)' })
    expect(radiusPx('50%', 100, 60)).toBe(30)
    expect(radiusPx('12px', 100, 60)).toBe(12)
    expect(radiusPx('', 100, 60)).toBe(0)
  })

  it('turns an inline icon into a picture through a data: URL, with the page colour written in, and draws no wrong shape when there is none', async () => {
    document.body.innerHTML =
      '<div id="root"><p id="p">hi</p><svg id="ic" viewBox="0 0 10 10" style="color:rgb(1,2,3)"><path d="M0 0L10 10" stroke="currentColor"/></svg></div>'
    const root = document.getElementById('root') as HTMLElement
    boxes.set(root, rect(0, 0, 800, 600))
    boxes.set(document.getElementById('p') as Element, rect(0, 0, 100, 20))
    boxes.set(document.getElementById('ic') as Element, rect(50, 50, 20, 20))
    lines.hi = [rect(0, 0, 10, 20)]
    const d = readLayout(root, vp)
    const pic = d?.ops.find((o) => o.k === 'img')
    expect(pic).toMatchObject({ x: 50, y: 50, w: 20, h: 20 })
    const src = pic?.k === 'img' ? (pic.el as HTMLImageElement).src : ''
    expect(src.startsWith('data:image/svg+xml')).toBe(true)
    expect(decodeURIComponent(src)).toMatch(/color:\s*rgb\(1,\s*2,\s*3\)/)
    await expect(d?.ready).resolves.toBeDefined()
  })

  it("draws a medallion's inset rings (spread only), the last listed first so the first sits on top, and skips blurred shadows", () => {
    const rings = shadowRings(
      'rgb(20, 17, 16) 0px 0px 0px 3px inset, rgb(217, 105, 43) 0px 0px 0px 6px inset, rgb(243, 230, 207) 0px 0px 0px 7.5px inset',
      { x: 0, y: 0, w: 100, h: 100 },
      50,
      1,
    )
    expect(rings.map((r) => (r.k === 'stroke' ? r.width : 0))).toEqual([7.5, 6, 3])
    expect(rings.map((r) => (r.k === 'stroke' ? r.color : ''))).toEqual([
      'rgb(243, 230, 207)',
      'rgb(217, 105, 43)',
      'rgb(20, 17, 16)',
    ])
    expect(shadowRings('rgba(0, 0, 0, 0.3) 0px 4px 12px 0px', { x: 0, y: 0, w: 10, h: 10 }, 0, 1)).toEqual([])
    expect(shadowRings('none', { x: 0, y: 0, w: 10, h: 10 }, 0, 1)).toEqual([])
    const out = shadowRings('rgb(1, 2, 3) 0px 0px 0px 3px', { x: 10, y: 10, w: 20, h: 20 }, 10, 1)
    expect(out[0]).toMatchObject({ x: 7, y: 7, w: 26, h: 26, r: 13, width: 3 })
  })

  it('on a long thread reads only what is on screen, and quickly', () => {
    const rows = 2000
    document.body.innerHTML = `<div id="root">${Array.from({ length: rows }, (_, i) => `<div class="row" data-i="${i}"><p>message number ${i} with some words in it</p></div>`).join('')}</div>`
    const root = document.getElementById('root') as HTMLElement
    boxes.set(root, rect(0, 0, 800, 600))
    let rangeReads = 0
    let styleReads = 0
    const realStyle = window.getComputedStyle.bind(window)
    window.getComputedStyle = ((el: Element) => {
      styleReads++
      return realStyle(el)
    }) as typeof window.getComputedStyle
    const rowEls = [...document.querySelectorAll<HTMLElement>('.row')]
    rowEls.forEach((row, i) => {
      boxes.set(row, rect(0, i * 40, 800, 40))
      boxes.set(row.firstElementChild as Element, rect(0, i * 40, 800, 20))
      lines[`message number ${i} with some words in it`] = [rect(10, i * 40, 300, 20)]
    })
    const realRects = Range.prototype.getClientRects
    Range.prototype.getClientRects = function (this: Range) {
      rangeReads++
      return realRects.call(this)
    }
    try {
      const start = performance.now()
      const d = readLayout(root, vp)
      const took = performance.now() - start
      const texts = d?.ops.filter((o) => o.k === 'text') ?? []
      console.log(
        `long thread: ${rows} rows read in ${took.toFixed(1)} ms; ${texts.length} lines, ${rangeReads} range reads, ${styleReads} style reads`,
      )
      expect(texts.length).toBe(15) // 600 px of 40 px rows
      expect(texts[0]).toMatchObject({ text: 'message number 0 with some words in it' })
      expect(rangeReads).toBeLessThan(40) // not one per row
      expect(styleReads).toBeLessThan(60) // the rows below the screen are never styled
      expect(took).toBeLessThan(t(500))
    } finally {
      Range.prototype.getClientRects = realRects
      window.getComputedStyle = realStyle
    }
  })
})
