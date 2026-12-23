// #2209: the Home Screen path. The setup link is PASTED (nothing in the address), then the page reloads while the Mac asks: the
// four words come back and first run still happens. The code stays a secret: a pasted one is never in the address or in storage.
// The real EnrollPage; only the passkey call and the network are stubbed.
import { newEnrollCode } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { BrowserRouter, Link, MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/features/auth/passkeys.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/auth/passkeys.ts')>()),
  runEnrollment: vi.fn(async () => ({ words: ['amber', 'birch', 'cedar', 'dune'], deviceId: 'dev_1' })),
}))

import { resetFirstRun, useFirstRun } from '../../src/features/agent-config/firstRun.ts'
import { CONFIRM_WAIT_MS, EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { EnrollError, runEnrollment } from '../../src/features/auth/passkeys.ts'
import { useSession } from '../../src/features/auth/session.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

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
  resetFirstRun()
  pinned = false
  key = {}
  vi.useFakeTimers()
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ device_pinned: pinned, device_id: 'dev_1', ...(pinned ? { first_run: true } : {}) }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ),
  )
  history.replaceState(null, '', '/enroll')
  vi.spyOn(useSession.getState(), 'refresh').mockImplementation(async () => {
    useSession.setState({ me: { device_pinned: pinned, first_run: pinned || undefined } as never })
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
  it('control: with no reload, the approval starts first run', async () => {
    await pasteAndWait()
    pinned = true
    await pass(5000)
    expect(screen.getByText('Home screen')).toBeTruthy()
    expect(useFirstRun.getState().stage).toBe('pending')
  })

  it('a reload shows the four words again', async () => {
    await pasteAndWait()
    cleanup()
    page()
    expect(screen.queryByTestId('fingerprint')?.textContent).toBe(WORDS)
  })

  it('a reload, then the Mac says yes: first run still happens', async () => {
    await pasteAndWait()
    cleanup()
    page()
    pinned = true
    await pass(12_000)
    expect(screen.getByText('Home screen')).toBeTruthy()
    expect(useFirstRun.getState().stage).toBe('pending')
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

  it('while setting up (the answer was lost), then the computer says yes: Home, with first run', async () => {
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
    expect(useFirstRun.getState().stage).toBe('pending')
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

  it('starts first run', async () => {
    key = { deviceId: 'dev_1' }
    const client = await open()
    expect(screen.getByText('Home screen')).toBeTruthy()
    expect(client.setPinned).toHaveBeenCalledWith(true)
    expect(useFirstRun.getState().stage).toBe('pending')
  })

  it("another device's pin opens no queue and starts no first run", async () => {
    key = { deviceId: 'dev_other' }
    const client = await open()
    expect(screen.getByText('Home screen')).toBeTruthy() // as before this change
    expect(client.setPinned).not.toHaveBeenCalled()
    expect(useFirstRun.getState().stage).toBeNull()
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
    expect(useFirstRun.getState().stage).toBe('pending')
  })
})
