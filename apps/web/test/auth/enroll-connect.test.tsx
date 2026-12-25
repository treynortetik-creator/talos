// @vitest-environment jsdom
// The iPhone app's scan: one press of Connect there starts pairing here without a second press, and only then. The dead
// ends open the app's own scanner again. The real EnrollPage; only the passkey call and the network are stubbed.
import { newEnrollCode } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const enrollment = vi.hoisted(() => ({ codes: [] as string[], fail: null as 'expired' | 'cancelled' | null }))
vi.mock('../../src/features/auth/passkeys.ts', async (orig) => {
  const real = await orig<typeof import('../../src/features/auth/passkeys.ts')>()
  return {
    ...real,
    runEnrollment: vi.fn(async (code: string) => {
      enrollment.codes.push(code)
      if (enrollment.fail) throw new real.EnrollError(enrollment.fail, enrollment.fail)
      return { words: ['amber', 'birch', 'cedar', 'dune'], deviceId: 'dev_1' }
    }),
  }
})

import { EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { installNativePlatform } from '../../src/lib/capacitorPlatform.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'

const word = window as { talosConnect?: string }

function app(plugin: Record<string, unknown>) {
  vi.stubGlobal('Capacitor', {
    isNativePlatform: () => true,
    getPlatform: () => 'ios',
    Plugins: { TalosRelay: plugin },
  })
  installNativePlatform() // as main.tsx does: the app counts as installed, so an iPhone gets no Home Screen steps
}
const macInfo = async () => ({ name: 'Mac', several: false })

async function renderPage() {
  const client = {
    ...createFakeClient(),
    ensureDevice: vi.fn(),
    deviceKey: vi.fn(async () => null),
    start: vi.fn(async () => {}),
    setPinned: vi.fn(),
    onFrame: () => () => {},
  }
  await act(async () => {
    render(
      <StrictMode>
        <ClientProvider client={client as never}>
          <MemoryRouter>
            <EnrollPage />
          </MemoryRouter>
        </ClientProvider>
      </StrictMode>,
    )
  })
}
const tell = (code: string) =>
  act(async () => {
    word.talosConnect = code
    window.dispatchEvent(new CustomEvent('talos:connect', { detail: code }))
  })
const press = async (name: RegExp | string) =>
  act(async () => {
    screen.getByRole('button', { name }).click()
  })

let code = ''
beforeEach(() => {
  code = newEnrollCode()
  enrollment.codes = []
  enrollment.fail = null
  sessionStorage.clear()
  history.replaceState(null, '', `/enroll#${code}`)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{"device_pinned":false}', { headers: { 'content-type': 'application/json' } })),
  )
})
afterEach(() => {
  cleanup()
  delete word.talosConnect
  setPlatform(webPlatform)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('starting by itself', () => {
  it('starts once when the word is there before the page', async () => {
    app({ macInfo })
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')
    word.talosConnect = code
    await renderPage()
    expect(enrollment.codes).toEqual([code])
    expect(word.talosConnect).toBeUndefined()
    expect(screen.getByTestId('fingerprint')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Check your Mac' })).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/computer|device/)
  })

  it('starts once when the word comes late, however often it is said', async () => {
    app({ macInfo })
    await renderPage()
    expect(enrollment.codes).toEqual([])
    await tell(code)
    await tell(code)
    expect(enrollment.codes).toEqual([code])
    // no iPhone in the user agent: the app on an iPad
    expect(screen.getByText('Waiting for your Mac to confirm this device.')).toBeTruthy()
  })

  it('waits for Continue with no word, or a word for another code', async () => {
    app({ macInfo })
    await renderPage()
    await tell(newEnrollCode())
    expect(enrollment.codes).toEqual([])
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()
  })

  it('waits for Continue in a browser', async () => {
    word.talosConnect = code
    await renderPage()
    await tell(code)
    expect(enrollment.codes).toEqual([])
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()
  })

  it('a word that arrives after Continue is used up and starts nothing later', async () => {
    app({ macInfo })
    enrollment.fail = 'expired'
    await renderPage()
    await press('Continue')
    await tell(code)
    expect(word.talosConnect).toBeUndefined()
    expect(enrollment.codes).toEqual([code])
  })
})

describe('a dead end in the app', () => {
  it('"Scan again" opens the app scanner and tells it nothing', async () => {
    const openAddRelay = vi.fn(async () => undefined)
    app({ macInfo, openAddRelay })
    enrollment.fail = 'expired'
    await renderPage()
    await press('Continue')
    expect(screen.queryByRole('button', { name: 'Paste a new link' })).toBeNull()
    expect(screen.queryByText(/link/)).toBeNull()
    await press('Scan again')
    expect(openAddRelay).toHaveBeenCalledOnce()
    expect(openAddRelay).toHaveBeenCalledWith()
    expect(screen.queryByRole('alert')?.textContent).not.toContain('scanner')
  })

  it('a sheet that is already open is no failure; anything else is said', async () => {
    const openAddRelay = vi.fn(async (): Promise<void> => Promise.reject({ code: 'already_open' }))
    app({ macInfo, openAddRelay })
    enrollment.fail = 'expired'
    await renderPage()
    await press('Continue')
    await press('Scan again')
    expect(screen.queryByText("Couldn't open the scanner. Try again.")).toBeNull()
    openAddRelay.mockRejectedValueOnce(new Error('no'))
    await press('Scan again')
    expect(screen.getByText("Couldn't open the scanner. Try again.")).toBeTruthy()
  })

  it('the bare page offers the scanner and keeps the paste form', async () => {
    history.replaceState(null, '', '/enroll')
    app({ macInfo, openAddRelay: vi.fn(async () => undefined) })
    await renderPage()
    expect(screen.getByRole('button', { name: 'Scan the code on your Mac' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Paste setup link' })).toBeTruthy()
  })

  it('an older app, whose scanner would take the paired Mac, still shows paste only', async () => {
    history.replaceState(null, '', '/enroll')
    app({ openAddRelay: vi.fn(async () => undefined) })
    await renderPage()
    expect(screen.queryByRole('button', { name: 'Scan the code on your Mac' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Paste setup link' })).toBeTruthy()
  })
})
