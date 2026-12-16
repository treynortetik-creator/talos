// @vitest-environment jsdom
// #1789: in the Mac window (WebKit), Tab skips every plain link unless the user has turned on "Press Tab to highlight each
// item". So the app's router links carry tabIndex 0, and a link row stays a link. jsdom does not model WebKit's Tab-to-links
// rule, so these tests pin what the app controls: the element is a link (or a button) with tabIndex >= 0, it takes focus, and
// Enter on it goes where a click goes. They do not prove WebKit's behaviour.
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SchedulesScreen } from '../../src/features/schedules/index.tsx'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { ThreadSearchResults } from '../../src/features/threads/ThreadSearch.tsx'
import { ClientProvider, EMPTY_PRESENCE } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { Link, NavLink } from '../../src/ui/link.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'
import { snap } from '../schedules/variants.ts'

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

describe('the shared links', () => {
  it('Link and NavLink carry tabIndex 0 and stay real links', () => {
    render(
      <MemoryRouter>
        <Link to="/a">one</Link>
        <NavLink to="/b">two</NavLink>
        <Link to="/c" tabIndex={-1}>
          three
        </Link>
      </MemoryRouter>,
    )
    const one = screen.getByRole('link', { name: 'one' })
    expect(one.getAttribute('href')).toBe('/a')
    expect(tabbable(one)).toBe(true)
    expect(tabbable(screen.getByRole('link', { name: 'two' }))).toBe(true)
    expect(screen.getByRole('link', { name: 'three' }).tabIndex).toBe(-1)
  })
})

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

  it('Quick search: each result is a button and See all results is a tabbable link; Enter opens it', async () => {
    renderWith(<ThreadSearchResults query="kestrel1" onPick={() => {}} />, setup())
    const hit = screen.getByTestId('hit-row')
    expect(hit.tagName).toBe('BUTTON')
    expect(tabbable(hit)).toBe(true)
    const all = screen.getByRole('link', { name: 'See all results' })
    expect(tabbable(all)).toBe(true)
    all.focus()
    await userEvent.setup().keyboard('{Enter}')
    expect(screen.getByTestId('location').textContent).toBe('/search')
  })

  it('Schedules: a job name is a tabbable link and Enter opens its page', async () => {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      connection: 'online',
      presence: { ...EMPTY_PRESENCE, bridge_online: true },
      schedules: { ...s.schedules, snapshot: snap(), status: 'ready', error: null, cacheChecked: true },
    }))
    renderWith(<SchedulesScreen />, client, '/schedules')
    const u = userEvent.setup()
    for (const b of await screen.findAllByRole('button', { expanded: false })) await u.click(b)
    const rows = await screen.findAllByTestId(/^schedule-row-/)
    const link = within(rows[0] as HTMLElement).getAllByRole('link')[0] as HTMLElement
    expect(tabbable(link)).toBe(true)
    link.focus()
    await u.keyboard('{Enter}')
    expect(screen.getByTestId('location').textContent).toMatch(/^\/schedules\/.+/)
  })
})
