// A newer build is out while this page runs an old one (src/lib/appUpdate.ts, src/features/pwa/UpdateReady.tsx). A reload
// happens only once it would load the new build (the new worker took over, or no worker), at a safe moment, once per new
// version; otherwise a one-tap Reload.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { registerServiceWorker } from '../../src/features/pwa/register.ts'
import { UpdateReady, VISIBLE_RELOAD_DELAY_MS } from '../../src/features/pwa/UpdateReady.tsx'
import { audioElement } from '../../src/features/threads/audioPlayer.ts'
import {
  claimAutoReload,
  noteActivity,
  noteServerVersion,
  resetAppUpdate,
  safeToReload,
  setWorkerUpdater,
  useAppUpdate,
  VERSION_CHECK_EVERY_MS,
  watchServiceWorker,
} from '../../src/lib/appUpdate.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import {
  HOLD_CAP_MS,
  holdReload,
  reloadHolds,
  resetReloadHolds,
  trackReading,
  trackSpeaking,
} from '../../src/lib/reloadHold.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

type Listener = () => void
/** A service worker container: `controller` set means a worker already serves this page. */
function fakeWorker(controller: boolean) {
  const listeners: Listener[] = []
  const c = {
    controller: controller ? {} : null,
    addEventListener: (_: string, f: Listener) => listeners.push(f),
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

describe('the signs of a newer build', () => {
  it("the server's version differing from this bundle's asks the worker to look; never for an unknown or equal version", () => {
    const ask = vi.fn()
    setWorkerUpdater(ask)
    noteServerVersion('a446f3e', 'a446f3e')
    noteServerVersion('dev', 'a446f3e')
    noteServerVersion('b81c0de', '0.0.0')
    expect(useAppUpdate.getState().ready).toBe(false)
    noteServerVersion('b81c0de', 'a446f3e')
    expect(useAppUpdate.getState()).toMatchObject({ ready: true, target: 'b81c0de', handedOver: false })
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('a new worker taking over a page that had one; the first install is not an update', () => {
    let w = fakeWorker(false)
    watchServiceWorker()
    w.claim()
    w.handOver()
    // the first install claiming the page: not an update, and not a reason to reload later either
    expect(useAppUpdate.getState()).toMatchObject({ ready: false, handedOver: false })
    w.handOver() // a real update on the same page later
    expect(useAppUpdate.getState()).toMatchObject({ ready: true, handedOver: true })
    resetAppUpdate()
    w = fakeWorker(true)
    watchServiceWorker()
    w.handOver()
    expect(useAppUpdate.getState()).toMatchObject({ ready: true, handedOver: true })
  })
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

  it('one automatic reload per new version, however often it is seen; the next deploy is a new one', () => {
    expect(claimAutoReload('b81c0de')).toBe(true)
    expect(claimAutoReload('b81c0de')).toBe(false)
    expect(claimAutoReload('c0ffee1')).toBe(true)
    expect(claimAutoReload(null)).toBe(true) // a worker hand-over with no server version
    expect(claimAutoReload(null)).toBe(false)
    expect(sessionStorage.getItem('talos.updateReloadedFor')).toMatch(/>worker$/) // keyed from this build, so the next one differs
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
    act(() => noteServerVersion('b81c0de', 'a446f3e'))
    expect(reload).toHaveBeenCalledTimes(1)
    cleanup()
    resetAppUpdateKeepingClaim()
    show(reload) // what the reload brought back: the same old build
    act(() => noteServerVersion('b81c0de', 'a446f3e'))
    expect(reload).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('update-ready')).toBeNull()
    act(() => noteServerVersion('c0ffee1', 'a446f3e'))
    expect(reload).toHaveBeenCalledTimes(2) // a new target gets its one automatic reload
    // the banner was drawn before the reload claimed it and nothing re-renders in this simulation; the real page is gone
    expect(screen.getByTestId('update-ready')).toBeTruthy()
  })

  it('not on a call, not on a hidden page, not on Settings, not with composer state; back to the front with nothing to lose, it does', async () => {
    fakeWorker(false)
    const reload = vi.fn()
    useComposerStore.setState({ replyTo: { general: { id: 'm1', author: 'agent', excerpt: 'x' } } })
    show(reload)
    act(() => noteServerVersion('b81c0de', 'a446f3e'))
    expect(reload).not.toHaveBeenCalled() // a quote is held
    act(() => useComposerStore.setState({ replyTo: {} }))
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(reload).not.toHaveBeenCalled()
    hidden.mockReturnValue('visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: VISIBLE_RELOAD_DELAY_MS + 1000 }) // after a beat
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

  it('rows only sitting in the device queue (unacked ids, failed sends) do not block the update', () => {
    const w = fakeWorker(true)
    const reload = vi.fn()
    const meta = createMetaStore()
    show(reload, meta)
    act(() => noteServerVersion('b81c0de', 'a446f3e'))
    act(() => meta.setState({ queuedIds: ['m_held'], failed: { m_final: 'final', m_retry: 'retry' } }))
    act(() => w.handOver())
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('a hold lets go by itself after 30 s, so a hung device store cannot block the reload that would cure it', () => {
    vi.useFakeTimers()
    try {
      holdReload()
      expect(reloadHolds.getState().holds).toBe(1)
      vi.advanceTimersByTime(HOLD_CAP_MS - 1)
      expect(reloadHolds.getState().holds).toBe(1)
      vi.advanceTimersByTime(2)
      expect(reloadHolds.getState().holds).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a tap on Reload while a send is in flight waits for it, says so in plain words, then reloads once', () => {
    const w = fakeWorker(true)
    const reload = vi.fn()
    show(reload)
    const release = holdReload()
    act(() => noteServerVersion('b81c0de', 'a446f3e'))
    act(() => w.handOver())
    act(() => screen.getByTestId('update-reload').click())
    expect(reload).not.toHaveBeenCalled()
    expect(screen.getByText('Updating after your message is sent')).toBeTruthy()
    act(() => release())
    expect(reload).toHaveBeenCalledTimes(1)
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

  it("a worker ask that throws never silences the relay's version read (the timer and coming to the front)", async () => {
    vi.useFakeTimers()
    try {
      // a browser whose register() gave no usable registration (Playwright's serviceWorkers: 'block', red main 2026-11-14)
      setWorkerUpdater(() => {
        throw new TypeError("Cannot read properties of undefined (reading 'update')")
      })
      const f = vi.fn(
        async (_url: string, _init?: RequestInit) =>
          ({ ok: true, json: async () => ({ ok: true, version: 'b81c0de' }) }) as unknown as Response,
      )
      vi.stubGlobal('fetch', f)
      render(
        <MemoryRouter>
          <UpdateReady reload={() => {}} running="a446f3e" />
        </MemoryRouter>,
      )
      await act(async () => {
        vi.advanceTimersByTime(VERSION_CHECK_EVERY_MS + 1)
      })
      expect(f).toHaveBeenCalledWith('/healthz', expect.objectContaining({ cache: 'no-store' }))
      expect(screen.getByTestId('update-ready')).toBeTruthy()
      // and coming to the front reads again, past the throttle, with the worker still throwing
      await act(async () => {
        vi.advanceTimersByTime(31_000)
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(f).toHaveBeenCalledTimes(2)
      // the server's version at sign-in (/api/me) takes the same forced ask: it never throws either
      expect(() => noteServerVersion('c0ffee1', 'a446f3e')).not.toThrow()
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('a page in the background reads nothing, and coming to the front reads at once', async () => {
    vi.useFakeTimers()
    const vis = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      const f = vi.fn(
        async (_url: string, _init?: RequestInit) =>
          ({ ok: true, json: async () => ({ ok: true, version: 'a446f3e' }) }) as unknown as Response,
      )
      vi.stubGlobal('fetch', f)
      render(
        <MemoryRouter>
          <UpdateReady reload={() => {}} running="a446f3e" />
        </MemoryRouter>,
      )
      await act(async () => {
        vi.advanceTimersByTime(3 * VERSION_CHECK_EVERY_MS)
      })
      expect(f, 'hidden: no reads').not.toHaveBeenCalled()
      vis.mockReturnValue('visible')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(f).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('update-ready'), 'the same version: no banner').toBeNull()
    } finally {
      vis.mockRestore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})

// Sign-in after a deploy: the app starts from the old worker's precache on /login (Shell, and with it UpdateReady, is behind
// the Gate). The new worker takes the page over while the owner is still signing in; the page-start registration watches.
describe('a hand-over that happens before UpdateReady is mounted', () => {
  /** A container that, like the browser's, keeps listeners per event type. */
  function container() {
    const l: Record<string, Array<(e?: unknown) => void>> = {}
    const add = (t: string, f: (e?: unknown) => void) => {
      l[t] = [...(l[t] ?? []), f]
    }
    const c = {
      controller: {},
      addEventListener: add,
      removeEventListener: (t: string, f: (e?: unknown) => void) => void l[t]?.splice(l[t].indexOf(f), 1),
      register: async () => ({ update: async () => {} }),
    }
    Object.defineProperty(navigator, 'serviceWorker', { value: c, configurable: true })
    return {
      handOver: () => {
        for (const f of [...(l.controllerchange ?? [])]) f()
      },
    }
  }
  it('still counts: the page on the old build reloads (or offers Reload) once the server reports the new version', async () => {
    const w = container() // the old worker serves this page
    await registerServiceWorker(() => {}) // page start
    w.handOver() // the new worker claims it on /login; UpdateReady is not mounted
    const reload = vi.fn()
    render(
      <MemoryRouter initialEntries={['/t/general']}>
        <UpdateReady reload={reload} running="a446f3e" />
      </MemoryRouter>,
    )
    act(() => noteServerVersion('b81c0de', 'a446f3e'))
    expect(reload.mock.calls.length + (screen.queryByTestId('update-ready') ? 1 : 0)).toBeGreaterThan(0)
  })
})

// The owner plays a reply aloud (a message's audio, or Drive reading replies while they drive) and does not touch the phone.
describe('a reload for a new build while audio is playing', () => {
  const run = async (playing: boolean) => {
    vi.useFakeTimers()
    try {
      fakeWorker(false) // the iPhone app: no service worker, so a reload loads the new build
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, version: 'b81c0de' }) }) as unknown as Response),
      )
      const el = audioElement() // the app's one message audio element
      Object.defineProperty(el, 'paused', { configurable: true, get: () => !playing })
      const reload = vi.fn()
      render(
        <MemoryRouter initialEntries={['/t/general']}>
          <UpdateReady reload={reload} running="a446f3e" />
        </MemoryRouter>,
      )
      await act(async () => {
        vi.advanceTimersByTime(VERSION_CHECK_EVERY_MS + 1)
      })
      return reload
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  }
  it('waits while a reply is being played aloud', async () => {
    expect(await run(true), 'the page reloads under playing audio').not.toHaveBeenCalled()
  })
  it('a muted looping clip (the mascot) is not playing aloud and never holds the reload', () => {
    const v = document.createElement('video')
    v.muted = true
    v.loop = true
    Object.defineProperty(v, 'paused', { configurable: true, get: () => false })
    document.body.appendChild(v)
    expect(safeToReload(safe)).toBe(true)
    v.remove()
  })
  it('the phone voice speaking (Drive reading a reply with no clip) holds the reload', () => {
    let speaking = true
    trackSpeaking(() => speaking)
    expect(safeToReload(safe)).toBe(false)
    speaking = false
    expect(safeToReload(safe)).toBe(true)
  })
  it('the minute timer waits while Drive reads replies, even between two clips', async () => {
    vi.useFakeTimers()
    try {
      fakeWorker(false)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, version: 'b81c0de' }) }) as unknown as Response),
      )
      let reading = true
      trackReading(() => reading)
      const reload = vi.fn()
      render(
        <MemoryRouter initialEntries={['/t/general']}>
          <UpdateReady reload={reload} running="a446f3e" />
        </MemoryRouter>,
      )
      await act(async () => {
        vi.advanceTimersByTime(VERSION_CHECK_EVERY_MS + 1)
      })
      expect(reload, 'the timer reload lands between two Drive replies').not.toHaveBeenCalled()
      reading = false
      await act(async () => {
        vi.advanceTimersByTime(VERSION_CHECK_EVERY_MS + 1)
      })
      expect(reload).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})

it('Reload answers a tap while the phone menu is open', async () => {
  window.matchMedia = ((q: string) => ({
    matches: q.includes('max-width'),
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia
  const reload = vi.fn()
  useAppUpdate.setState({ ready: true, handedOver: true, target: '99.0.0', cold: false })
  usePhonePanel.setState({ open: 'menu', path: '/', thread: null })
  renderWith(
    <>
      <PhoneChrome />
      <UpdateReady reload={reload} />
    </>,
    setup(),
    '/',
    '/',
  )
  await screen.findByTestId('phone-menu')
  reload.mockClear()
  expect(getComputedStyle(document.body).pointerEvents).toBe('none') // the open menu turned off everything outside it
  // by its role: a screen reader still finds it too
  await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
  expect(reload).toHaveBeenCalled()
  usePhonePanel.setState({ open: null })
})
