// @vitest-environment jsdom
// controls_view: the page tells the Mac app where its buttons, switches and links are, so the desktop companion stands clear of all of
// them and not only of a sheet or the message box (issue 1581). Geometry only; only what is really on screen; sent when it changes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Rect = { x: number; y: number; width: number; height: number }
const sent: Array<{ type: string; rects: Rect[] }> = []
let features: string[] = []
let kind = 'desktop'
const shellReady = new Set<() => void>()
vi.mock('../../src/lib/native/shell.ts', () => ({
  getShell: () => ({
    kind,
    bridge: { send: (m: { type: string; rects: Rect[] }) => m.type === 'controls_view' && sent.push(m) },
  }),
  shellFeatures: () => features,
}))
vi.mock('../../src/features/native/shellReady.ts', () => ({
  onShellReady: (cb: () => void) => {
    shellReady.add(cb)
    return () => {
      shellReady.delete(cb)
    }
  },
}))

const { watchModalView } = await import('../../src/lib/native/modalView.ts')

const rects = new WeakMap<Element, [number, number, number, number]>()
/** Adds `html` to the page. An element's `data-r="left top width height"` is where it is drawn. */
const add = (html: string, parent: Element = document.body): Element => {
  const t = document.createElement('template')
  t.innerHTML = html
  for (const el of t.content.querySelectorAll('[data-r]'))
    rects.set(el, (el.getAttribute('data-r') ?? '').split(' ').map(Number) as [number, number, number, number])
  const first = t.content.firstElementChild as Element
  parent.append(t.content)
  return first
}
const settle = async () => {
  await Promise.resolve() // the MutationObserver's own turn
  vi.advanceTimersByTime(2000)
}
const last = () => sent.at(-1)?.rects.map((r) => [r.x, r.y, r.width, r.height])

describe('watchModalView: controls', () => {
  let stop = () => {}
  beforeEach(() => {
    vi.useFakeTimers()
    sent.length = 0
    kind = 'desktop'
    features = ['modal-view', 'modal-composer', 'controls-view']
    vi.stubGlobal('innerWidth', 1000)
    vi.stubGlobal('innerHeight', 700)
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const [left, top, width, height] = rects.get(this) ?? [0, 0, 0, 0]
      return {
        left,
        top,
        width,
        height,
        x: left,
        y: top,
        right: left + width,
        bottom: top + height,
        toJSON: () => ({}),
      }
    })
  })
  afterEach(() => {
    stop()
    document.body.replaceChildren()
    document.body.removeAttribute('style')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('names every control of the issue: Remove, usage text, Ask Talos, the Seasonal looks switch, the gear and Edit', async () => {
    add('<button data-r="900 600 60 24">Remove</button>')
    add('<button data-testid="session-trigger" data-r="880 8 100 32"><span>wk 60% used ctx 31% used</span></button>')
    add('<a href="/t/general" data-r="860 640 120 40">Ask Talos</a>')
    add('<label for="s" data-r="300 500 100 20">Seasonal looks</label>')
    add('<button id="s" role="switch" data-r="920 500 44 24"></button>')
    add('<button aria-label="Job settings" data-r="900 400 32 32"></button>')
    add('<a href="/schedules/1" data-r="940 400 40 32">Edit</a>')
    add('<p data-r="0 0 1000 700">just words</p>')
    stop = watchModalView()
    await settle()
    expect(sent.at(-1)?.type).toBe('controls_view')
    expect(last()).toEqual([
      [900, 600, 60, 24],
      [880, 8, 100, 32],
      [860, 640, 120, 40],
      [300, 500, 100, 20],
      [920, 500, 44, 24],
      [900, 400, 32, 32],
      [940, 400, 40, 32],
    ])
  })

  it('follows a scroll, says nothing twice, and says none when the last control goes', async () => {
    const b = add('<button data-r="10 300 100 40">x</button>')
    stop = watchModalView()
    await settle()
    expect(sent).toHaveLength(1)
    document.body.append(document.createElement('p'))
    await settle()
    expect(sent).toHaveLength(1)
    rects.set(b, [10, 200, 100, 40])
    b.dispatchEvent(new Event('scroll')) // does not bubble: only a capturing listener hears an inner list scroll
    await settle()
    expect(last()).toEqual([[10, 200, 100, 40]])
    b.remove()
    await settle()
    expect(last()).toEqual([])
  })

  it('with a sheet open, names the sheet and its menus: what is behind it cannot be clicked', async () => {
    document.body.style.pointerEvents = 'none' // what a Radix sheet does to the page while it is open
    add('<button data-r="10 10 100 40">behind</button>')
    add(
      '<div role="dialog" data-state="open" style="pointer-events: auto" data-r="200 100 500 400"><button data-r="600 450 80 32">Create</button></div>',
    )
    add('<div data-radix-popper-content-wrapper><div role="menuitem" data-r="300 200 120 30">Pick</div></div>')
    stop = watchModalView()
    await settle()
    expect(last()).toEqual([
      [600, 450, 80, 32],
      [300, 200, 120, 30],
    ])
  })
})
