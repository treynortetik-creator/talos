// @vitest-environment jsdom
// #1789: in the Mac window (WebKit), Tab skips every plain link unless the user has turned on "Press Tab to highlight each
// item". So the app's router links carry tabIndex 0, and a link row stays a link. jsdom does not model WebKit's Tab-to-links
// rule, so these tests pin what the app controls: the element is a link (or a button) with tabIndex >= 0, it takes focus, and
// Enter on it goes where a click goes. They do not prove WebKit's behaviour.
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

vi.mock('../../src/features/search/useSearchHits.ts', () => ({
  useSearchHits: () => ({
    kind: 'done',
    hits: [
      {
        message_id: 'm1',
        thread_id: 'general',
        author: 'owner',
        created_at: '2030-01-01T10:00:00.000Z',
        snippet: 'kestrel1',
        marks: [],
      },
    ],
    total: 1,
    offline: false,
  }),
}))

beforeEach(() => localStorage.clear())
afterEach(cleanup)

/** Tab order as WebKit sees it: a link is reachable only when its tabIndex is not negative and is set. */
const tabbable = (el: HTMLElement) => el.tabIndex >= 0 && (el.tagName === 'BUTTON' || el.hasAttribute('tabindex'))

describe('the four places the issue names', () => {
  it('Settings: each section link and each sub-tab is tabbable, and Enter opens it', async () => {
    const client = setup()
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={['/settings']}>
            <Routes>
              <Route path="/settings" element={<SettingsScreen />} />
              <Route path="/settings/:section" element={<SettingsScreen />} />
            </Routes>
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    const sections = screen.getAllByRole('link').filter((l) => l.getAttribute('href')?.startsWith('/settings'))
    expect(sections.length).toBeGreaterThan(4)
    for (const l of sections) expect(tabbable(l)).toBe(true)
    const target = screen.getByRole('link', { name: /Appearance/ })
    const u = userEvent.setup()
    target.focus()
    expect(document.activeElement).toBe(target)
    await u.keyboard('{Enter}')
    const body = screen.getByTestId('settings-body')
    expect(within(body).getAllByRole('heading', { level: 2 })[0]?.textContent).toMatch(/Appearance/)
    const tabs = within(screen.getByRole('navigation', { name: /Appearance/ })).getAllByRole('link')
    expect(tabs.length).toBeGreaterThan(0)
    for (const l of tabs) expect(tabbable(l)).toBe(true)
  })

  it('Sidebar: a thread row is a tabbable link and Enter opens the chat', async () => {
    renderWith(<Sidebar />, setup(), '/')
    const nav = screen.getByRole('navigation', { name: 'Primary' })
    const row = within(nav)
      .getAllByRole('link')
      .find((l) => l.getAttribute('href') === '/t/general')
    expect(row).toBeTruthy()
    expect(tabbable(row as HTMLElement)).toBe(true)
    ;(row as HTMLElement).focus()
    await userEvent.setup().keyboard('{Enter}')
    expect(screen.getByTestId('location').textContent).toBe('/t/general')
  })
})
