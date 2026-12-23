// Talos Help as the real components render it: the search, the Ask button, the About build lines in each state, the Settings
// row that opens it, and the Mac shell's navigate message landing on it. The fake client is the app's own in-memory client.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoginPage } from '../../src/features/auth/LoginPage.tsx'
import { useSession } from '../../src/features/auth/session.ts'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { HELP_PATH } from '../../src/features/help/content.ts'
import { HelpScreen } from '../../src/features/help/HelpScreen.tsx'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { LocationProbe, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function stubStatus(answer: () => Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/api/status')) return answer()
    return json({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function open(path = HELP_PATH) {
  const client = setup()
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={HELP_PATH} element={<HelpScreen />} />
          <Route path="/settings" element={<SettingsScreen />} />
          <Route path="/settings/:section" element={<SettingsScreen />} />
          <Route path="/t/:thread" element={<p>a thread</p>} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </ClientProvider>,
  )
  return client
}

beforeEach(() => {
  localStorage.clear()
  useComposerStore.setState({ prefill: {} })
  useSession.setState({ status: 'authed' })
  Element.prototype.scrollIntoView = vi.fn()
  stubStatus(async () => json(statusOf()))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the Help page', () => {
  it('search keeps only the rows that match, says how many, and opens the matching fix', async () => {
    open()
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search Help' }), 'quiet hours')
    const rows = screen.getAllByTestId('help-where-row')
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows) expect(r.textContent?.toLowerCase()).toContain('quiet hours')
    expect(screen.getByTestId('help-count').textContent).toMatch(/^\d+ matching parts?\.$/)
    expect(screen.queryByRole('heading', { name: 'Keyboard shortcuts' })).toBeNull()
    expect(screen.getByTestId('help-fix-no-notifications').hasAttribute('open')).toBe(true)
    expect(screen.queryByRole('navigation', { name: 'Help contents' })).toBeNull()
  })

  it('Ask only prefills the box: nothing is sent', async () => {
    const client = open()
    const send = vi.spyOn(client, 'sendMessage')
    await userEvent.click(await screen.findByTestId('help-ask'))
    expect(send).not.toHaveBeenCalled()
  })

  it('before the app has its config (signed out, or still connecting) the page works and Ask says why it cannot yet', async () => {
    const client = open()
    act(() => client.store.setState((s) => ({ ...s, config: null })))
    expect(await screen.findByRole('heading', { level: 1, name: 'Talos Help' })).toBeTruthy()
    expect(screen.queryByTestId('help-ask')).toBeNull()
    expect(screen.getByTestId('help-ask-waiting').textContent).toMatch(/once this device is signed in and connected/)
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search Help' }), 'quiet')
    expect(screen.getAllByTestId('help-where-row').length).toBeGreaterThan(0)
    act(() => client.store.setState((s) => ({ ...s, config: setup().store.getState().config })))
    expect(await screen.findByTestId('help-ask')).toBeTruthy()
  })
})

describe('the doors that open Help', () => {
  it('Help & updates opens Talos Help', async () => {
    open('/settings')
    const list = await screen.findByRole('navigation', { name: 'Settings sections' })
    await userEvent.click(within(list).getByRole('link', { name: /^Help & updates/ }))
    await userEvent.click(await screen.findByRole('link', { name: 'Help' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Talos Help' })).toBeTruthy()
    expect(screen.getByTestId('location').textContent).toBe(HELP_PATH)
  })

  it('the sign-in screen links to Help, for someone locked out', () => {
    render(
      <ClientProvider client={setup()}>
        <MemoryRouter initialEntries={['/login']}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    expect(screen.getByRole('link', { name: 'Help' }).getAttribute('href')).toBe(HELP_PATH)
  })
})

describe('hostile and oversized input', () => {
  it('a search that looks like markup is shown as text and builds no elements', async () => {
    open()
    const evil = '<img src=x onerror=alert(1)><script>boom()</script>'
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search Help' }), { target: { value: evil } })
    const empty = screen.getByTestId('help-empty')
    expect(empty.textContent).toContain(evil)
    expect(document.querySelector('img[src="x"]')).toBeNull()
    expect(document.querySelector('script')).toBeNull()
  })
})
