import { newEnrollCode } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONFIRM_WAIT_MS, EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { runEnrollment } from '../../src/features/auth/passkeys.ts'
import { useSession } from '../../src/features/auth/session.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

vi.mock('../../src/features/auth/passkeys.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/auth/passkeys.ts')>()),
  runEnrollment: vi.fn(async () => ({ words: ['amber', 'birch', 'cedar', 'dune'], deviceId: 'dev_1' })),
}))

describe('enroll reload pending', () => {
  type PinnedHandler = (f: { device_id: string; ok: boolean }) => void

  let me: Record<string, unknown>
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
    me = { device_pinned: false }
    sessionStorage.clear()
    vi.useFakeTimers({ shouldAdvanceTime: false })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(me), {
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

  async function changeLink(code: string) {
    history.replaceState(null, '', code ? `/enroll#${code}` : '/enroll')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
  }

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

    it.each(['dev_1', 'other'])('the poll accepts only this device’s pin (%s)', async (device_id) => {
      me = { device_id, device_pinned: true }
      await toConfirm()
      await act(async () => {
        vi.advanceTimersByTime(3500)
      })
      expect(Boolean(screen.queryByRole('heading', { name: 'This device is ready' }))).toBe(device_id === 'dev_1')
    })

    it('Back leaves an active confirmation alone', async () => {
      await toConfirm()
      await changeLink('')
      expect(screen.getByTestId('fingerprint')).toBeTruthy()
    })

    it('a replacement link wins over an earlier pairing that finishes late', async () => {
      let finish = () => {}
      vi.mocked(runEnrollment).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ words: ['amber', 'birch', 'cedar', 'dune'], deviceId: 'dev_1' } as never)
          }),
      )
      renderPage()
      const start = () => act(async () => screen.getByRole('button', { name: /^Continue/ }).click())
      await start()
      const fresh = newEnrollCode()
      await changeLink(fresh)
      await act(async () => finish())
      expect(screen.queryByTestId('fingerprint')).toBeNull()
      await start()
      expect(vi.mocked(runEnrollment).mock.calls.at(-1)?.[0]).toBe(fresh)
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

  function page() {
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
      </Routes>
    )
    render(
      <ClientProvider client={client as never}>
        <MemoryRouter initialEntries={['/enroll']}>{routes}</MemoryRouter>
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
  async function pasteAndWait() {
    page()
    const code = await paste()
    expect(screen.getByTestId('fingerprint').textContent).toBe(WORDS)
    return code
  }
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  const sayNo = () =>
    act(async () => {
      for (const h of handlers) h({ device_id: 'dev_1', ok: false })
    })

  describe('a reload at every step of a pasted pairing', () => {
    const reload = () => {
      cleanup()
      return page()
    }
    const pasteForm = () => screen.queryByLabelText('Or type the link or code')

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
  })

  describe('the exit from the paste form when this device is paired after all', () => {
    const open = async () => {
      pinned = true
      const client = page()
      await pass(100)
      return client
    }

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
  })
})
