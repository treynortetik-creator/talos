import { newEnrollCode } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { BrowserRouter, Link, MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONFIRM_WAIT_MS, EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { EnrollError, runEnrollment } from '../../src/features/auth/passkeys.ts'
import { useSession } from '../../src/features/auth/session.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

vi.mock('../../src/features/auth/passkeys.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/auth/passkeys.ts')>()),
  runEnrollment: vi.fn(async () => ({ words: ['amber', 'birch', 'cedar', 'dune'], deviceId: 'dev_1' })),
}))

describe('enroll reload pending', () => {
  type PinnedHandler = (f: { device_id: string; ok: boolean }) => void

  function renderPage() {
    const handlers: PinnedHandler[] = []
    const client = {
      ...createFakeClient(),
      ensureDevice: vi.fn(),
      start: vi.fn(async () => {}),
      setPinned: vi.fn(),
      onFrame: (type: string, h: PinnedHandler) => {
        if (type === 'device.pinned') handlers.push(h)
        return () => {
          const i = handlers.indexOf(h)
          if (i >= 0) handlers.splice(i, 1)
        }
      },
    }
    render(
      <ClientProvider client={client as never}>
        <MemoryRouter initialEntries={['/enroll']}>
          <Routes>
            <Route path="/enroll" element={<EnrollPage />} />
            <Route path="/" element={<p>Home screen</p>} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    return { handlers, client }
  }

  beforeEach(() => {
    sessionStorage.clear()
    vi.useFakeTimers({ shouldAdvanceTime: false })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ device_pinned: false }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
    vi.spyOn(useSession.getState(), 'refresh').mockResolvedValue(undefined as never)
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('reload while waiting for the computer', () => {
    it('shows the pending confirmation again and finishes after approval', async () => {
      const first = renderPage()
      await act(async () => {
        screen.getByRole('button', { name: /^Continue/ }).click()
      })
      expect(screen.getByTestId('fingerprint').textContent).toBe('amber birch cedar dune')
      cleanup() // the reload: same address, same tab storage, a fresh page
      expect(first.handlers.length).toBe(0)
      const second = renderPage()
      expect(screen.getByTestId('fingerprint').textContent).toBe('amber birch cedar dune')
      await act(async () => {
        for (const h of second.handlers) h({ device_id: 'dev_1', ok: true })
      })
      expect(screen.getByRole('heading', { name: 'This device is ready' })).toBeTruthy()
    })

    async function toConfirm() {
      const view = renderPage()
      await act(async () => {
        screen.getByRole('button', { name: /^Continue/ }).click()
      })
      expect(screen.getByTestId('fingerprint')).toBeTruthy()
      return view
    }
    const pinned = async (v: { handlers: PinnedHandler[] }, ok: boolean) =>
      act(async () => {
        for (const h of v.handlers) h({ device_id: 'dev_1', ok })
      })

    it('after the timeout card, a reload shows the timeout card, not a new wait', async () => {
      await toConfirm()
      await act(async () => {
        vi.advanceTimersByTime(CONFIRM_WAIT_MS + 100)
      })
      expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
      cleanup()
      renderPage()
      expect(screen.queryByText('Check your computer')).toBeNull()
      expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
    })

    it('a reload after the deadline (hours later) shows the timeout card', async () => {
      await toConfirm()
      cleanup() // closed before the page itself gave up
      vi.setSystemTime(Date.now() + 3 * 3600_000)
      renderPage()
      expect(screen.queryByText('Check your computer')).toBeNull()
      expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
    })

    it('#1538: a saved deadline far in the future is capped at one wait from now', async () => {
      await toConfirm()
      cleanup()
      const key = 'talos.enroll.pending'
      const saved = JSON.parse(sessionStorage.getItem(key) as string)
      sessionStorage.setItem(key, JSON.stringify({ ...saved, deadline: Date.now() + 3 * 3600_000 }))
      renderPage()
      expect(screen.getByTestId('fingerprint')).toBeTruthy()
      await act(async () => {
        vi.advanceTimersByTime(CONFIRM_WAIT_MS + 1000)
      })
      expect(screen.queryByText('Check your computer')).toBeNull()
      expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
    })

    it('a reload mid-wait gives up at the original deadline, not a fresh one', async () => {
      await toConfirm()
      await act(async () => {
        vi.advanceTimersByTime(45_000)
      })
      cleanup()
      renderPage()
      expect(screen.getByTestId('fingerprint')).toBeTruthy()
      await act(async () => {
        vi.advanceTimersByTime(CONFIRM_WAIT_MS - 45_000 - 500)
      })
      expect(screen.getByTestId('fingerprint')).toBeTruthy()
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.queryByText('Check your computer')).toBeNull()
      expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
    })

    it('a different code in the address ignores the saved entry', async () => {
      await toConfirm()
      cleanup()
      history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
      renderPage()
      expect(screen.queryByTestId('fingerprint')).toBeNull()
      expect(screen.getByRole('button', { name: /^Continue/ })).toBeTruthy()
    })

    it('does not write the setup code into storage', async () => {
      await toConfirm()
      const code = location.hash.slice(1)
      expect(code.length).toBeGreaterThan(8)
      expect(sessionStorage.getItem('talos.enroll.pending')).not.toContain(code)
    })

    it('removes the entry after done and after denied', async () => {
      const a = await toConfirm()
      expect(sessionStorage.getItem('talos.enroll.pending')).not.toBeNull()
      await pinned(a, true)
      expect(screen.getByRole('heading', { name: 'This device is ready' })).toBeTruthy()
      expect(sessionStorage.getItem('talos.enroll.pending')).toBeNull()
      cleanup()
      sessionStorage.clear()
      const b = await toConfirm()
      await pinned(b, false)
      expect(screen.getByRole('heading', { name: 'Your computer said no to this device' })).toBeTruthy()
      expect(sessionStorage.getItem('talos.enroll.pending')).toBeNull()
    })

    it('reopens the socket unpinned on restore, and only then', async () => {
      const first = await toConfirm()
      expect(first.client.start).toHaveBeenCalledTimes(1) // the fresh enrollment's own start
      cleanup()
      const second = renderPage()
      expect(second.client.start).toHaveBeenCalledTimes(1)
      expect(second.client.start).toHaveBeenCalledWith({ pinned: false })
    })

    it('a denial that arrives after a reload shows denied, mid-wait or on the timeout card', async () => {
      await toConfirm()
      cleanup()
      const mid = renderPage()
      await pinned(mid, false)
      expect(screen.getByRole('heading', { name: 'Your computer said no to this device' })).toBeTruthy()
      expect(screen.queryByRole('heading', { name: 'Your computer has not answered' })).toBeNull()
      cleanup()
      sessionStorage.clear()
      await toConfirm()
      cleanup()
      vi.setSystemTime(Date.now() + 3600_000)
      const late = renderPage()
      expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
      await pinned(late, false)
      expect(screen.getByRole('heading', { name: 'Your computer said no to this device' })).toBeTruthy()
    })
  })
})

// D56: the phone no longer waits forever on "Check your computer". After CONFIRM_WAIT_MS it says what to check, and it keeps
// listening, so a late "y" on the Mac still finishes setup. The real EnrollPage and parser; only the passkey call and the
// network are stubbed.
describe('enroll timeout', () => {
  type PinnedHandler = (f: { device_id: string; ok: boolean }) => void

  function renderPage() {
    const handlers: PinnedHandler[] = []
    const base = createFakeClient()
    const client = {
      ...base,
      ensureDevice: vi.fn(),
      start: vi.fn(async () => {}),
      setPinned: vi.fn(),
      onFrame: (type: string, h: PinnedHandler) => {
        if (type === 'device.pinned') handlers.push(h)
        return () => {
          const i = handlers.indexOf(h)
          if (i >= 0) handlers.splice(i, 1)
        }
      },
    }
    render(
      <ClientProvider client={client as never}>
        <MemoryRouter>
          <EnrollPage />
        </MemoryRouter>
      </ClientProvider>,
    )
    return { handlers, client }
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ device_pinned: false }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
    vi.spyOn(useSession.getState(), 'refresh').mockResolvedValue(undefined as never)
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function toConfirm() {
    const view = renderPage()
    await act(async () => {
      screen.getByRole('button', { name: /^Continue/ }).click()
    })
    expect(screen.getByText('Check your computer')).toBeTruthy()
    return view
  }

  describe('enroll waits for the Mac, then says what to do', () => {
    it('shows "Check your computer" before the limit and the timeout state after it, with the next steps', async () => {
      await toConfirm()
      await act(async () => {
        vi.advanceTimersByTime(CONFIRM_WAIT_MS - 1000)
      })
      expect(screen.queryByText('Your computer has not answered')).toBeNull()
      await act(async () => {
        vi.advanceTimersByTime(1500)
      })
      expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
      expect(screen.getByTestId('fingerprint').textContent).toBe('amber birch cedar dune')
      const text = document.body.textContent ?? ''
      expect(text).not.toMatch(/talos-app|terminal/i) // no command for an unknown computer
      // the link was spent when the device registered: the page must not promise it still works
      expect(text).not.toContain('link still works')
      expect(text).toContain('nothing was connected')
      expect(text).not.toMatch(/keeps listening|finishes by itself/i)
      expect(text).toContain('wake it and start Talos')
      expect(text).not.toContain('Mac') // before pairing the app cannot tell Mac from PC: "your computer" throughout
      expect(screen.getByRole('button', { name: 'Start over with a new link' })).toBeTruthy()
    })

    it('a late yes from the Mac still finishes setup from the timeout state', async () => {
      const { handlers, client } = await toConfirm()
      await act(async () => {
        vi.advanceTimersByTime(CONFIRM_WAIT_MS + 100)
      })
      expect(screen.getByText('Your computer has not answered')).toBeTruthy()
      expect(handlers.length).toBeGreaterThan(0)
      await act(async () => {
        for (const h of handlers) h({ device_id: 'dev_1', ok: true })
      })
      expect(screen.getByRole('heading', { name: 'This device is ready' })).toBeTruthy()
      expect(client.setPinned).toHaveBeenCalledWith(true)
    })

    it('a no from the Mac in the timeout state shows the denied screen', async () => {
      const { handlers } = await toConfirm()
      await act(async () => {
        vi.advanceTimersByTime(CONFIRM_WAIT_MS + 100)
      })
      await act(async () => {
        for (const h of handlers) h({ device_id: 'dev_1', ok: false })
      })
      expect(screen.getByRole('heading', { name: 'Your computer said no to this device' })).toBeTruthy()
    })

    it('a yes inside the limit never shows the timeout', async () => {
      const { handlers } = await toConfirm()
      await act(async () => {
        for (const h of handlers) h({ device_id: 'dev_1', ok: true })
      })
      await act(async () => {
        vi.advanceTimersByTime(CONFIRM_WAIT_MS * 2)
      })
      expect(screen.queryByText('Your computer has not answered')).toBeNull()
    })
  })
})

// #2209: the Home Screen path. The setup link is PASTED (nothing in the address), then the page reloads while the Mac asks: the
// four words come back and the pairing still ends on Home. The code stays a secret: a pasted one is never in the address or in storage.
// The real EnrollPage; only the passkey call and the network are stubbed.
describe('enroll paste reload', () => {
  type PinnedHandler = (f: { device_id: string; ok: boolean }) => void
  const WORDS = 'amber birch cedar dune'
  let pinned = false
  let key: Record<string, unknown> = {}
  let handlers: PinnedHandler[] = []

  function page(browser = false) {
    handlers = []
    const client = {
      ...createFakeClient(),
      ensureDevice: vi.fn(),
      deviceKey: vi.fn(async () => key),
      start: vi.fn(async () => {}),
      setPinned: vi.fn(),
      onFrame: (type: string, h: PinnedHandler) => {
        if (type === 'device.pinned') handlers.push(h)
        return () => {}
      },
    }
    const routes = (
      <Routes>
        <Route path="/enroll" element={<EnrollPage />} />
        <Route path="/" element={<p>Home screen</p>} />
        <Route path="/login" element={<Link to="/enroll">Pair this device</Link>} />
      </Routes>
    )
    render(
      <ClientProvider client={client as never}>
        {browser ? (
          <BrowserRouter>{routes}</BrowserRouter>
        ) : (
          <MemoryRouter initialEntries={['/enroll']}>{routes}</MemoryRouter>
        )}
      </ClientProvider>,
    )
    return client
  }

  beforeEach(() => {
    sessionStorage.clear()
    pinned = false
    key = {}
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ device_pinned: pinned, device_id: 'dev_1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    history.replaceState(null, '', '/enroll')
    vi.spyOn(useSession.getState(), 'refresh').mockImplementation(async () => {
      useSession.setState({ me: { device_pinned: pinned } as never })
      return 'authed'
    })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function paste() {
    const code = newEnrollCode()
    fireEvent.change(screen.getByLabelText('Or type the link or code'), {
      target: { value: `https://relay.example.com/enroll#${code}` },
    })
    await act(async () => screen.getByRole('button', { name: 'Continue' }).click())
    return code
  }
  async function pasteAndWait(browser = false) {
    page(browser)
    const code = await paste()
    expect(screen.getByTestId('fingerprint').textContent).toBe(WORDS)
    return code
  }
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  const sayNo = () =>
    act(async () => {
      for (const h of handlers) h({ device_id: 'dev_1', ok: false })
    })

  describe('a pasted link', () => {
    it('control: with no reload, the approval leads Home', async () => {
      await pasteAndWait()
      pinned = true
      await pass(5000)
      expect(screen.getByText('Home screen')).toBeTruthy()
    })

    it('a reload shows the four words again', async () => {
      await pasteAndWait()
      cleanup()
      page()
      expect(screen.queryByTestId('fingerprint')?.textContent).toBe(WORDS)
    })

    it('a reload, then the Mac says yes: Home', async () => {
      await pasteAndWait()
      cleanup()
      page()
      pinned = true
      await pass(12_000)
      expect(screen.getByText('Home screen')).toBeTruthy()
    })
  })

  describe('a reload at every step of a pasted pairing', () => {
    const reload = (browser = false) => {
      cleanup()
      return page(browser)
    }
    const pasteForm = () => screen.queryByLabelText('Or type the link or code')

    it('works with the real router, which keeps its own record in the history entry', async () => {
      history.replaceState(null, '', '/login')
      page(true)
      await act(async () => screen.getByText('Pair this device').click())
      await paste()
      reload(true)
      expect(screen.getByTestId('fingerprint').textContent).toBe(WORDS)
    })

    it('while setting up (the answer was lost), then the computer says yes: Home', async () => {
      vi.mocked(runEnrollment).mockReturnValueOnce(new Promise(() => {}))
      page()
      await paste()
      expect(screen.getByText('Setting up…')).toBeTruthy()
      reload()
      expect(pasteForm()).toBeTruthy()
      key = { deviceId: 'dev_1' }
      pinned = true
      await pass(15_000)
      expect(screen.getByText('Home screen')).toBeTruthy()
    })

    it('on "This device is ready": goes on to Home', async () => {
      await pasteAndWait()
      key = { deviceId: 'dev_1' }
      pinned = true
      await pass(3100)
      expect(screen.getByRole('heading', { name: 'This device is ready' })).toBeTruthy()
      reload()
      await pass(15_000)
      expect(screen.getByText('Home screen')).toBeTruthy()
    })

    it('then the computer says no: the refusal shows, and another reload is back at the paste form', async () => {
      const code = await pasteAndWait()
      reload()
      await sayNo()
      expect(screen.getByRole('heading', { name: 'Your computer said no to this device' })).toBeTruthy()
      expect(location.hash).toBe('')
      reload()
      expect(pasteForm()).toBeTruthy()
      expect(location.href).not.toContain(code)
    })

    it('does not restart the wait, and the timeout card comes back too', async () => {
      await pasteAndWait()
      await pass(CONFIRM_WAIT_MS - 5000)
      reload()
      await pass(5100)
      expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
      reload()
      expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
    })

    it('on the link that ran out: the paste form', async () => {
      vi.mocked(runEnrollment).mockRejectedValueOnce(new EnrollError('expired', 'This link expired.'))
      page()
      await paste()
      expect(screen.getByRole('heading', { name: 'This link expired' })).toBeTruthy()
      reload()
      expect(pasteForm()).toBeTruthy()
    })

    it('opening the page again from inside the app is not a reload: the paste form, not an old wait', async () => {
      history.replaceState(null, '', '/enroll')
      await pasteAndWait(true)
      cleanup()
      history.pushState(null, '', '/login')
      page(true)
      await act(async () => screen.getByText('Pair this device').click())
      expect(pasteForm()).toBeTruthy()
      expect(screen.queryByTestId('fingerprint')).toBeNull()
    })

    const follow = (code: string) =>
      act(async () => {
        history.replaceState(null, '', `/enroll#${code}`)
        window.dispatchEvent(new Event('hashchange'))
      })
    it('the same link opened after the reload keeps the wait; a new one is followed', async () => {
      const code = await pasteAndWait()
      reload()
      await follow(code)
      expect(screen.getByTestId('fingerprint').textContent).toBe(WORDS)
      await follow(newEnrollCode())
      expect(screen.queryByTestId('fingerprint')).toBeNull()
      expect(screen.getByRole('button', { name: /^Continue/ })).toBeTruthy()
    })

    it.each([
      null,
      'null',
      '{',
      '[]',
      '{}',
      '{"words":["a"],"deviceId":"dev_1"}',
      '{"id":"x","words":"a","deviceId":"d"}',
    ])('a saved entry that is not a wait is ignored: %s', (raw) => {
      if (raw !== null) sessionStorage.setItem('talos.enroll.pending', raw)
      page()
      expect(pasteForm()).toBeTruthy()
    })
  })

  describe('a link pasted while the address still holds an older one', () => {
    const pasteOverOld = async () => {
      const old = newEnrollCode()
      history.replaceState({ idx: 3 }, '', `/enroll?x=1#${old}`)
      vi.mocked(runEnrollment).mockRejectedValueOnce(new EnrollError('expired', 'This link expired.'))
      page()
      await act(async () => screen.getByRole('button', { name: /^Continue/ }).click())
      await act(async () => screen.getByRole('button', { name: /paste/i }).click())
      return paste()
    }

    it('a reload shows the four words of the pasted one, not the old link', async () => {
      await pasteOverOld()
      cleanup()
      page()
      expect(screen.getByTestId('fingerprint').textContent).toBe(WORDS)
      expect(location.pathname + location.search + location.hash).toBe('/enroll?x=1')
      expect(history.state).toEqual({ idx: 3 }) // the router's own record of this entry
    })

    it('pairing goes on in a browser that refuses to change the address', async () => {
      const refuse = () => {
        throw new DOMException('refused', 'SecurityError')
      }
      const old = newEnrollCode()
      history.replaceState(null, '', `/enroll#${old}`)
      vi.mocked(runEnrollment).mockRejectedValueOnce(new EnrollError('expired', 'This link expired.'))
      page()
      await act(async () => screen.getByRole('button', { name: /^Continue/ }).click())
      await act(async () => screen.getByRole('button', { name: /paste/i }).click())
      vi.spyOn(history, 'replaceState').mockImplementation(refuse)
      await paste()
      expect(screen.getByTestId('fingerprint').textContent).toBe(WORDS)
    })
  })

  describe('the pasted code stays a secret', () => {
    it('is not in the address, the history entry or storage, at any step', async () => {
      history.replaceState({ idx: 3 }, '', '/enroll?x=1')
      const before = history.length
      let answer: (v: { words: string[]; deviceId: string }) => void = () => {}
      vi.mocked(runEnrollment).mockReturnValueOnce(
        new Promise((r) => {
          answer = r as typeof answer
        }),
      )
      page()
      const code = await paste()
      const nowhere = () => {
        const kept = JSON.stringify([location.href, history.state, { ...sessionStorage }, { ...localStorage }])
        expect(kept).not.toContain(code)
        expect(location.pathname + location.search + location.hash).toBe('/enroll?x=1')
        expect(history.length).toBe(before)
      }
      nowhere()
      await act(async () => answer({ words: WORDS.split(' '), deviceId: 'dev_1' }))
      expect(screen.getByTestId('fingerprint').textContent).toBe(WORDS)
      nowhere()
      cleanup()
      page()
      expect(screen.getByTestId('fingerprint').textContent).toBe(WORDS)
      nowhere()
      await sayNo()
      nowhere()
      expect(sessionStorage.getItem('talos.enroll.pending')).toBeNull()
    })

    it('a link that came in the address is left as it was', async () => {
      const code = newEnrollCode()
      history.replaceState(null, '', `/enroll#${code}`)
      page()
      await act(async () => screen.getByRole('button', { name: /^Continue/ }).click())
      await sayNo()
      expect(location.hash).toBe(`#${code}`)
    })
  })

  describe('the exit from the paste form when this device is paired after all', () => {
    const open = async () => {
      pinned = true
      const client = page()
      await pass(100)
      return client
    }

    it('goes Home and opens the queue', async () => {
      key = { deviceId: 'dev_1' }
      const client = await open()
      expect(screen.getByText('Home screen')).toBeTruthy()
      expect(client.setPinned).toHaveBeenCalledWith(true)
    })

    it("another device's pin opens no queue", async () => {
      key = { deviceId: 'dev_other' }
      const client = await open()
      expect(screen.getByText('Home screen')).toBeTruthy() // as before this change
      expect(client.setPinned).not.toHaveBeenCalled()
    })

    it('a link pasted while it is leaving is followed, not dropped for Home', async () => {
      key = { deviceId: 'dev_1' }
      let answer = () => {}
      vi.mocked(useSession.getState().refresh).mockImplementationOnce(
        () =>
          new Promise((r) => {
            answer = () => r('authed')
          }),
      )
      await open()
      await paste()
      await act(async () => answer())
      expect(screen.queryByText('Home screen')).toBeNull()
      expect(screen.getByTestId('fingerprint').textContent).toBe(WORDS)
    })

    it('a session read that never answers does not hold it on the paste form', async () => {
      key = { deviceId: 'dev_1' }
      vi.mocked(useSession.getState().refresh).mockImplementationOnce(() => new Promise(() => {}))
      await open()
      expect(screen.queryByText('Home screen')).toBeNull()
      await pass(1100)
      expect(screen.getByText('Home screen')).toBeTruthy()
    })
  })
})

// #1220: the "This device is ready" screen schedules a redirect Home. A second setup link opened in the same tab before it
// fires must stay on its own setup screen; the old redirect belongs to the pairing that scheduled it. The real EnrollPage and
// parser; only the passkey call and the network are stubbed.
describe('enroll done redirect', () => {
  type PinnedHandler = (f: { device_id: string; ok: boolean }) => void

  function renderPage() {
    const handlers: PinnedHandler[] = []
    const client = {
      ...createFakeClient(),
      ensureDevice: vi.fn(),
      start: vi.fn(async () => {}),
      setPinned: vi.fn(),
      onFrame: (type: string, h: PinnedHandler) => {
        if (type === 'device.pinned') handlers.push(h)
        return () => {
          const i = handlers.indexOf(h)
          if (i >= 0) handlers.splice(i, 1)
        }
      },
    }
    render(
      <ClientProvider client={client as never}>
        <MemoryRouter initialEntries={['/enroll']}>
          <Routes>
            <Route path="/enroll" element={<EnrollPage />} />
            <Route path="/" element={<p>Home screen</p>} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    return { handlers }
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ device_pinned: false }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
    vi.spyOn(useSession.getState(), 'refresh').mockResolvedValue(undefined as never)
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function toDone() {
    const { handlers } = renderPage()
    await act(async () => {
      screen.getByRole('button', { name: /^Continue/ }).click()
    })
    await act(async () => {
      for (const h of handlers) h({ device_id: 'dev_1', ok: true })
    })
    expect(screen.getByRole('heading', { name: 'This device is ready' })).toBeTruthy()
  }

  describe('the success screen redirect belongs to its own pairing', () => {
    it('a replacement setup link opened before the redirect stays on its setup screen', async () => {
      await toDone()
      await act(async () => {
        vi.advanceTimersByTime(500) // timing-ok: a fake clock, not a wait; scaled it passed the 1.5 s redirect it must stay under
      })
      await act(async () => {
        history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
        dispatchEvent(new HashChangeEvent('hashchange'))
      })
      expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()
      await act(async () => {
        vi.advanceTimersByTime(t(5000))
      })
      expect(screen.queryByText('Home screen')).toBeNull()
      expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()
    })

    it('with no replacement link the success screen still goes Home after its delay', async () => {
      await toDone()
      expect(screen.queryByText('Home screen')).toBeNull()
      await act(async () => {
        vi.advanceTimersByTime(t(5000))
      })
      expect(screen.getByText('Home screen')).toBeTruthy()
    })
  })
})
