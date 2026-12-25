import type { ThreadT } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { MemoryScreen } from '../../src/features/memory/index.tsx'
import { notificationClickTarget } from '../../src/features/pwa/pushLogic.ts'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { SettingsTab } from '../../src/features/threads/overview/SettingsTab.tsx'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { health, snap } from '../schedules/variants.ts'

function Where() {
  const l = useLocation()
  return <output data-testid="location">{l.pathname + l.search}</output>
}

// The sidebar's utility menu: Schedules, Nyx, Thread files, Terminal, Report a bug and Settings live in one menu that
// folds into the Settings row. It opens on a mouse hover, on keyboard focus and on a touch tap; it closes on mouse-leave
// (after a short grace), Escape and a pick; the arrow keys walk it; and the folded row keeps a dot for Schedules. Inbox
// is not in it: it stands with the threads.
describe('utility menu', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers({ shouldAdvanceTime: false })
    // Testing Library only advances fake timers for an async helper when it sees a `jest` global
    ;(globalThis as { jest?: unknown }).jest = { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) }
  })
  afterEach(() => {
    cleanup()
    delete (globalThis as { jest?: unknown }).jest
    vi.useRealTimers()
  })

  const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  const trigger = () => screen.getByRole('button', { name: /^Settings/ })
  const menu = () => screen.queryByRole('menu')
  const names = () =>
    within(screen.getByRole('menu'))
      .getAllByRole('menuitem')
      .map((i) => i.textContent?.replace(/\d+ unread/, '').trim())
  const where = () => screen.getByTestId('location').textContent

  function render(over: { inboxUnread?: number; stuck?: boolean; route?: string; extra?: React.ReactNode } = {}) {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      unread: { ...s.unread, inbox: over.inboxUnread ?? 0 },
      ...(over.stuck ? { schedules: { ...s.schedules, snapshot: snap({ health: health({ state: 'stuck' }) }) } } : {}),
    }))
    return renderWith(
      <>
        <Sidebar />
        {over.extra}
      </>,
      client,
      over.route ?? '/t/general',
    )
  }

  describe('the folded utility group', () => {
    it('opens on a mouse hover with every utility as a menu item, Settings last', async () => {
      render()
      await user().hover(trigger())
      expect(trigger().getAttribute('aria-expanded')).toBe('true')
      expect(menu()).not.toBeNull()
      expect(names().slice(0, 2)).toEqual(['Schedules', 'Nyx'])
      expect(names()).not.toContain('Inbox')
      expect(names().at(-1)).toBe('Settings')
      expect(names()).toContain('Report a bug')
    })

    it('opens when keyboard focus reaches the row, and Escape closes it and puts focus back on the row', async () => {
      const u = user()
      render()
      trigger().focus()
      await u.keyboard('{ArrowDown}')
      expect(menu()).not.toBeNull()
      expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0])
      await u.keyboard('{Escape}')
      expect(menu()).toBeNull()
      expect(document.activeElement).toBe(trigger())
      // focus returning to the row must not open it again
      expect(trigger().getAttribute('aria-expanded')).toBe('false')
    })

    it('a pick navigates and closes the menu', async () => {
      const u = user()
      render()
      await u.hover(trigger())
      await u.click(screen.getByRole('menuitem', { name: /^Schedules/ }))
      expect(where()).toBe('/schedules')
      expect(menu()).toBeNull()
    })

    it('a touch tap opens the menu and does not go to Settings; a second tap closes it', async () => {
      const u = user()
      render()
      await u.pointer({ keys: '[TouchA]', target: trigger() })
      expect(menu()).not.toBeNull()
      expect(where()).toBe('/t/general')
      await u.pointer({ keys: '[TouchA]', target: trigger() })
      expect(menu()).toBeNull()
      expect(where()).toBe('/t/general')
    })
  })

  describe('the dot on the folded row', () => {
    it('names Schedules when the scheduler needs a look, with or without unread in Inbox', () => {
      render({ stuck: true })
      expect(within(trigger()).getByRole('img', { name: 'Schedules need you' })).toBeTruthy()
      cleanup()
      render({ stuck: true, inboxUnread: 1 })
      expect(within(trigger()).getByRole('img', { name: 'Schedules need you' })).toBeTruthy()
    })
  })
})

// What moved off the phone's header and menu is still reachable.
describe('ways', () => {
  beforeEach(() => {
    localStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('max-width'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it.each([
    ['/threads?archived=1', true],
    ['/threads', false],
  ])('%s opens the archived list: %s', (at, open) => {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      threads: s.threads.map((t) => (t.id === 'general' ? t : { ...t, archived: true })),
    }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[at]}>
          <Routes>
            <Route path="/threads" element={<ThreadList />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    expect(screen.getByRole('button', { name: /archived/i }).getAttribute('aria-expanded')).toBe(String(open))
  })

  it.each([
    ['/threads?archived=1', () => screen.findByRole('button', { name: /archived/i, expanded: true })],
    ['/files?t=general&path=a.md', () => screen.findByTestId('thread-files')],
    ['/memory', () => screen.findByRole('heading', { name: /nyx/i })],
    ['/settings?section=report#settings-nyx', () => screen.findByTestId('settings-row-report-bug')],
    ['/t/general', () => screen.findByTestId('thread-screen')],
  ])('a tapped notification for %s lands on that screen', async (to, shows) => {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      threads: s.threads.map((t) => (t.id === 'general' ? t : { ...t, archived: true })),
    }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter
          initialEntries={[notificationClickTarget('', { navigate: to } as never, 'https://talos.example')]}
        >
          <Routes>
            <Route path="/threads" element={<ThreadList />} />
            <Route path="/files" element={<ThreadFilesScreen />} />
            <Route path="/memory" element={<MemoryScreen />} />
            <Route path="/settings" element={<SettingsScreen />} />
            <Route path="/t/:thread" element={<ThreadScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    expect(await shows()).toBeTruthy()
  })

  it("thread settings' Search this thread still goes to the search", () => {
    const client = setup()
    const thread = client.store.getState().threads.find((t) => t.id === 'general')
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <SettingsTab thread={thread as never} form={{ threads: [], apply: vi.fn(), system: false } as never} />
          <Where />
        </MemoryRouter>
      </ClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Search this thread' }))
    expect(screen.getByTestId('location').textContent).toContain('/search?thread=general')
  })
})

// PR #60 review (jsdom, fake client). REVIEW-FAIL tests are expected to fail on 677cf2b.
describe('threads pr60 ui', () => {
  beforeEach(() => localStorage.clear())

  const mk = (id: string, order: number, kind: ThreadT['kind'] = 'fixed'): ThreadT => ({
    id,
    name: id[0]?.toUpperCase() + id.slice(1),
    kind,
    order,
    notify: 'all',
    archived: false,
    created_at: '2026-10-30T00:00:00.000Z',
  })

  describe('PR60 review: the order the owner sets is the order the owner sees', () => {
    it('REVIEW-FAIL: an agent thread dragged to the top shows at the top of the phone Threads list', () => {
      const client = setup()
      client.store.setState((s) => ({
        ...s,
        threads: [mk('builds', 0, 'agent'), mk('general', 1), mk('inbox', 2, 'system')],
      }))
      renderWith(<ThreadList />, client, '/threads')
      const rows = screen.getAllByTestId(/^thread-row-/).map((r) => r.getAttribute('data-testid'))
      expect(rows[0]).toBe('thread-row-builds')
    })
  })
})

// WP-V0 web seams: featureState, Cmd+K, v2 routes + placeholders, the ?m= switch, the fake Search/Memory clients, and
// ready.features -> ClientState.relayFeatures.
describe('v0 seams', () => {
  afterEach(cleanup)

  describe('routes (fake mode, real App)', () => {
    beforeEach(() => {
      vi.stubEnv('VITE_FAKE', '1')
      window.matchMedia = ((query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        onchange: null,
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia
    })
    afterEach(() => vi.unstubAllEnvs())

    async function mount(url: string, opts: { macOffline?: boolean } = {}) {
      window.history.pushState({}, '', url)
      const { App } = await import('../../src/App.tsx')
      const { createMemoryStorage } = await import('../../src/lib/storage.ts')
      render(<App client={createFakeClient(opts)} storage={createMemoryStorage()} />)
    }

    it('/t/general?m=<valid id> renders ContextView and Jump to latest drops ?m', async () => {
      await mount('/t/general?m=m_01JBF3V7Q8K2M4N6P8R0S2T4AA')
      expect(await screen.findByText(/^From General, /)).toBeTruthy()
      expect(screen.queryByTestId('thread-screen')).toBeNull()
      await userEvent.click(screen.getByRole('button', { name: 'Jump to latest' }))
      await waitFor(() => expect(window.location.search).toBe(''))
      expect(await screen.findByTestId('thread-screen')).toBeTruthy()
    })
  })
})
