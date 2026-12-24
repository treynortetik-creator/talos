// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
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
})
