// A newer build is out while this page runs an old one (src/lib/appUpdate.ts, src/features/pwa/UpdateReady.tsx). A reload
// happens only once it would load the new build (the new worker took over, or no worker), at a safe moment, once per new
// version; otherwise a one-tap Reload.
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { UpdateReady } from '../../src/features/pwa/UpdateReady.tsx'
import {
  noteActivity,
  noteServerVersion,
  resetAppUpdate,
  safeToReload,
  setWorkerUpdater,
  useAppUpdate,
  VERSION_CHECK_EVERY_MS,
} from '../../src/lib/appUpdate.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { holdReload, resetReloadHolds } from '../../src/lib/reloadHold.ts'

vi.hoisted(() => document.head.insertAdjacentHTML('beforeend', '<meta name="talos-version" content="a446f3e">'))

type Listener = () => void
/** A service worker container: `controller` set means a worker already serves this page. */
function fakeWorker(controller: boolean) {
  const listeners: Listener[] = []
  const c = {
    controller: controller ? {} : null,
    register: async () => ({ update: async () => {} }),
    addEventListener: (type: string, f: Listener) => type === 'controllerchange' && listeners.push(f),
    removeEventListener: (_: string, f: Listener) => listeners.splice(listeners.indexOf(f), 1),
  }
  Object.defineProperty(navigator, 'serviceWorker', { value: c, configurable: true })
  return {
    /** A worker claims a page that had none: the controller is set, then the change fires. */
    claim: () => {
      c.controller = {}
    },
    handOver: () => {
      for (const f of [...listeners]) f()
    },
  }
}
const safe = { busy: false, path: '/t/general' }

beforeEach(() => {
  resetAppUpdate()
  resetReloadHolds()
  setWorkerUpdater(null)
})
afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  useComposerStore.setState({ chips: {}, sendFailure: {}, replyTo: {}, dropped: {}, prefill: {} })
})

describe('when a reload is worth it, and safe', () => {
  it('safe only visible, off Settings, with no dialog, typed text or composer state', () => {
    expect(safeToReload(safe)).toBe(true)
    expect(safeToReload({ ...safe, busy: true })).toBe(false)
    expect(safeToReload({ ...safe, path: '/settings/notifications' })).toBe(false)
    document.body.innerHTML = '<div role="dialog"></div>'
    expect(safeToReload(safe)).toBe(false)
    document.body.innerHTML = '<textarea>half a message</textarea>'
    expect(safeToReload(safe)).toBe(false)
    document.body.innerHTML = '<textarea>  </textarea>'
    expect(safeToReload(safe)).toBe(true)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    expect(safeToReload(safe)).toBe(false)
  })
})

describe('UpdateReady', () => {
  const show = (reload: () => void, path = '/t/general') =>
    render(
      <MemoryRouter initialEntries={[path]}>
        <UpdateReady reload={reload} />
      </MemoryRouter>,
    )

  it('a cold start on the stale precache: no reload until the new worker takes over, then one', () => {
    const w = fakeWorker(true)
    const reload = vi.fn()
    show(reload)
    act(() => noteServerVersion('b81c0de', 'a446f3e'))
    expect(reload).not.toHaveBeenCalled() // the old worker would serve the old build again
    // no banner either: the old worker would serve the old build again, so a Reload can't help yet
    expect(screen.queryByTestId('update-ready')).toBeNull()
    act(() => w.handOver())
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('a version no reload can reach: one automatic reload, then no banner for that version; the next version shows it', () => {
    fakeWorker(false)
    const reload = vi.fn()
    show(reload)
    act(() => noteServerVersion('a446f3e'))
    expect(reload).not.toHaveBeenCalled()
    act(() => noteServerVersion('b81c0de'))
    expect(reload).toHaveBeenCalledTimes(1)
    cleanup()
    resetAppUpdateKeepingClaim()
    show(reload) // what the reload brought back: the same old build
    act(() => noteServerVersion('b81c0de'))
    expect(reload).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('update-ready')).toBeNull()
    act(() => noteServerVersion('c0ffee1'))
    expect(reload).toHaveBeenCalledTimes(2) // a new target gets its one automatic reload
    // the banner was drawn before the reload claimed it and nothing re-renders in this simulation; the real page is gone
    expect(screen.getByTestId('update-ready')).toBeTruthy()
  })
})

/** A reload: the page state starts over, sessionStorage (the claim) survives. */
function resetAppUpdateKeepingClaim() {
  useAppUpdate.setState({ ready: false, handedOver: false, target: null })
}

// The service worker's hand-over reloads a freshly started page at once. A Run or send made just before it (the owner's first
// tap, or the old-client spec's click 70 ms ahead of the claim) is in flight then: a reload would take the page's own record of
// it (the Run's "Sent" line) while the message may already be with the agent. Anything in flight gives up that fast reload for
// good: it must not fire the moment the ack lands (when the line says "Sent") either, so it waits for the owner to be still.
describe('a hand-over while a send is in flight', () => {
  const show = (reload: () => void, meta = createMetaStore()) =>
    render(
      <MemoryRouter initialEntries={['/t/general']}>
        <MetaProvider store={meta}>
          <UpdateReady reload={reload} running="a446f3e" />
        </MetaProvider>
      </MemoryRouter>,
    )
  const healthzSame = () =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, version: 'b81c0de' }) }) as unknown as Response),
    )

  it('a send in flight at the hand-over: no reload then, none when the ack lands, one once the owner has been still', async () => {
    vi.useFakeTimers()
    try {
      healthzSame()
      const w = fakeWorker(true)
      const reload = vi.fn()
      show(reload)
      act(() => noteServerVersion('b81c0de', 'a446f3e'))
      const release = holdReload() // the tap on Run, in the cold window
      act(() => w.handOver())
      expect(reload).not.toHaveBeenCalled()
      act(() => release()) // the ack: the Run's line now says Sent
      expect(reload, 'not the moment the ack lands: the line would be wiped a round trip later').not.toHaveBeenCalled()
      vi.advanceTimersByTime(VERSION_CHECK_EVERY_MS - 1_000)
      noteActivity() // the owner touches the screen just before the minute's look
      await act(async () => {
        vi.advanceTimersByTime(1_001)
      })
      expect(reload, 'the owner was active a moment ago').not.toHaveBeenCalled()
      await act(async () => {
        vi.advanceTimersByTime(VERSION_CHECK_EVERY_MS) // still for a minute now
      })
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('not while the iPhone app is still getting a picked photo: the reload would lose it', () => {
    fakeWorker(false)
    const reload = vi.fn()
    act(() => useComposerStore.getState().addPick('general', { key: 'p1', what: 'photo' }))
    show(reload)
    act(() => noteServerVersion('b81c0de', 'a446f3e'))
    expect(reload).not.toHaveBeenCalled()
    act(() => useComposerStore.getState().endPick('general', 'p1'))
  })
})

// The iPhone app has no service worker (WKWebView without app-bound domains), and /api/me is read only at sign-in: an app
// kept open never learned of a new build (Delphi's simulator run, 2026-11-14: 150 s in front, no banner). The relay's
// version is read again from /healthz when the page comes to the front and every few minutes while it stays there.
describe("the relay's version, read again while the page stays open", () => {
  it('an app kept in front reads it every minute; a newer build shows the banner and reloads at a safe moment', async () => {
    vi.useFakeTimers()
    try {
      fakeWorker(false) // the iPhone app: no service worker, so a reload loads the new build
      const f = vi.fn(
        async (_url: string, _init?: RequestInit) =>
          ({ ok: true, json: async () => ({ ok: true, version: 'b81c0de' }) }) as unknown as Response,
      )
      vi.stubGlobal('fetch', f)
      const reload = vi.fn()
      render(
        <MemoryRouter>
          <UpdateReady reload={reload} running="a446f3e" />
        </MemoryRouter>,
      )
      expect(f).not.toHaveBeenCalled()
      await act(async () => {
        vi.advanceTimersByTime(VERSION_CHECK_EVERY_MS + 1)
      })
      expect(f).toHaveBeenCalledWith('/healthz', expect.objectContaining({ cache: 'no-store' }))
      expect(screen.getByTestId('update-ready')).toBeTruthy()
      expect(reload, 'still for a minute, nothing typed, no dialog: a safe moment').toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})
