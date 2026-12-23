// @vitest-environment jsdom
// An update is ready and the new worker already controls the page. A push arrives; the owner taps it. The service worker
// focuses the open window, then posts talos:navigate to the thread (src/sw.ts notificationclick). Focusing makes the page
// visible, and a reload started at once would load the URL the page had then: the tapped thread would never open.
import { act, cleanup, render } from '@testing-library/react'
import { useEffect } from 'react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerServiceWorker } from '../../src/features/pwa/register.ts'
import { UpdateReady, VISIBLE_RELOAD_DELAY_MS } from '../../src/features/pwa/UpdateReady.tsx'
import { resetAppUpdate, setWorkerUpdater, useAppUpdate } from '../../src/lib/appUpdate.ts'
import { resetReloadHolds } from '../../src/lib/reloadHold.ts'

type L = (e?: unknown) => void
let swListeners: Record<string, L[]> = {}
const container = {
  controller: {},
  addEventListener: (t: string, f: L) => {
    swListeners[t] = [...(swListeners[t] ?? []), f]
  },
  removeEventListener: (t: string, f: L) => {
    swListeners[t] = (swListeners[t] ?? []).filter((x) => x !== f)
  },
  register: async () => ({ update: async () => {} }),
}

let visibility: DocumentVisibilityState = 'hidden'
beforeEach(() => {
  swListeners = {}
  resetAppUpdate()
  resetReloadHolds()
  setWorkerUpdater(null)
  Object.defineProperty(navigator, 'serviceWorker', { value: container, configurable: true })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  vi.useFakeTimers()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

let path = ''
let navigate: (to: string) => void = () => {}
function Probe() {
  const loc = useLocation()
  const nav = useNavigate()
  path = loc.pathname
  useEffect(() => {
    navigate = (to) => nav(to)
  }, [nav])
  return null
}

async function setup() {
  let urlAtReload: string | null = null
  const reload = vi.fn(() => {
    urlAtReload = path // what location.reload() would load
  })
  render(
    <MemoryRouter initialEntries={['/threads']}>
      <Probe />
      <UpdateReady reload={reload} running="a446f3e" />
    </MemoryRouter>,
  )
  await registerServiceWorker((url) => navigate(url))
  vi.setSystemTime(Date.now() + 10 * 60_000) // long past the cold start
  act(() => useAppUpdate.setState({ ready: true, handedOver: true, target: 'b81c0de', cold: false }))
  return { reload, at: () => urlAtReload }
}
const show = () =>
  act(() => {
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
  })
const post = (url: string) =>
  act(() => {
    for (const f of swListeners.message ?? []) f({ data: { type: 'talos:navigate', url } })
  })

describe('tapping a notification while an update is ready', () => {
  it('focus first, then the thread: the reload (if any) loads the thread', async () => {
    const t = await setup()
    show()
    post('/t/project_x')
    expect(path).toBe('/t/project_x')
    if (t.reload.mock.calls.length > 0) expect(t.at()).toBe('/t/project_x')
    act(() => vi.advanceTimersByTime(VISIBLE_RELOAD_DELAY_MS + 1))
    expect(t.reload).toHaveBeenCalledTimes(1)
    expect(t.at()).toBe('/t/project_x')
  })

  it('the thread first, then focus (the worker order): the reload loads the thread', async () => {
    const t = await setup()
    post('/t/project_x')
    show()
    act(() => vi.advanceTimersByTime(VISIBLE_RELOAD_DELAY_MS + 1))
    expect(t.at()).toBe('/t/project_x')
  })
})
