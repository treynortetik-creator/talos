// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const load = vi.hoisted(() => ({
  ready: null as unknown,
  loadEngine: vi.fn(() => Promise.resolve()),
  prefetch: vi.fn(() => () => {}),
  release: vi.fn(),
  warm: vi.fn(() => Promise.resolve()),
}))
vi.mock('../../src/features/look/loadStage.ts', () => ({
  BACKDROP: '#0b0b0c',
  engineNow: () => load.ready,
  loadEngine: load.loadEngine,
  loadStage: vi.fn(),
  prefetchEngine: load.prefetch,
  lastWarmMs: () => 123,
  releaseStage: load.release,
  stageReady: () => true,
  warmStage: load.warm,
  whenIdle: (run: () => void) => {
    run()
    return () => {}
  },
}))

import { LOOK_DEBUG_KEY, recentLookLines, resetLookLines } from '../../src/features/look/debug.ts'
import { startHeaderZoom } from '../../src/features/look/headerZoom.ts'
import { LookTransition } from '../../src/features/look/LookTransition.tsx'
import { setLook } from '../../src/features/look/lookPref.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

const layers = () => document.querySelectorAll('[data-testid="look-layer"]')

function Go({ to, label, replace = false }: { to: string; label: string; replace?: boolean }) {
  const nav = useNavigate()
  return (
    <button type="button" onClick={() => nav(to, { replace })}>
      {label}
    </button>
  )
}

function mount(start = '/t/alpha') {
  const client = createFakeClient()
  return render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[start]}>
        <div className="app-root">
          <Routes>
            <Route path="*" element={<p>screen</p>} />
          </Routes>
          <Go to="/t/beta" label="to beta" />
          <Go to="/t/beta" label="replace to beta" replace />
          <Go to="/settings" label="to settings" />
          <Go to="/t/alpha" label="to alpha" />
        </div>
        <LookTransition />
      </MemoryRouter>
    </ClientProvider>,
  )
}

let reduced = false
beforeEach(() => {
  load.ready = null
  load.loadEngine.mockClear()
  load.prefetch.mockClear()
  reduced = false
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: reduced && /reduce/.test(q),
    addEventListener() {},
    removeEventListener() {},
  }))
})
afterEach(() => {
  cleanup()
  setLook('amphora')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the thread switch hook', () => {
  /** A header title zooming on the page, as a switch leaves it for its 550 ms. */
  function zooming(): HTMLElement {
    const title = document.createElement('h1')
    title.dataset.lookTitle = ''
    title.textContent = 'Beta'
    title.getBoundingClientRect = () => ({ left: 10, top: 10, width: 80, height: 20, x: 10, y: 10 }) as DOMRect
    document.querySelector('.app-root')?.append(title)
    startHeaderZoom(document.querySelector('.app-root'), 'Beta', { w: 400, h: 800 })
    expect(title.style.opacity).toBe('0')
    return title
  }

  it("the next switch puts the zooming title back before it takes the old view's picture; so does the screen going", async () => {
    reduced = true
    mount()
    const title = zooming()
    await userEvent.click(screen.getByText('to beta'))
    expect(document.querySelector('[data-testid="look-title"]')).toBeNull()
    expect(title.style.opacity).toBe('')
    // the picture taken of the view being left shows its title
    const picture = layers()[0] as HTMLElement
    expect(picture.querySelector('h1')?.style.opacity).toBe('')
    title.remove()
    const again = zooming()
    cleanup()
    expect(document.querySelector('[data-testid="look-title"]')).toBeNull()
    expect(again.style.opacity).toBe('')
  })

  it('takes no frame callback on mount or on a tap, when nothing is playing', async () => {
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame')
    mount()
    await userEvent.click(screen.getByText('to settings'))
    await userEvent.click(screen.getByText('to alpha'))
    expect(raf).not.toHaveBeenCalled()
    expect(layers()).toHaveLength(0)
  })

  it('Plain: no layer, nothing fetched ahead', async () => {
    setLook('plain')
    mount()
    expect(load.prefetch).not.toHaveBeenCalled()
    await userEvent.click(screen.getByText('to beta'))
    expect(layers()).toHaveLength(0)
    expect(load.loadEngine).not.toHaveBeenCalled()
  })

  it('Amphora fetches the 3D chunk ahead, once the page is idle; Reduce Motion does not', () => {
    mount()
    expect(load.prefetch).toHaveBeenCalledTimes(1)
    cleanup()
    load.prefetch.mockClear()
    reduced = true
    mount()
    expect(load.prefetch).not.toHaveBeenCalled()
  })

  it('a tap before the 3D chunk has arrived is a plain switch, and asks for the chunk', async () => {
    mount()
    await userEvent.click(screen.getByText('to beta'))
    expect(layers()).toHaveLength(0)
    expect(load.loadEngine).toHaveBeenCalled()
  })

  it('Reduce Motion: the crossfade over the new view, with no chunk at all, gone by itself', async () => {
    reduced = true
    mount()
    await userEvent.click(screen.getByText('to beta'))
    expect(layers()).toHaveLength(1)
    expect((layers()[0] as HTMLElement).dataset.lookMode).toBe('crossfade')
    expect((layers()[0] as HTMLElement).textContent).toContain('screen') // the old view, as a picture
    expect(load.loadEngine).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(layers()).toHaveLength(0))
  })

  it('no layer for a replace (a notification) or for a screen that is not a thread', async () => {
    reduced = true
    mount()
    await userEvent.click(screen.getByText('replace to beta'))
    expect(layers()).toHaveLength(0)
    await userEvent.click(screen.getByText('to settings'))
    expect(layers()).toHaveLength(0)
  })

  it('with the chunk ready, a tap starts the controller with both ends, and ends it when the page goes', async () => {
    const start = vi.fn()
    const finishNow = vi.fn()
    const dom = { end: vi.fn() }
    load.ready = {
      TransitionController: class {
        start = start
        finishNow = finishNow
      },
      createDom: vi.fn(() => dom),
      slotFor: (k: string) => ({ index: k.length, id: k, band: 0, angleIndex: 0, angleDeg: 45 }),
      describePanels: vi.fn((plan: { from: { draw?: unknown }; to: { read?: unknown } }) => {
        plan.from.draw = null
        plan.to.read = () => null
      }),
    }
    const { unmount } = mount()
    await userEvent.click(screen.getByText('to beta'))
    expect(start).toHaveBeenCalledTimes(1)
    const plan = start.mock.calls[0]?.[0]
    expect(plan.mode).toBe('amphora')
    expect(plan.from.key).toBe('alpha')
    expect(plan.to.key).toBe('beta')
    expect(plan.from.slot.index).toBeGreaterThanOrEqual(0)
    // the panels are described while the old screen is still there: its layout is read now, the new one's when the stage asks
    expect(plan.from.draw).toBeNull()
    expect(typeof plan.to.read).toBe('function')
    // a second tap ends the first before the next starts
    finishNow.mockClear()
    await userEvent.click(screen.getByText('to alpha'))
    expect(finishNow).toHaveBeenCalled()
    finishNow.mockClear()
    await act(async () => unmount())
    expect(finishNow).toHaveBeenCalled()
  })

  it('a crossfade never pays for a layout read; the 3D switch does', async () => {
    const describePanels = vi.fn()
    load.ready = {
      TransitionController: class {
        start() {}
        finishNow() {}
      },
      createDom: vi.fn(() => ({ end: vi.fn() })),
      slotFor: (k: string) => ({ index: k.length, id: k, band: 0, angleIndex: 0, angleDeg: 45 }),
      describePanels,
    }
    reduced = true
    mount()
    await userEvent.click(screen.getByText('to beta'))
    expect(layers()).toHaveLength(1) // the crossfade
    expect(describePanels).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(layers()).toHaveLength(0))
    reduced = false
    await userEvent.click(screen.getByText('to alpha'))
    expect(describePanels).toHaveBeenCalledTimes(1)
  })

  it('a switch under way is ended when the stage is released under it (page hidden, Plain), not left on a blank backdrop', async () => {
    const finishNow = vi.fn()
    load.ready = {
      TransitionController: class {
        start() {}
        finishNow = finishNow
      },
      createDom: vi.fn(() => ({ end: vi.fn() })),
      slotFor: (k: string) => ({ index: k.length, id: k, band: 0, angleIndex: 0, angleDeg: 45 }),
      describePanels: vi.fn(),
    }
    mount()
    await userEvent.click(screen.getByText('to beta')) // creates the controller and starts a switch
    finishNow.mockClear()
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      expect(finishNow).toHaveBeenCalledTimes(1)
    } finally {
      delete (document as unknown as { hidden?: boolean }).hidden
    }
    finishNow.mockClear()
    act(() => setLook('plain'))
    expect(finishNow).toHaveBeenCalled()
  })

  it('the kept stage: released on Plain, on the page hiding and when the screen goes; built again when the page is back', async () => {
    const { unmount } = mount()
    load.release.mockClear()
    load.warm.mockClear()
    const hide = (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
      document.dispatchEvent(new Event('visibilitychange'))
    }
    try {
      hide(true)
      expect(load.release).toHaveBeenCalledTimes(1)
      expect(load.warm).not.toHaveBeenCalled()
      hide(false)
      expect(load.warm).toHaveBeenCalledTimes(1)
    } finally {
      delete (document as unknown as { hidden?: boolean }).hidden
    }
    load.release.mockClear()
    act(() => setLook('plain'))
    expect(load.release).toHaveBeenCalled()
    load.release.mockClear()
    await act(async () => unmount())
    expect(load.release).toHaveBeenCalled()
  })

  describe('the debug line, flag on', () => {
    beforeEach(() => {
      localStorage.setItem(LOOK_DEBUG_KEY, '1')
      resetLookLines()
    })
    afterEach(() => {
      localStorage.clear()
      resetLookLines()
    })
    const last = () => recentLookLines().at(-1)

    it('says first-load at the start, chunk-not-ready for a tap before the chunk, reduce-motion, and plain', async () => {
      mount()
      expect(last()).toContain('path=none why=first-load')
      await userEvent.click(screen.getByText('to beta'))
      expect(last()).toContain('path=none why=chunk-not-ready')
      reduced = true
      await userEvent.click(screen.getByText('to alpha'))
      expect(last()).toContain('path=crossfade why=reduce-motion')
      reduced = false
      await vi.waitFor(() => expect(layers()).toHaveLength(0)) // the crossfade's picture of the old view is gone
      act(() => setLook('plain'))
      await userEvent.click(screen.getByText('to beta'))
      expect(last()).toContain('path=none why=plain')
      await userEvent.click(screen.getByText('replace to beta'))
      expect(recentLookLines().every((l) => !l.includes('screen') && !l.includes('beta') && !l.includes('alpha'))).toBe(
        true,
      )
    })

    it('writes nothing with the flag off', async () => {
      localStorage.removeItem(LOOK_DEBUG_KEY)
      mount()
      await userEvent.click(screen.getByText('to beta'))
      expect(recentLookLines()).toEqual([])
    })

    it('hands the controller a report that writes the 3D switch line with the kept stage time', async () => {
      let report: ((r: unknown) => void) | undefined
      load.ready = {
        TransitionController: class {
          constructor(d: { report: (r: unknown) => void }) {
            report = d.report
          }
          start() {}
          finishNow() {}
        },
        createDom: vi.fn(() => ({ end: vi.fn() })),
        slotFor: (k: string) => ({ index: k.length, id: k, band: 0, angleIndex: 0, angleDeg: 45 }),
        describePanels: vi.fn(),
      }
      mount()
      await userEvent.click(screen.getByText('to beta'))
      report?.({ path: '3d', why: 'ok', prepMs: 40, firstMs: 17, medianMs: 16 })
      expect(last()).toBe('look path=3d why=ok warm=123 prep=40 first=17 median=16')
    })
  })
})
