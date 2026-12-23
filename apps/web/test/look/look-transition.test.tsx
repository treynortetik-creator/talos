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
  it('Plain: no layer, nothing fetched ahead', async () => {
    setLook('plain')
    mount()
    expect(load.prefetch).not.toHaveBeenCalled()
    await userEvent.click(screen.getByText('to beta'))
    expect(layers()).toHaveLength(0)
    expect(load.loadEngine).not.toHaveBeenCalled()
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
})
