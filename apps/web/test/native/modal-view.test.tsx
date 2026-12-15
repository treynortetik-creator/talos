// @vitest-environment jsdom
// modal_view: the page tells the Mac app where an open modal sheet is, so the desktop companion keeps off its buttons (issue 1535).
// Geometry only; sent when it changes; null when the last sheet closes; never from a page without the Mac app's `modal-view` feature.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sent: Array<{ type: string; rect: unknown }> = []
let features: string[] = ['modal-view']
let shellReady: (() => void) | null = null
vi.mock('../../src/lib/native/shell.ts', () => ({
  getShell: () => ({ kind: 'desktop', bridge: { send: (m: { type: string; rect: unknown }) => sent.push(m) } }),
  shellFeatures: () => features,
}))
vi.mock('../../src/features/native/shellReady.ts', () => ({
  onShellReady: (cb: () => void) => {
    shellReady = cb
    return () => {
      shellReady = null
    }
  },
}))

const { watchModalView } = await import('../../src/lib/native/modalView.ts')

const frame = () => new Promise((r) => requestAnimationFrame(() => r(undefined)))
const rects = new WeakMap<Element, { left: number; top: number; width: number; height: number }>()
const sheet = (attrs: Record<string, string>, r = { left: 380.4, top: 120, width: 520, height: 420 }) => {
  const el = document.createElement('div')
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  rects.set(el, r)
  document.body.appendChild(el)
  return el
}

const composer = (r = { left: 272, top: 548, width: 736, height: 118 }) => {
  const root = document.createElement('div')
  root.setAttribute('data-testid', 'composer')
  const card = document.createElement('div')
  card.className = 'composer-card'
  rects.set(card, r)
  root.appendChild(card)
  document.body.appendChild(root)
  return root
}

describe('watchModalView', () => {
  let stop = () => {}
  beforeEach(() => {
    sent.length = 0
    features = ['modal-view']
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const r = rects.get(this) ?? { left: 0, top: 0, width: 0, height: 0 }
      return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => ({}) }
    })
  })
  afterEach(() => {
    stop()
    document.body.replaceChildren()
    vi.restoreAllMocks()
  })

  it('sends the sheet rectangle when a modal opens, and null when it closes', async () => {
    stop = watchModalView()
    const el = sheet({ role: 'dialog', 'data-state': 'open' })
    await frame()
    expect(sent.at(-1)).toEqual({ type: 'modal_view', rect: { x: 380, y: 120, width: 520, height: 420 } })
    el.remove()
    await frame()
    expect(sent.at(-1)).toEqual({ type: 'modal_view', rect: null })
  })

  it('counts an aria-modal overlay, ignores a closed Radix dialog and a menu', async () => {
    stop = watchModalView()
    sheet({ role: 'dialog', 'data-state': 'closed' })
    sheet({ role: 'menu' })
    await frame()
    expect(sent.some((m) => m.rect !== null)).toBe(false)
    sheet({ 'aria-modal': 'true' })
    await frame()
    expect(sent.at(-1)?.rect).not.toBeNull()
  })

  it('says nothing twice for the same rectangle', async () => {
    stop = watchModalView()
    sheet({ role: 'dialog', 'data-state': 'open' })
    await frame()
    document.body.setAttribute('data-x', '1')
    await frame()
    expect(sent.filter((m) => m.rect !== null)).toHaveLength(1)
  })

  it('says it again after every ready (a new document forgets)', async () => {
    stop = watchModalView()
    sheet({ role: 'dialog', 'data-state': 'open' })
    await frame()
    sent.length = 0
    shellReady?.()
    expect(sent.at(-1)?.rect).not.toBeNull()
  })

  it('sends nothing to a Mac app without the modal-view feature', async () => {
    features = []
    stop = watchModalView()
    sheet({ role: 'dialog', 'data-state': 'open' })
    await frame()
    expect(sent).toEqual([])
  })

  it('ignores a popover (role dialog inside Radix popper wrapper) but counts a real dialog', async () => {
    stop = watchModalView()
    const wrap = document.createElement('div')
    wrap.setAttribute('data-radix-popper-content-wrapper', '')
    document.body.appendChild(wrap)
    const pop = document.createElement('div')
    pop.setAttribute('role', 'dialog')
    pop.setAttribute('data-state', 'open')
    rects.set(pop, { left: 10, top: 10, width: 200, height: 100 })
    wrap.appendChild(pop)
    await frame()
    expect(sent.some((m) => m.rect !== null)).toBe(false)
    sheet({ role: 'dialog', 'data-state': 'open' })
    await frame()
    expect(sent.at(-1)?.rect).toEqual({ x: 380, y: 120, width: 520, height: 420 })
  })

  it('sends again when a sheet resizes with no DOM change, and stops observing at the end', async () => {
    const watched = new Set<Element>()
    let fire = () => {}
    let disconnected = false
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          fire = cb
        }
        observe(el: Element) {
          watched.add(el)
        }
        unobserve(el: Element) {
          watched.delete(el)
        }
        disconnect() {
          disconnected = true
          watched.clear()
        }
      },
    )
    stop = watchModalView()
    const el = sheet({ role: 'dialog', 'data-state': 'open' })
    await frame()
    expect(watched.has(el)).toBe(true)
    rects.set(el, { left: 380.4, top: 120, width: 700, height: 420 })
    fire()
    await frame()
    expect(sent.at(-1)?.rect).toEqual({ x: 380, y: 120, width: 700, height: 420 })
    stop()
    expect(disconnected).toBe(true)
    vi.unstubAllGlobals()
  })

  // issue 1416: the companion stands bottom right by default, over the composer's Send button
  it('sends the composer box (marked composer) when no sheet is open, the unmarked sheet while one is, and the composer after it closes', async () => {
    features = ['modal-view', 'modal-composer']
    stop = watchModalView()
    composer()
    await frame()
    expect(sent.at(-1)).toEqual({
      type: 'modal_view',
      rect: { x: 272, y: 548, width: 736, height: 118 },
      composer: true,
    })
    const el = sheet({ role: 'dialog', 'data-state': 'open' })
    await frame()
    expect(sent.at(-1)).toEqual({ type: 'modal_view', rect: { x: 380, y: 120, width: 520, height: 420 } })
    el.remove()
    await frame()
    expect(sent.at(-1)).toEqual({
      type: 'modal_view',
      rect: { x: 272, y: 548, width: 736, height: 118 },
      composer: true,
    })
  })

  it('never sends the composer to a Mac app that cannot tell it from a sheet', async () => {
    stop = watchModalView()
    composer()
    await frame()
    expect(sent).toEqual([])
  })

  it('sends null when the composer goes away', async () => {
    features = ['modal-view', 'modal-composer']
    stop = watchModalView()
    const root = composer()
    await frame()
    root.remove()
    await frame()
    expect(sent.at(-1)?.rect).toBeNull()
  })
})
